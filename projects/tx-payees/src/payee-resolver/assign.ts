// Assigns a payee (and category) to one transaction, recording why: what the daily scheduled run
// uses to fill a gap tx-payees left, and only for a match the evidence names (design:
// docs/superpowers/specs/2026-12-15-scheduled-claude-run-design.md). The `matcher_result` row has
// type `claude`, which is not an automated verdict, so tx-payees treats the mapping as set by hand
// and never changes it.
//
//   pnpm stackctl --profile development exec tx-payees -- pnpm -s run assign -- \
//     --tx <bank_tx id> --payee <name or id> [--create-payee --person|--business] \
//     [--category <name or id>] \
//     --reasoning "<why this payee>" [--evidence "<where it was found>"] [--dry-run]
//
// With no --category, the category is the payee's most recent one (the owner's rule), or none.
// A transaction filed under `Uncategorized` can be given a real category with --category.
// Prints one JSON line: { ok, ... }. Exits 1 when it refuses.
import { parseArgs } from 'node:util';
import {
  and,
  bankTx,
  category,
  db,
  desc,
  eq,
  isNotNull,
  isNull,
  matcherResult,
  ne,
  payee,
  pool,
} from '@bank-bots/db';
import { v7 as uuidv7 } from 'uuid';
import { transferAccountCountry } from '~/payee-location/transfer-country';
import { pick, planAssignment } from '~/payee-resolver/assign-plan';

// pnpm passes a leading `--` through to the script.
const argv = process.argv.slice(2);
const { values } = parseArgs({
  args: argv[0] === '--' ? argv.slice(1) : argv,
  options: {
    tx: { type: 'string' },
    payee: { type: 'string' },
    'create-payee': { type: 'boolean', default: false },
    person: { type: 'boolean', default: false },
    business: { type: 'boolean', default: false },
    category: { type: 'string' },
    reasoning: { type: 'string' },
    evidence: { type: 'string' },
    'dry-run': { type: 'boolean', default: false },
  },
});

/** Thrown by `done` to stop `main` once the answer is printed. */
class Done extends Error {}

function done(result: Record<string, unknown>, code = 0): never {
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = code;
  throw new Done();
}

/**
 * Where a newly created private person is: `remote` in the country of the bank account the
 * statement line says was paid, else `unknown`. Either way the kind is set, so the payee location
 * agent (which searches the web) is never asked about them.
 */
function personLocation(description: string) {
  const country = transferAccountCountry(description);
  return country === null
    ? { locationKind: 'unknown' as const }
    : { locationKind: 'remote' as const, country };
}

async function main() {
  if (!values.tx || !values.payee || !values.reasoning?.trim()) {
    done({ ok: false, reason: '--tx, --payee and --reasoning are required' }, 1);
  }
  // A new payee is a private person or a business, said outright: a person's name must never reach
  // the payee location agent, which searches the web (a location kind set here keeps it out).
  if (values['create-payee'] && values.person === values.business) {
    done({ ok: false, reason: '--create-payee needs exactly one of --person or --business' }, 1);
  }
  const txId = values.tx;
  const [tx] = await db
    .select({
      id: bankTx.id,
      description: bankTx.description,
      payeeId: bankTx.payeeId,
      categoryId: bankTx.categoryId,
      reconcile: bankTx.reconcile,
      transferBankAccountId: bankTx.transferBankAccountId,
    })
    .from(bankTx)
    .where(eq(bankTx.id, txId));
  const payees = await db.select({ id: payee.id, name: payee.name }).from(payee);
  const categories = await db
    .select({ id: category.id, name: category.name })
    .from(category)
    .where(eq(category.hidden, false));
  // The payee's most recent category, for the plan's default (needs an await, so read up front).
  const named = pick(payees, values.payee);
  let last: string | null = null;
  if (typeof named === 'object') {
    const [row] = await db
      .select({ categoryId: bankTx.categoryId })
      .from(bankTx)
      .where(and(eq(bankTx.payeeId, named.id), isNotNull(bankTx.categoryId), ne(bankTx.id, txId)))
      .orderBy(desc(bankTx.date), desc(bankTx.id))
      .limit(1);
    last = row?.categoryId ?? null;
  }
  const plan = planAssignment({
    tx: tx ?? null,
    payees,
    categories,
    payee: values.payee,
    createPayee: values['create-payee'],
    category: values.category ?? null,
    uncategorizedId: categories.find((c) => c.name === 'Uncategorized')?.id ?? null,
    payeeLastCategoryId: () => last,
  });
  if (!plan.ok) {
    done(plan, 1);
  }
  const { categoryId, categorySource } = plan;

  const result = {
    txId,
    payeeId: plan.createName === null ? plan.payeeId : '(new)',
    payeeName: plan.createName ?? payees.find((p) => p.id === plan.payeeId)?.name,
    categoryId,
    categoryName: categories.find((c) => c.id === categoryId)?.name ?? null,
    categorySource,
  };
  if (values['dry-run']) {
    done({ ok: true, dryRun: true, ...result });
  }

  let written: string;
  try {
    written = await db.transaction(async (trx) => {
      let payeeId = plan.payeeId;
      if (plan.createName !== null) {
        payeeId = uuidv7();
        await trx.insert(payee).values({
          id: payeeId,
          name: plan.createName,
          // A person is never looked up: their place comes from the statement line, or is unknown.
          ...(values.person ? personLocation(tx?.description ?? '') : { locationKind: null }),
        });
      }
      // Compare-and-set: only the gap the plan saw is filled, never something set meanwhile.
      const updated = await trx
        .update(bankTx)
        .set({ payeeId, categoryId })
        .where(
          and(
            eq(bankTx.id, txId),
            tx!.payeeId === null ? isNull(bankTx.payeeId) : eq(bankTx.payeeId, tx!.payeeId),
            tx!.categoryId === null
              ? isNull(bankTx.categoryId)
              : eq(bankTx.categoryId, tx!.categoryId),
          ),
        )
        .returning({ id: bankTx.id });
      if (updated.length === 0) {
        trx.rollback();
      }
      await trx.insert(matcherResult).values({
        bankTxId: txId,
        type: 'claude',
        payeeId,
        categoryId,
        data: {
          reasoning: values.reasoning!.trim(),
          evidence: values.evidence?.trim() || null,
          categorySource,
          createdPayee: plan.createName === null ? null : values.person ? 'person' : 'business',
        },
      });
      return payeeId;
    });
  } catch (error) {
    // A rollback (the gap was filled meanwhile) or a database error: nothing was written.
    done({ ok: false, reason: `not written: ${String(error)}` }, 1);
  }
  done({ ok: true, ...result, payeeId: written });
}

main()
  .catch((error: unknown) => {
    if (!(error instanceof Done)) {
      process.stdout.write(`${JSON.stringify({ ok: false, reason: String(error) })}\n`);
      process.exitCode = 1;
    }
  })
  .finally(() => {
    void pool.end();
  });
