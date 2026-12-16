// Evals for tx-payees' agents: the payee matcher and the payee location matcher, run on real
// transactions against a throwaway copy of the replica, with their instructions read from the
// tx-identify skill (or, with --prompts, from another folder: an older version, for comparison).
//
//   pnpm -s stackctl --profile development exec tx-payees -- pnpm -s run eval:agents -- \
//     [--suite payee|payee-location|all] [--only <case id>,...] [--prompts <dir>] \
//     [--label <name>] [--concurrency 3]
//
// Nothing is written to Postgres. Each case gets its own copy of storage/replica.sqlite, the answer
// is hidden in that copy (see "mask" in the cases file), and the payee agent's write tools write to
// that copy. Postgres is only read, for the days the owner's location was resolved to.
//
// Cases: .claude/skills/tx-identify/evals/agents.json. Results, which hold real descriptions and
// names, go to storage/evals/<label>/ (gitignored): results.json and summary.md.
import 'reflect-metadata';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import { pool } from '@bank-bots/db';
import { StructuredLoggerService } from '@rhyek/nestjs-utils';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { idleTimeoutMs } from '~/agent/agent-config';
import { runStructuredAgent } from '~/agent/structured-agent';
import { windowDates } from '~/location/location-day';
import { OwnerDayStore } from '~/owner-location/owner-day-store';
import { formatOwnerWindow, locateTx, WINDOW_DAYS } from '~/owner-location/tx-location';
import {
  checkPayeeLocation,
  PayeeLocationAnswer,
  PayeeLocationMatcher,
  type PayeeLocationInput,
} from '~/payee-location/payee-location-matcher';
import type { PayeeLocationWriter } from '~/payee-location/payee-location-writer';
import { PayeeLocationService } from '~/payee-location/payee-location.service';
import { buildPayeeLocationPrompt } from '~/payee-location/prompt';
import { isPrivateCounterparty } from '~/payee-resolver/ai/counterparty-evidence';
import { Answer } from '~/payee-resolver/ai/output-schema';
import { buildCategoryList, buildUserPrompt } from '~/payee-resolver/ai/prompt';
import { buildReadTools } from '~/payee-resolver/ai/read-tools';
import { buildWriteTools, type WriteStore } from '~/payee-resolver/ai/write-tools';
import { joinedDetailOf } from '~/payee-resolver/tx-detail';
import type { ReplicaDb } from '~/replica-db/replica-db.service';
import * as schema from '~/replica-db/replica-schema';

const REPO = path.resolve(import.meta.dirname, '../../../..');
const CASES = path.join(REPO, '.claude/skills/tx-identify/evals/agents.json');
const SKILL_AGENTS = path.join(REPO, '.claude/skills/tx-identify/agents');
const REPLICA = path.resolve(import.meta.dirname, '../../storage/replica.sqlite');
// The production agents run on the latest Sonnet at these efforts (AgentModels).
const MODEL = process.env.TX_AI_MODEL ?? 'sonnet';
const PAYEE_EFFORT = process.env.TX_AI_EFFORT ?? 'high';
const LOCATION_EFFORT = process.env.TX_LOCATION_EFFORT ?? 'medium';

interface PayeeCase {
  id: string;
  txId: string;
  mask: 'row' | 'description';
  allowCreated?: boolean;
  expect: {
    payeeIds?: string[];
    categoryIds?: string[];
    categoryNotIds?: string[];
    decline: 'required' | 'allowed' | 'no';
  };
}
interface LocationCase {
  id: string;
  payeeId: string;
  expect: { kinds: string[]; countries: (string | null)[] };
}

const { values } = parseArgs({
  args: process.argv.slice(2).filter((a) => a !== '--'),
  options: {
    suite: { type: 'string', default: 'all' },
    only: { type: 'string' },
    prompts: { type: 'string' },
    label: { type: 'string' },
    concurrency: { type: 'string', default: '3' },
  },
});

const promptsDir = values.prompts ? path.resolve(values.prompts) : SKILL_AGENTS;
const prompt = (name: string) =>
  fs.readFileSync(path.join(promptsDir, `${name}.md`), 'utf8').trim();
const label = values.label ?? new Date().toISOString().replace(/[:.]/g, '-');
const outDir = path.resolve(import.meta.dirname, '../../storage/evals', label);
const logger = new StructuredLoggerService();
const only = values.only ? new Set(values.only.split(',')) : null;
const cases = JSON.parse(fs.readFileSync(CASES, 'utf8')) as {
  payee: PayeeCase[];
  payeeLocation: LocationCase[];
};

/** A private copy of the replica for one case, with the REGEXP function the rules need. */
async function copyReplica(): Promise<{ replica: ReplicaDb; close: () => void }> {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'txp-eval-')), 'replica.sqlite');
  const source = new Database(REPLICA, { readonly: true, fileMustExist: true });
  await source.backup(file);
  source.close();
  const sqlite = new Database(file);
  sqlite.function('regexp', (pattern: string, value: string) =>
    value != null && new RegExp(pattern, 'i').test(value) ? 1 : 0,
  );
  const replica = { db: drizzle(sqlite, { schema }), raw: sqlite } as unknown as ReplicaDb;
  return {
    replica,
    close: () => {
      sqlite.close();
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    },
  };
}

/** Where the payee agent's writes go in an eval: the case's own copy of the replica. */
function replicaStore(replica: ReplicaDb): WriteStore {
  const stamp = new Date().toISOString();
  const { db } = replica;
  return {
    categoryGroupName: (groupId) =>
      Promise.resolve(
        db
          .select({ name: schema.categoryGroup.name })
          .from(schema.categoryGroup)
          .where(eq(schema.categoryGroup.id, groupId))
          .get()?.name ?? null,
      ),
    insertPayee: (row) => {
      db.insert(schema.payee)
        .values({ ...row, createdAt: stamp, updatedAt: stamp })
        .run();
      return Promise.resolve();
    },
    insertCategory: (row) => {
      db.insert(schema.category)
        .values({ ...row, hidden: false, createdAt: stamp, updatedAt: stamp })
        .run();
      return Promise.resolve();
    },
    insertRule: (row) => {
      db.insert(schema.matchingRule)
        .values({ ...row, enabled: true, createdAt: stamp, updatedAt: stamp })
        .run();
      return Promise.resolve();
    },
    updateRule: (id, patch) => {
      db.update(schema.matchingRule).set(patch).where(eq(schema.matchingRule.id, id)).run();
      return Promise.resolve();
    },
  };
}

const days = new OwnerDayStore();
/** The "where the owner was" block, as OwnerLocationService.describe builds it (read-only). */
async function ownerWindow(date: string): Promise<string | null> {
  const window = new Map(
    (await days.get(windowDates(date, WINDOW_DAYS))).map((day) => [day.date, day]),
  );
  return formatOwnerWindow(date, window, locateTx(date, null, window));
}

function nameOf(
  replica: ReplicaDb,
  table: typeof schema.payee | typeof schema.category,
  id: string | null,
) {
  if (!id) {
    return null;
  }
  return (
    replica.db.select({ name: table.name }).from(table).where(eq(table.id, id)).get()?.name ??
    `<${id}>`
  );
}

async function runPayeeCase(c: PayeeCase) {
  const { replica, close } = await copyReplica();
  try {
    const row = replica.db.select().from(schema.bankTx).where(eq(schema.bankTx.id, c.txId)).get();
    if (!row) {
      throw new Error(`no transaction ${c.txId} in the replica`);
    }
    const truth = {
      payee: nameOf(replica, schema.payee, row.payeeId),
      category: nameOf(replica, schema.category, row.categoryId),
    };
    const masked = replica.db
      .update(schema.bankTx)
      .set({ payeeId: null, categoryId: null })
      .where(
        c.mask === 'row'
          ? eq(schema.bankTx.id, c.txId)
          : eq(schema.bankTx.description, row.description),
      )
      .run().changes;

    const detail = joinedDetailOf(replica, c.txId);
    const { tools: writeTools, sideEffects } = buildWriteTools({
      replica,
      store: replicaStore(replica),
    });
    const server = createSdkMcpServer({
      name: 'txp',
      version: '1.0.0',
      tools: [...buildReadTools(replica), ...writeTools],
    });
    const started = Date.now();
    const answer = await runStructuredAgent({
      prompt: buildUserPrompt({
        description: row.description,
        date: row.date,
        amountCents: row.amountCents,
        accountNumber: row.bankAccountId,
        location: await ownerWindow(row.date),
        detail,
      }),
      systemPrompt: `${prompt('payee')}\n${buildCategoryList(replica)}`,
      schema: Answer,
      model: MODEL,
      effort: PAYEE_EFFORT,
      builtinTools: isPrivateCounterparty(detail) ? [] : ['WebSearch'],
      mcpServers: { txp: server },
      maxTurns: 25,
      idleTimeoutMs: idleTimeoutMs(),
      logger,
    });

    const created = sideEffects.created.payeeId;
    const payeeRight =
      answer.matched &&
      (c.expect.payeeIds?.includes(answer.payeeId ?? '') ||
        (c.allowCreated === true && answer.payeeId === created && created !== undefined));
    const categoryRight =
      answer.matched &&
      (c.expect.categoryIds?.includes(answer.categoryId ?? '') ?? false) &&
      !(c.expect.categoryNotIds ?? []).includes(answer.categoryId ?? '');
    let verdict: 'right' | 'wrong-payee' | 'missed' | 'should-decline';
    if (!answer.matched) {
      verdict = c.expect.decline === 'no' ? 'missed' : 'right';
    } else if (c.expect.decline === 'required') {
      verdict = 'should-decline';
    } else {
      verdict = payeeRight ? 'right' : 'wrong-payee';
    }
    return {
      id: c.id,
      verdict,
      category: answer.matched && payeeRight ? (categoryRight ? 'right' : 'wrong') : null,
      description: row.description,
      masked,
      privateCounterparty: isPrivateCounterparty(detail),
      truth,
      answer: {
        matched: answer.matched,
        payee: nameOf(replica, schema.payee, answer.payeeId),
        category: nameOf(replica, schema.category, answer.categoryId),
        confidence: answer.confidence,
        summary: answer.summary,
        created: sideEffects.created,
        updated: sideEffects.updated,
      },
      seconds: Math.round((Date.now() - started) / 1000),
    };
  } finally {
    close();
  }
}

/** The payee location agent, with the instructions under test. */
class EvalLocationMatcher extends PayeeLocationMatcher {
  input: PayeeLocationInput | null = null;
  async match(input: PayeeLocationInput): Promise<PayeeLocationAnswer> {
    this.input = input;
    return runStructuredAgent({
      prompt: buildPayeeLocationPrompt(input),
      systemPrompt: prompt('payee-location'),
      schema: PayeeLocationAnswer,
      model: MODEL,
      effort: LOCATION_EFFORT,
      builtinTools: ['WebSearch'],
      maxTurns: 12,
      idleTimeoutMs: idleTimeoutMs(),
      logger,
    });
  }
}

async function runLocationCase(c: LocationCase) {
  const { replica, close } = await copyReplica();
  try {
    const payee = replica.db
      .select()
      .from(schema.payee)
      .where(eq(schema.payee.id, c.payeeId))
      .get();
    if (!payee) {
      throw new Error(`no payee ${c.payeeId}`);
    }
    const truth = { kind: payee.locationKind, country: payee.country, location: payee.location };
    replica.db
      .update(schema.payee)
      .set({ locationKind: null, country: null, location: null })
      .where(eq(schema.payee.id, c.payeeId))
      .run();
    // The trigger is the payee's most recent transaction, located as it is in the database.
    const trigger = replica.db
      .select()
      .from(schema.bankTx)
      .where(eq(schema.bankTx.payeeId, c.payeeId))
      .orderBy(schema.bankTx.date)
      .all()
      .at(-1);
    if (!trigger) {
      throw new Error(`payee ${c.payeeId} has no transactions`);
    }
    const matcher = new EvalLocationMatcher();
    const writer = { record: async () => {} } as unknown as PayeeLocationWriter;
    const service = new PayeeLocationService(replica, matcher, writer, logger);
    const started = Date.now();
    const answer = checkPayeeLocation(
      (await service.resolve(c.payeeId, {
        txId: trigger.id,
        date: trigger.date,
        description: trigger.description,
        ownerCountry: trigger.country,
        ownerLocation: trigger.location,
      }))!,
    );
    const right =
      c.expect.kinds.includes(answer.kind) && c.expect.countries.includes(answer.country);
    return {
      id: c.id,
      verdict: right ? 'right' : 'wrong',
      payee: payee.name,
      truth,
      answer,
      seconds: Math.round((Date.now() - started) / 1000),
    };
  } finally {
    close();
  }
}

/** A script's own output: the summary on stdout (the service logs through the logger). */
function out(text: string) {
  process.stdout.write(`${text}\n`);
}

async function pooled<T, R>(items: T[], size: number, work: (item: T) => Promise<R>) {
  const results: R[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const item = items[next++]!;
        results.push(await work(item));
      }
    }),
  );
  return results;
}

async function main() {
  if (!process.env.CLAUDE_CODE_OAUTH_TOKEN) {
    throw new Error('no CLAUDE_CODE_OAUTH_TOKEN: run through stackctl exec tx-payees');
  }
  fs.mkdirSync(outDir, { recursive: true });
  const size = Number(values.concurrency);
  const suite = values.suite;
  const failed = (id: string, error: unknown) => ({
    id,
    verdict: 'error',
    error: error instanceof Error ? error.message : String(error),
  });

  const payee =
    suite === 'payee' || suite === 'all'
      ? await pooled(
          cases.payee.filter((c) => !only || only.has(c.id)),
          size,
          async (c) => {
            const r = await runPayeeCase(c).catch((e: unknown) => failed(c.id, e));
            out(`payee ${r.id}: ${r.verdict}`);
            return r;
          },
        )
      : [];
  const location =
    suite === 'payee-location' || suite === 'all'
      ? await pooled(
          cases.payeeLocation.filter((c) => !only || only.has(c.id)),
          size,
          async (c) => {
            const r = await runLocationCase(c).catch((e: unknown) => failed(c.id, e));
            out(`payee-location ${r.id}: ${r.verdict}`);
            return r;
          },
        )
      : [];

  const count = (rs: { verdict: string }[], v: string) => rs.filter((r) => r.verdict === v).length;
  const lines = [
    `# Agent evals: ${label}`,
    '',
    `Instructions: ${path.relative(REPO, promptsDir)} · model ${MODEL}`,
    '',
  ];
  if (payee.length) {
    const cat = payee.filter((r) => 'category' in r && r.category !== null);
    lines.push(
      `## Payee matcher: ${count(payee, 'right')}/${payee.length} right`,
      '',
      `wrong payee ${count(payee, 'wrong-payee')} · matched where it should decline ${count(payee, 'should-decline')} · missed ${count(payee, 'missed')} · errors ${count(payee, 'error')}`,
      `category right on ${cat.filter((r) => 'category' in r && r.category === 'right').length}/${cat.length} with the right payee`,
      '',
      '| case | verdict | category | answer | truth |',
      '| --- | --- | --- | --- | --- |',
      ...payee.map((r) =>
        'answer' in r
          ? `| ${r.id} | ${r.verdict} | ${r.category ?? ''} | ${r.answer.matched ? `${r.answer.payee} / ${r.answer.category}` : 'no match'} | ${r.truth.payee} / ${r.truth.category} |`
          : `| ${r.id} | error | | ${'error' in r ? r.error : ''} | |`,
      ),
      '',
    );
  }
  if (location.length) {
    lines.push(
      `## Payee location: ${count(location, 'right')}/${location.length} right`,
      '',
      '| case | verdict | answer | was |',
      '| --- | --- | --- | --- |',
      ...location.map((r) =>
        'answer' in r
          ? `| ${r.id} | ${r.verdict} | ${r.answer.kind} ${r.answer.country ?? '-'} | ${r.truth.kind} ${r.truth.country ?? '-'} |`
          : `| ${r.id} | error | ${'error' in r ? r.error : ''} | |`,
      ),
      '',
    );
  }
  fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify({ payee, location }, null, 2));
  fs.writeFileSync(path.join(outDir, 'summary.md'), lines.join('\n'));
  out(lines.join('\n'));
  out(`\nresults: ${outDir}`);
}

main()
  .catch((error: unknown) => {
    process.stderr.write(
      `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    process.exitCode = 1;
  })
  .finally(() => {
    void pool.end();
  });
