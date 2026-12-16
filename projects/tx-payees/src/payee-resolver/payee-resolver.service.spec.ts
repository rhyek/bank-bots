import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { counterpartyAccountId } from '@bank-bots/db';
import { StructuredLoggerService } from '@rhyek/nestjs-utils';
import { and, eq } from 'drizzle-orm';
import { AppEvents } from '~/events/app-events';
import type { OwnerLocationService } from '~/owner-location/owner-location.service';
import type { ResolvedDay } from '~/owner-location/resolved-day';
import { locateTx, type PayeePlace, type TxLocation } from '~/owner-location/tx-location';
import type { PayeeLocationAnswer } from '~/payee-location/payee-location-matcher';
import type {
  PayeeLocationService,
  PayeeLocationTrigger,
} from '~/payee-location/payee-location.service';
import { selectEvidenceWork } from '~/payee-resolver/backlog';
import type { BankAccounts } from '~/payee-resolver/bank-accounts.service';
import {
  TxAiResolver,
  type CategoryOutcome,
  type MatchOutcome,
  type MatchableTx,
} from '~/payee-resolver/match-outcome';
import type { MatchWriter, VerdictRow } from '~/payee-resolver/match-writer.service';
import { PayeeResolver, SweepInProgress } from '~/payee-resolver/payee-resolver.service';
import { TransferMatcher, type TransferLeg } from '~/payee-resolver/transfer-matcher.service';
import { addDays } from '~/payee-resolver/tx-detail';
import { TxMatcher } from '~/payee-resolver/tx-matcher.service';
import type { ReplicaDb } from '~/replica-db/replica-db.service';
import { bankTx, bankTxDetail, matcherResult, payee } from '~/replica-db/replica-schema';
import {
  addDetail,
  addPayee,
  addResult,
  addTx,
  makeReplica,
  nextId,
  updateDetail,
} from '~/testing/replica';

const LA_TORRE = 'LA TORRE ZONA 14         GUATE';
const IMPERIAL = 'IMPERIAL STORE           ALAJU';

/** The AI tier, scripted. By default it finds nothing. */
class StubAi extends TxAiResolver {
  calls = 0;
  seen: MatchableTx[] = [];
  answer: (tx: MatchableTx) => MatchOutcome = () => ({ type: 'none' });
  categoryCalls: { tx: MatchableTx; payeeId: string }[] = [];
  categoryAnswer: (tx: MatchableTx, payeeId: string) => CategoryOutcome | Promise<CategoryOutcome> =
    () => ({ type: 'category-none', data: { summary: 'no idea' } });
  resolve(tx: MatchableTx): Promise<MatchOutcome> {
    this.calls += 1;
    this.seen.push(tx);
    return Promise.resolve(this.answer(tx));
  }
  override async resolveCategory(tx: MatchableTx, payeeId: string): Promise<CategoryOutcome> {
    this.categoryCalls.push({ tx, payeeId });
    return this.categoryAnswer(tx, payeeId);
  }
}

/** Set by a test to hold transfer writes back, as when replication is behind. */
const transferWrites = { lagging: false, calls: [] as TransferLeg[][] };

/** MatchWriter with Postgres and replication collapsed: each write lands in the replica at once. */
function fakeWriter(replica: ReplicaDb) {
  const recordVerdict = (txId: string, row: VerdictRow) =>
    addResult(replica, txId, row.type, row.data, {
      payeeId: row.payeeId ?? null,
      categoryId: row.categoryId ?? null,
      sourceTxId: row.sourceTxId ?? null,
    });
  const recordResult = (txId: string, outcome: MatchOutcome, evidenceHash: string | null) => {
    const resolved = outcome.type !== 'none' && outcome.type !== 'skipped';
    addResult(
      replica,
      txId,
      outcome.type,
      { ...(outcome.type === 'ai' ? outcome.data : undefined), evidenceHash },
      resolved ? { payeeId: outcome.payeeId, categoryId: outcome.categoryId } : {},
    );
  };
  return {
    async applyMatch(
      txId: string,
      outcome: Extract<MatchOutcome, { payeeId: string }>,
      evidenceHash: string | null = null,
    ) {
      const { payeeId, categoryId } = outcome;
      replica.db.update(bankTx).set({ payeeId, categoryId }).where(eq(bankTx.id, txId)).run();
      recordResult(txId, outcome, evidenceHash);
    },
    async recordResult(txId: string, outcome: MatchOutcome, evidenceHash: string | null = null) {
      recordResult(txId, outcome, evidenceHash);
    },
    async recordVerdict(txId: string, row: VerdictRow) {
      recordVerdict(txId, row);
    },
    // The compare-and-set writers: each writes its verdict with the change, or nothing at all.
    async applyPayee(txId: string, payeeId: string, verdict: VerdictRow) {
      if (txRow(txId).payeeId !== null) {
        return false;
      }
      replica.db.update(bankTx).set({ payeeId }).where(eq(bankTx.id, txId)).run();
      recordVerdict(txId, verdict);
      return true;
    },
    async replacePayee(
      txId: string,
      from: { payeeId: string; categoryId: string | null },
      payeeId: string,
      verdict: VerdictRow,
    ) {
      const row = txRow(txId);
      if (row.payeeId !== from.payeeId || row.categoryId !== from.categoryId) {
        return false;
      }
      replica.db.update(bankTx).set({ payeeId, categoryId: null }).where(eq(bankTx.id, txId)).run();
      recordVerdict(txId, verdict);
      return true;
    },
    async applyCategory(txId: string, payeeId: string, categoryId: string, verdict: VerdictRow) {
      const row = txRow(txId);
      if (row.payeeId !== payeeId || row.categoryId !== null) {
        return false;
      }
      replica.db.update(bankTx).set({ categoryId }).where(eq(bankTx.id, txId)).run();
      recordVerdict(txId, verdict);
      return true;
    },
    async applyLocation(txId: string, location: TxLocation, columnsChanged: boolean) {
      if (columnsChanged) {
        replica.db
          .update(bankTx)
          .set({ country: location.country, location: location.location })
          .where(eq(bankTx.id, txId))
          .run();
      }
      addResult(replica, txId, 'location', location);
    },
    async applyTransfer(legs: TransferLeg[], rule: string) {
      transferWrites.calls.push(legs);
      if (transferWrites.lagging) {
        return;
      }
      for (const leg of legs) {
        replica.db
          .update(bankTx)
          .set({ transferBankAccountId: leg.otherAccountId, payeeId: null, categoryId: null })
          .where(eq(bankTx.id, leg.txId))
          .run();
        addResult(replica, leg.txId, 'transfer', { rule, partnerTxId: leg.partnerTxId });
      }
    },
  } as unknown as MatchWriter;
}

// `acct-1` is the account addTx files a transaction under unless told otherwise.
const CHECKING = { id: 'acct-1', bankKey: 'bancoIndustrialGt', accountNumber: '3250000001' };
const SAVINGS = { id: 'acct-2', bankKey: 'bancoIndustrialGt', accountNumber: '3300007' };
const FROM_SAVINGS = 'BI-APP TRANSF DE CTA GT 3300007';
// Two BAC accounts, numbers invented in the shapes BAC prints.
const BAC_GT = { id: 'acct-bac-gt', bankKey: 'bacGt', accountNumber: '900000001' };
const BAC_CR = { id: 'acct-bac-cr', bankKey: 'bacCr', accountNumber: 'CR00010200009000000027' };

/** The account registry, which lives in Postgres only. */
function fakeAccounts() {
  const state = { fail: false };
  const service = {
    async all() {
      if (state.fail) {
        throw new Error('postgres is down');
      }
      return [CHECKING, SAVINGS, BAC_GT, BAC_CR];
    },
    reset() {},
  } as unknown as BankAccounts;
  return { service, state };
}

/** Resolved days, in memory. Every day is Guatemala City unless a test says otherwise. */
function fakeOwnerLocation() {
  const state = {
    enabled: true,
    days: new Map<string, ResolvedDay>(),
    ensured: [] as string[][],
    places: [] as string[][],
    resets: 0,
    failLocate: false,
  };
  const at = (date: string): ResolvedDay =>
    state.days.get(date) ?? {
      date,
      country: 'GT',
      location: 'Guatemala City',
      basis: 'observed',
      confidence: 'high',
      provisional: false,
      resolvedAt: '2026-10-01T00:00:00Z',
    };
  const service = {
    get enabled() {
      return state.enabled;
    },
    async ensureDays(dates: string[]) {
      state.ensured.push(dates);
    },
    async ensurePlaces(descriptions: string[]) {
      state.places.push(descriptions);
    },
    async locate({ date: txDate }: { date: string }, place: PayeePlace | null) {
      if (state.failLocate) {
        throw new Error('postgres is down');
      }
      const window = new Map<string, ResolvedDay>();
      for (let i = 0; i < 10; i += 1) {
        const date = new Date(Date.parse(`${txDate}T00:00:00Z`) - i * 86_400_000)
          .toISOString()
          .slice(0, 10);
        window.set(date, at(date));
      }
      return locateTx(txDate, place, window);
    },
    resetFailures() {
      state.resets += 1;
    },
  } as unknown as OwnerLocationService;
  return { service, state };
}

/** The payee location matcher's service, scripted: records who was asked and sets the kind. */
function fakePayeeLocation(replica: ReplicaDb) {
  const state = {
    calls: [] as { payeeId: string; trigger: PayeeLocationTrigger }[],
    answer: { kind: 'chain', country: 'GT', location: null } as Partial<PayeeLocationAnswer>,
    fail: false,
  };
  const service = {
    async resolve(payeeId: string, trigger: PayeeLocationTrigger) {
      state.calls.push({ payeeId, trigger });
      if (state.fail) {
        throw new Error('agent stalled');
      }
      replica.db
        .update(payee)
        .set({
          locationKind: state.answer.kind,
          country: state.answer.country,
          location: state.answer.location,
        })
        .where(eq(payee.id, payeeId))
        .run();
      return { confidence: 'high', summary: '', ...state.answer } as PayeeLocationAnswer;
    },
  } as unknown as PayeeLocationService;
  return { service, state };
}

let replica: ReplicaDb;
let ai: StubAi;
let owner: ReturnType<typeof fakeOwnerLocation>;
let payeeLocation: ReturnType<typeof fakePayeeLocation>;
let accounts: ReturnType<typeof fakeAccounts>;
let events: AppEvents;
let resolver: PayeeResolver;

beforeEach(() => {
  replica = makeReplica();
  ai = new StubAi();
  owner = fakeOwnerLocation();
  payeeLocation = fakePayeeLocation(replica);
  accounts = fakeAccounts();
  transferWrites.lagging = false;
  transferWrites.calls = [];
  events = new AppEvents();
  resolver = new PayeeResolver(
    replica,
    new TransferMatcher(replica, accounts.service, new StructuredLoggerService()),
    new TxMatcher(replica, ai, new StructuredLoggerService()),
    fakeWriter(replica),
    ai,
    events,
    owner.service,
    payeeLocation.service,
    new StructuredLoggerService(),
  );
  resolver.onModuleInit();
});

afterEach(() => {
  resolver.onModuleDestroy();
});

async function run(...txIds: string[]) {
  for (const id of txIds) {
    resolver.enqueue(id);
  }
  await resolver.queue.onIdle();
}

const txRow = (id: string) => replica.db.select().from(bankTx).where(eq(bankTx.id, id)).get()!;
const results = (id: string, type: string) =>
  replica.db
    .select()
    .from(matcherResult)
    .where(and(eq(matcherResult.bankTxId, id), eq(matcherResult.type, type)))
    .orderBy(matcherResult.id)
    .all();

/** Costa Rica through the 20th, Guatemala from the 21st: the trip around IMPERIAL STORE. */
function trip() {
  for (let day = 11; day <= 20; day += 1) {
    const date = `2026-09-${day}`;
    owner.state.days.set(date, {
      date,
      country: 'CR',
      location: day === 20 ? 'Alajuela' : 'Tamarindo, Guanacaste',
      basis: 'observed',
      confidence: 'high',
      provisional: false,
      resolvedAt: '2026-10-01T00:00:00Z',
    });
  }
}

test('a new transaction is matched, then located, in that order', async () => {
  const known = addPayee(replica, 'La Torre', { locationKind: 'chain', country: 'GT' });
  addTx(replica, LA_TORRE, { payeeId: known, categoryId: 'groceries', date: '2026-06-01' });
  const id = addTx(replica, LA_TORRE, { date: '2026-07-10' });

  await run(id);

  assert.equal(txRow(id).payeeId, known);
  assert.equal(txRow(id).country, 'GT');
  assert.equal(txRow(id).location, 'Guatemala City');
  assert.equal(owner.state.ensured[0]!.length, 10, 'its ten-day window was resolved first');
  assert.deepEqual(results(id, 'location')[0]!.data, {
    purchaseDate: '2026-07-08',
    rule: 'single-country',
    country: 'GT',
    location: 'Guatemala City',
    final: true,
  });
});

test('a transaction that already has a payee is located without touching the matcher', async () => {
  const known = addPayee(replica, 'La Torre', { locationKind: 'chain', country: 'GT' });
  const id = addTx(replica, 'SOMETHING NEW            GUATE', {
    payeeId: known,
    categoryId: 'groceries',
    date: '2026-07-10',
  });

  await run(id);

  assert.equal(ai.calls, 0);
  assert.equal(results(id, 'exact').length, 0);
  assert.equal(txRow(id).country, 'GT');
});

test('a transaction the AI tier gave up on is located, not asked about again', async () => {
  const id = addTx(replica, 'TF: ACH INMEDIATO 9004228', { date: '2026-07-10' });
  addResult(replica, id, 'none');

  await run(id);

  assert.equal(ai.calls, 0);
  assert.equal(results(id, 'none').length, 1);
  assert.equal(txRow(id).payeeId, null);
  assert.equal(txRow(id).country, 'GT');
});

test('payee location: runs for a payee with no kind, whichever tier matched it', async () => {
  const unplaced = addPayee(replica, 'La Torre');
  addTx(replica, LA_TORRE, { payeeId: unplaced, categoryId: 'groceries', date: '2026-06-01' });
  const id = addTx(replica, LA_TORRE, { date: '2026-07-10' });

  await run(id);

  assert.equal(payeeLocation.state.calls.length, 1);
  assert.deepEqual(payeeLocation.state.calls[0], {
    payeeId: unplaced,
    trigger: {
      txId: id,
      date: '2026-07-10',
      description: LA_TORRE,
      // The matcher is handed the transaction's own location.
      ownerCountry: 'GT',
      ownerLocation: 'Guatemala City',
      privateCounterparty: false,
    },
  });
});

test('payee location: runs right after the AI tier creates a payee', async () => {
  const id = addTx(replica, 'ROSA JAMAICA             ESCUI', { date: '2026-07-10' });
  let created = '';
  ai.answer = () => {
    created = addPayee(replica, 'Rosa Jamaica Beach Club');
    return { type: 'ai', payeeId: created, categoryId: 'restaurants', data: { summary: '' } };
  };

  await run(id);

  assert.equal(txRow(id).payeeId, created);
  assert.deepEqual(
    payeeLocation.state.calls.map((c) => c.payeeId),
    [created],
  );
});

test('payee location: never for a payee that already has a kind, "unknown" included', async () => {
  for (const locationKind of ['local', 'chain', 'remote', 'unknown']) {
    const placed = addPayee(replica, `Payee ${locationKind}`, { locationKind });
    await run(
      addTx(replica, nextId('DESC'), { payeeId: placed, categoryId: 'c', date: '2026-07-10' }),
    );
  }
  assert.equal(payeeLocation.state.calls.length, 0);
});

test('payee location: not for a transaction that ends up with no payee', async () => {
  await run(addTx(replica, 'PERSONAL', { date: '2026-07-10' }));
  assert.equal(ai.calls, 1);
  assert.equal(payeeLocation.state.calls.length, 0);
});

test('payee location: a failed lookup is not repeated for the same payee in the same sweep', async () => {
  const unplaced = addPayee(replica, 'La Torre');
  const a = addTx(replica, LA_TORRE, { payeeId: unplaced, categoryId: 'c', date: '2026-07-10' });
  const b = addTx(replica, LA_TORRE, { payeeId: unplaced, categoryId: 'c', date: '2026-07-11' });
  payeeLocation.state.fail = true;

  await run(a, b);
  assert.equal(payeeLocation.state.calls.length, 1);
  // The failed lookup cost neither transaction its own location.
  assert.equal(txRow(a).country, 'GT');
  assert.equal(txRow(b).country, 'GT');

  // Once the queue has drained the slate is clean, and the next sweep asks again.
  assert.ok(owner.state.resets >= 1);
  payeeLocation.state.fail = false;
  await run(b);
  assert.equal(payeeLocation.state.calls.length, 2);
});

test('once a payee turns out to be a physical place abroad, its transactions are located again', async () => {
  trip();
  const imperial = addPayee(replica, 'Imperial Store');
  const earlier = addTx(replica, IMPERIAL, {
    payeeId: imperial,
    categoryId: 'c',
    date: '2026-09-22',
  });
  const id = addTx(replica, IMPERIAL, { payeeId: imperial, categoryId: 'c', date: '2026-09-23' });
  payeeLocation.state.answer = {
    kind: 'local',
    country: 'CR',
    location: 'Juan Santamaría airport',
  };

  await run(id);

  // First looked up with the payee's place unknown: two days before posting, back in Guatemala.
  // Then again once the payee was known to be in Costa Rica.
  assert.deepEqual(
    results(id, 'location').map((r) => (r.data as TxLocation).rule),
    ['posting-lag', 'payee-country'],
  );
  assert.equal(payeeLocation.state.calls[0]!.trigger.ownerCountry, 'GT');
  assert.equal(txRow(id).country, 'CR');
  // A local payee is one place, so the purchase is recorded there rather than where the day
  // as a whole resolved (Alajuela).
  assert.equal(txRow(id).location, 'Juan Santamaría airport');
  // The payee's other transaction is redone too, without waiting for its own turn.
  assert.equal(txRow(earlier).country, 'CR');
});

test('a payee re-asked and no longer a physical place has its transactions moved back', async () => {
  trip();
  // Filed as a chain before, so its bill was placed on the last day the owner was in Guatemala.
  const tigo = addPayee(replica, 'Tigo', { locationKind: 'chain', country: 'GT' });
  const opts = { payeeId: tigo, categoryId: 'c', date: '2026-09-18' };
  const id = addTx(replica, 'Tigo Guatemala           GUATE', opts);
  await run(id);
  assert.equal(txRow(id).country, 'GT');

  // Re-asked by hand: the kind is set back to NULL, and this time the answer is remote.
  replica.db.update(payee).set({ locationKind: null }).where(eq(payee.id, tigo)).run();
  payeeLocation.state.answer = { kind: 'remote', country: 'GT', location: null };
  const other = addTx(replica, 'Tigo Guatemala           GUATE', { ...opts, date: '2026-09-19' });
  await run(other);

  assert.equal(txRow(other).country, 'CR');
  assert.equal(txRow(id).country, 'CR', 'the one located under the old kind is redone too');
});

test('a remote payee does not write a second lookup', async () => {
  trip();
  const uber = addPayee(replica, 'Uber');
  const id = addTx(replica, 'UBER *TRIP HELP.UBER.C NL', {
    payeeId: uber,
    categoryId: 'c',
    date: '2026-09-23',
  });
  payeeLocation.state.answer = { kind: 'remote', country: 'US', location: null };

  await run(id);

  assert.equal(results(id, 'location').length, 1);
  assert.equal(txRow(id).country, 'GT');
});

test('a lookup that says nothing new writes nothing', async () => {
  const placed = addPayee(replica, 'La Torre', { locationKind: 'chain', country: 'GT' });
  const id = addTx(replica, LA_TORRE, { payeeId: placed, categoryId: 'c', date: '2026-07-10' });

  await run(id);
  await run(id);
  assert.equal(results(id, 'location').length, 1);

  // The same place, now final, is news: the sweep keeps selecting a transaction until it is.
  owner.state.days.set('2026-07-10', {
    date: '2026-07-10',
    country: 'GT',
    location: 'Guatemala City',
    basis: 'observed',
    confidence: 'high',
    provisional: true,
    resolvedAt: '2026-10-01T00:00:00Z',
  });
  const recent = addTx(replica, LA_TORRE, { payeeId: placed, categoryId: 'c', date: '2026-07-10' });
  await run(recent);
  owner.state.days.delete('2026-07-10');
  await run(recent);
  assert.deepEqual(
    results(recent, 'location').map((r) => (r.data as TxLocation).final),
    [false, true],
  );
});

test('a location set by hand is never looked up over', async () => {
  // A charge at Miami's airport, placed there by hand: the days alone would say Guatemala City.
  const hudson = addPayee(replica, 'Hudson News');
  const id = addTx(replica, 'HUDSONNEWS  ST708        MIAMI', {
    payeeId: hudson,
    categoryId: 'c',
    date: '2026-07-10',
    country: 'US',
    location: 'Miami, Florida',
  });
  const byHand = {
    purchaseDate: '2026-07-08',
    rule: 'by-hand',
    country: 'US',
    location: 'Miami, Florida',
    final: true,
  };
  addResult(replica, id, 'location', byHand);

  // Its payee has no kind yet, so this run also asks about it and relocates its transactions.
  await run(id);

  assert.equal(payeeLocation.state.calls.length, 1, 'the payee was still looked up');
  assert.deepEqual(
    results(id, 'location').map((r) => r.data),
    [byHand],
  );
  assert.equal(txRow(id).country, 'US');
  assert.equal(txRow(id).location, 'Miami, Florida');
});

test('a location failure never costs a transaction its payee', async () => {
  const known = addPayee(replica, 'La Torre', { locationKind: 'chain', country: 'GT' });
  addTx(replica, LA_TORRE, { payeeId: known, categoryId: 'groceries', date: '2026-06-01' });
  const id = addTx(replica, LA_TORRE, { date: '2026-07-10' });
  owner.state.failLocate = true;

  await run(id);

  assert.equal(txRow(id).payeeId, known);
  assert.equal(results(id, 'exact').length, 1);
  assert.equal(txRow(id).country, null);
  assert.equal(results(id, 'location').length, 0, 'nothing terminal is recorded');
});

test('a failed match is still located', async () => {
  const id = addTx(replica, 'NEW MERCHANT             GUATE', { date: '2026-07-10' });
  ai.answer = () => {
    throw new Error('agent returned no structured output');
  };

  await run(id);

  assert.equal(txRow(id).payeeId, null);
  assert.equal(results(id, 'none').length, 0);
  assert.equal(txRow(id).country, 'GT');
});

test('with location switched off, only payee matching runs', async () => {
  owner.state.enabled = false;
  const unplaced = addPayee(replica, 'La Torre');
  addTx(replica, LA_TORRE, { payeeId: unplaced, categoryId: 'groceries', date: '2026-06-01' });
  const id = addTx(replica, LA_TORRE, { date: '2026-07-10' });

  await run(id);

  assert.equal(txRow(id).payeeId, unplaced);
  assert.equal(txRow(id).country, null);
  assert.equal(owner.state.ensured.length, 0);
  assert.equal(payeeLocation.state.calls.length, 0);
});

test('transfers, reconciliation rows and pre-2026 rows are left entirely alone', async () => {
  const ids = [
    addTx(replica, 'TRANSF. PROPIA', { transferBankAccountId: 'acct-2', date: '2026-07-10' }),
    addTx(replica, 'AJUSTE', { reconcile: true, date: '2026-07-10' }),
    addTx(replica, LA_TORRE, { date: '2025-12-31' }),
  ];
  await run(...ids);

  assert.equal(ai.calls, 0);
  assert.equal(owner.state.ensured.length, 0);
  for (const id of ids) {
    assert.equal(txRow(id).country, null);
  }
});

test('sweep: resolves every day the batch needs in one pass before any transaction', async () => {
  const placed = addPayee(replica, 'La Torre', { locationKind: 'chain', country: 'GT' });
  addTx(replica, LA_TORRE, { payeeId: placed, categoryId: 'c', date: '2026-03-10' });
  addTx(replica, LA_TORRE, { payeeId: placed, categoryId: 'c', date: '2026-07-10' });

  resolver.sweep();
  await resolver.queue.onIdle();

  const first = owner.state.ensured[0]!;
  assert.equal(first.length, 20, 'both windows, in the one call');
  assert.ok(first.includes('2026-03-01') && first.includes('2026-07-10'));
  assert.deepEqual(owner.state.places[0], [LA_TORRE, LA_TORRE], 'and every description');

  // Everything is final now, so a second sweep finds nothing to do.
  owner.state.ensured.length = 0;
  resolver.sweep();
  await resolver.queue.onIdle();
  assert.equal(owner.state.ensured.length, 0);
});

test('runSweep: resolves only once the queue is empty, and refuses a second one meanwhile', async () => {
  const placed = addPayee(replica, 'La Torre', { locationKind: 'chain', country: 'GT' });
  addTx(replica, LA_TORRE, { payeeId: placed, categoryId: 'c', date: '2026-03-10' });

  const first = resolver.runSweep();
  await assert.rejects(resolver.runSweep(), SweepInProgress);
  await first;
  assert.equal(resolver.queue.size + resolver.queue.pending, 0);
  assert.ok(owner.state.ensured.length > 0, 'the sweep ran its work before resolving');
  // Done: another one may run.
  await resolver.runSweep();
});

/** Both sides of one transfer from savings to checking, as the bank lists them. */
function transfer(outbound: Parameters<typeof addTx>[2] = {}) {
  const shared = { date: '2026-10-04', docNo: '4230119' };
  return {
    inbound: addTx(replica, FROM_SAVINGS, { ...shared, amountCents: 826267 }),
    outbound: addTx(replica, 'BANCA MOVIL', {
      ...shared,
      bankAccountId: SAVINGS.id,
      amountCents: -826267,
      ...outbound,
    }),
  };
}

test('transfer: both sides are marked with the other account, whichever arrives first', async () => {
  const { inbound, outbound } = transfer();

  await run(outbound, inbound);

  assert.equal(txRow(outbound).transferBankAccountId, CHECKING.id);
  assert.equal(txRow(inbound).transferBankAccountId, SAVINGS.id);
  assert.deepEqual(results(outbound, 'transfer')[0]!.data, {
    rule: 'banco-industrial-named-account',
    partnerTxId: inbound,
  });
  assert.equal(results(inbound, 'transfer').length, 1, 'marked once, not again on its own turn');
});

test('transfer: neither side is given a payee or a location', async () => {
  const housekeeper = addPayee(replica, 'Housekeeper', { locationKind: 'unknown' });
  addTx(replica, 'BANCA MOVIL', { payeeId: housekeeper, categoryId: 'c', date: '2026-06-14' });
  const { inbound, outbound } = transfer();

  await run(outbound, inbound);

  assert.equal(txRow(outbound).payeeId, null, 'not copied from the last BANCA MOVIL');
  assert.equal(ai.calls, 0);
  assert.equal(results(outbound, 'exact').length, 0);
  assert.equal(results(inbound, 'location').length, 0);
});

test('transfer: a payee the other side was already given is cleared', async () => {
  const housekeeper = addPayee(replica, 'Housekeeper', { locationKind: 'unknown' });
  const { inbound, outbound } = transfer({ payeeId: housekeeper, categoryId: 'c' });

  await run(inbound);

  assert.equal(txRow(outbound).payeeId, null);
  assert.equal(txRow(outbound).categoryId, null);
  assert.equal(txRow(outbound).transferBankAccountId, CHECKING.id);
});

test('transfer: a side already marked on its own is not marked again when the other arrives', async () => {
  const inbound = addTx(replica, FROM_SAVINGS, {
    date: '2026-10-04',
    docNo: '4230119',
    amountCents: 826267,
  });
  await run(inbound);
  assert.equal(txRow(inbound).transferBankAccountId, SAVINGS.id);

  const outbound = addTx(replica, 'BANCA MOVIL', {
    date: '2026-10-04',
    docNo: '4230119',
    bankAccountId: SAVINGS.id,
    amountCents: -826267,
  });
  await run(outbound);

  assert.equal(txRow(outbound).transferBankAccountId, CHECKING.id);
  assert.equal(results(inbound, 'transfer').length, 1);
});

test('transfer: the sweep finds one among transactions with nothing else left to do', async () => {
  const housekeeper = addPayee(replica, 'Housekeeper', { locationKind: 'unknown' });
  const { inbound, outbound } = transfer({ payeeId: housekeeper, categoryId: 'c' });
  const final = { purchaseDate: '2026-10-02', rule: 'single-country', country: 'GT', final: true };
  addResult(replica, inbound, 'none');
  addResult(replica, inbound, 'location', { ...final, location: 'Guatemala City' });
  addResult(replica, outbound, 'location', { ...final, location: 'Guatemala City' });

  resolver.sweep();
  await resolver.queue.onIdle();

  assert.equal(txRow(inbound).transferBankAccountId, SAVINGS.id);
  assert.equal(txRow(outbound).transferBankAccountId, CHECKING.id);
  assert.equal(txRow(outbound).payeeId, null);
  assert.equal(transferWrites.calls.length, 1, 'one write, though both rows were read as unmarked');
});

test('transfer: a side whose mark has not reached the replica yet is not written again', async () => {
  const { inbound, outbound } = transfer();
  transferWrites.lagging = true;

  await run(outbound, inbound);

  assert.equal(transferWrites.calls.length, 1);
  assert.equal(ai.calls, 0, 'nor is it matched to a payee in the meantime');
});

test('transfer: when the accounts cannot be read, the transaction is still matched', async () => {
  const known = addPayee(replica, 'La Torre', { locationKind: 'chain', country: 'GT' });
  addTx(replica, LA_TORRE, { payeeId: known, categoryId: 'groceries', date: '2026-06-01' });
  const id = addTx(replica, LA_TORRE, { date: '2026-07-10' });
  accounts.state.fail = true;

  await run(id);

  assert.equal(txRow(id).payeeId, known);
});

// ---- the bank's transfer detail (bank_tx_detail) ----
//
// BAC's statement says only `TF:ACH PERSONAS <reference>`; its history page names who was paid.
// Names, account numbers and amounts below are invented, in the shapes the bank prints.

/** A third party's account at Banco Industrial, as the scraper stores its identity. */
const PERSON = counterpartyAccountId('977000123', 'Banco Industrial', 'gt')!;
const PERSON_NAME = 'MARIA EJEMPLO LOPEZ';

/** A transfer sent from BAC Guatemala, posted on `date`, and (unless `withDetail` is false) its
 *  history entry, listed three days earlier. */
function sentTo(
  counterparty: string | null,
  opts: {
    docNo: string;
    date?: string;
    amountCents?: number;
    memo?: string | null;
    name?: string | null;
    withDetail?: boolean;
    payeeId?: string | null;
    categoryId?: string | null;
    description?: string;
  },
) {
  const date = opts.date ?? '2026-06-22';
  const amountCents = opts.amountCents ?? -210000;
  const tx = addTx(replica, opts.description ?? `TF:ACH PERSONAS ${opts.docNo}`, {
    bankAccountId: BAC_GT.id,
    docNo: opts.docNo,
    date,
    amountCents,
    payeeId: opts.payeeId ?? null,
    categoryId: opts.categoryId ?? null,
  });
  const detail =
    opts.withDetail === false
      ? null
      : addDetail(replica, {
          bankAccountId: BAC_GT.id,
          reference: opts.docNo,
          date: addDays(date, -3),
          amountCents,
          counterpartyName: opts.name === undefined ? PERSON_NAME : opts.name,
          counterpartyBank: 'Banco Industrial',
          counterpartyAccountId: counterparty,
          transferType: 'GuateACH',
          memo: opts.memo ?? null,
        });
  return { tx, detail };
}

async function detailPersisted(detailId: string, op: 'insert' | 'update' = 'insert') {
  await events.emit('replica-sync.row-persisted', { table: 'bank_tx_detail', op, id: detailId });
  await resolver.queue.onIdle();
}

const hashOf = (detailId: string) =>
  replica.db.select().from(bankTxDetail).where(eq(bankTxDetail.id, detailId)).get()!.evidenceHash;

/** The landlord, paid by hand last month: the history the counterparty tier copies from. With
 *  `uncategorized`, that payment has no category, so the payee has none to copy. */
function paidLastMonth({ uncategorized = false } = {}) {
  const landlord = addPayee(replica, 'Maria Ejemplo', { locationKind: 'unknown' });
  const earlier = sentTo(PERSON, {
    docNo: '900000106',
    date: '2026-05-22',
    payeeId: landlord,
    categoryId: uncategorized ? null : 'rent',
  });
  return { landlord, earlier };
}

const byMemo = (tx: MatchableTx): CategoryOutcome =>
  tx.detail?.memo === 'renta junio'
    ? { type: 'ai-category', categoryId: 'rent', data: { summary: 'the note says rent' } }
    : tx.detail?.memo === 'prestamo'
      ? { type: 'ai-category', categoryId: 'loans', data: { summary: 'the note says loan' } }
      : { type: 'category-none', data: { summary: 'the note does not say' } };

test("detail: a repeat counterparty gets the last payee paid and that payee's last category", async () => {
  const { landlord, earlier } = paidLastMonth();
  const later = sentTo(PERSON, { docNo: '900000101', memo: 'prestamo' });
  ai.categoryAnswer = byMemo;

  await run(later.tx);

  assert.equal(txRow(later.tx).payeeId, landlord);
  assert.equal(txRow(later.tx).categoryId, 'rent', "the payee's last category (owner's call)");
  assert.equal(ai.calls, 0, 'no full AI run');
  assert.equal(ai.categoryCalls.length, 0, 'no AI category pass: the payee has a category');
  const [verdict] = results(later.tx, 'counterparty');
  assert.equal(verdict!.payeeId, landlord);
  assert.equal(verdict!.categoryId, null, 'the payee verdict assigns the payee');
  assert.deepEqual(verdict!.data, {
    detailId: later.detail,
    sourceTxId: earlier.tx,
    evidenceHash: hashOf(later.detail!),
  });
  const [copied] = results(later.tx, 'payee-category');
  assert.equal(copied!.categoryId, 'rent');
  assert.equal(copied!.sourceTxId, earlier.tx);
});

test("detail: with no category in the payee's history, the AI picks one from the note", async () => {
  const { landlord } = paidLastMonth({ uncategorized: true });
  const rent = sentTo(PERSON, { docNo: '900000101', memo: 'renta junio' });
  const unclear = sentTo(PERSON, { docNo: '900000108', date: '2026-06-28', amountCents: -5000 });
  ai.categoryAnswer = byMemo;

  await run(rent.tx, unclear.tx);

  assert.equal(txRow(rent.tx).payeeId, landlord);
  assert.equal(txRow(rent.tx).categoryId, 'rent');
  assert.equal(results(rent.tx, 'ai-category').length, 1);
  // Now the payee has a category: the next transfer copies it rather than asking.
  assert.equal(txRow(unclear.tx).categoryId, 'rent');
  assert.equal(results(unclear.tx, 'payee-category').length, 1);
  assert.equal(ai.categoryCalls.length, 1);
});

test('detail: exact and rule tiers give the payee; its last category comes with it', async () => {
  const known = addPayee(replica, 'Ejemplo Rentals', { locationKind: 'local', country: 'GT' });
  const prior = addTx(replica, 'TEF A : 960000105', {
    bankAccountId: BAC_GT.id,
    payeeId: known,
    categoryId: 'rent',
    date: '2026-04-01',
  });
  // A list-only entry: a name, no account identity, so the counterparty tier cannot run.
  const tef = sentTo(null, { docNo: '400000103', description: 'TEF A : 960000105' });

  await run(tef.tx);

  assert.equal(txRow(tef.tx).payeeId, known);
  assert.equal(txRow(tef.tx).categoryId, 'rent');
  const [verdict] = results(tef.tx, 'exact');
  assert.equal(verdict!.categoryId, null);
  assert.deepEqual(verdict!.data, { evidenceHash: hashOf(tef.detail!), payeeOnly: true });
  assert.equal(results(tef.tx, 'payee-category')[0]!.sourceTxId, prior);
  assert.equal(ai.categoryCalls.length, 0);
});

test('detail: with no payee in history, the AI tier runs in full and is told the counterparty', async () => {
  const later = sentTo(PERSON, { docNo: '900000101', memo: 'renta junio' });
  let created = '';
  ai.answer = () => {
    created = addPayee(replica, 'Maria Ejemplo');
    return { type: 'ai', payeeId: created, categoryId: 'rent', data: { summary: 'the note' } };
  };

  await run(later.tx);

  assert.equal(ai.seen[0]!.detail?.id, later.detail);
  assert.equal(txRow(later.tx).payeeId, created);
  assert.equal(txRow(later.tx).categoryId, 'rent');
  assert.equal(ai.categoryCalls.length, 0);
  assert.equal(
    (results(later.tx, 'ai')[0]!.data as { evidenceHash: string }).evidenceHash,
    hashOf(later.detail!),
  );
  // A payee made from a private individual's transfer is placed without a web search.
  assert.equal(payeeLocation.state.calls[0]!.trigger.privateCounterparty, true);
});

test("detail: a business counterparty's payee is looked up as usual", async () => {
  const later = sentTo(counterpartyAccountId('977000555', 'Banco Industrial', 'gt'), {
    docNo: '900000101',
    name: 'INVERSIONES EJEMPLO, S.A.',
  });
  ai.answer = () => ({
    type: 'ai',
    payeeId: addPayee(replica, 'Inversiones Ejemplo'),
    categoryId: 'c',
    data: { summary: '' },
  });

  await run(later.tx);

  assert.equal(payeeLocation.state.calls[0]!.trigger.privateCounterparty, false);
});

test('detail: a category decline is terminal until the evidence changes', async () => {
  paidLastMonth({ uncategorized: true });
  const later = sentTo(PERSON, { docNo: '900000101' });

  await run(later.tx);
  assert.equal(ai.categoryCalls.length, 1);
  assert.equal(results(later.tx, 'category-none').length, 1);

  resolver.sweep();
  await resolver.queue.onIdle();
  assert.equal(ai.categoryCalls.length, 1, 'the sweep does not ask again');
  assert.deepEqual(selectEvidenceWork(replica, '2026-01-01'), []);

  // The detail page is read later and adds the owner's note: new evidence, a new question.
  updateDetail(replica, later.detail!, { memo: 'prestamo' });
  ai.categoryAnswer = byMemo;
  resolver.sweep();
  await resolver.queue.onIdle();
  assert.equal(ai.categoryCalls.length, 2);
  assert.equal(txRow(later.tx).categoryId, 'loans');
  assert.equal(results(later.tx, 'evidence').length, 1, 'the same payee, confirmed');
});

test('detail: an interrupted category pass writes nothing and the next sweep retries it', async () => {
  const { landlord } = paidLastMonth({ uncategorized: true });
  const later = sentTo(PERSON, { docNo: '900000101', memo: 'renta junio' });
  ai.categoryAnswer = () => Promise.reject(new Error('agent stalled'));

  await run(later.tx);
  assert.equal(txRow(later.tx).payeeId, landlord);
  assert.equal(txRow(later.tx).categoryId, null);
  assert.equal(results(later.tx, 'category-none').length, 0);
  assert.deepEqual(
    selectEvidenceWork(replica, '2026-01-01').map((r) => r.id),
    [later.tx],
  );

  ai.categoryAnswer = byMemo;
  resolver.sweep();
  await resolver.queue.onIdle();
  assert.equal(txRow(later.tx).categoryId, 'rent');
  assert.equal(txRow(later.tx).payeeId, landlord);
  assert.deepEqual(selectEvidenceWork(replica, '2026-01-01'), []);
});

test('detail: the statement row first, then its detail — re-opened and matched by it', async () => {
  const { landlord } = paidLastMonth();
  const later = sentTo(PERSON, { docNo: '900000101', withDetail: false });

  await run(later.tx);
  assert.equal(results(later.tx, 'none').length, 1, 'nothing to go on yet');

  const detail = addDetail(replica, {
    bankAccountId: BAC_GT.id,
    reference: '900000101',
    date: '2026-06-19',
    amountCents: -210000,
    counterpartyName: PERSON_NAME,
    counterpartyAccountId: PERSON,
  });
  await detailPersisted(detail);

  assert.equal(txRow(later.tx).payeeId, landlord);
  assert.equal(ai.calls, 1, 'the AI tier is not asked again: history answered');
});

test('detail: the detail first, then its statement row — the same outcome', async () => {
  const { landlord } = paidLastMonth();
  const detail = addDetail(replica, {
    bankAccountId: BAC_GT.id,
    reference: '900000101',
    date: '2026-06-19',
    amountCents: -210000,
    counterpartyName: PERSON_NAME,
    counterpartyAccountId: PERSON,
  });
  await detailPersisted(detail);
  assert.equal(ai.calls, 0, 'no statement row to join yet');

  const later = sentTo(PERSON, { docNo: '900000101', withDetail: false });
  await run(later.tx);

  assert.equal(txRow(later.tx).payeeId, landlord);
  assert.equal(results(later.tx, 'none').length, 0);
});

test('detail: one that arrives while its transaction is being processed runs it again', async () => {
  const { landlord } = paidLastMonth();
  const later = sentTo(PERSON, { docNo: '900000101', withDetail: false });
  ai.answer = () => {
    // Persisted while the agent is still thinking about the transaction.
    addDetail(replica, {
      bankAccountId: BAC_GT.id,
      reference: '900000101',
      date: '2026-06-19',
      amountCents: -210000,
      counterpartyName: PERSON_NAME,
      counterpartyAccountId: PERSON,
    });
    resolver.enqueue(later.tx);
    return { type: 'none' };
  };

  await run(later.tx);

  assert.equal(ai.calls, 1);
  assert.equal(txRow(later.tx).payeeId, landlord, 'the second pass saw the detail');
});

test('detail: a payee set by hand is never changed, and nothing is recorded', async () => {
  paidLastMonth();
  const mine = addPayee(replica, 'Mi Prima', { locationKind: 'unknown' });
  const later = sentTo(PERSON, { docNo: '900000101', payeeId: mine, categoryId: 'gifts' });

  await run(later.tx);
  resolver.sweep();
  await resolver.queue.onIdle();

  assert.equal(txRow(later.tx).payeeId, mine);
  assert.equal(txRow(later.tx).categoryId, 'gifts');
  assert.equal(ai.categoryCalls.length, 0);
  for (const type of ['counterparty', 'evidence', 'exact', 'ai-category']) {
    assert.equal(results(later.tx, type).length, 0, type);
  }
});

test('detail: a payee changed by hand after an automated one is left alone too', async () => {
  paidLastMonth();
  const mine = addPayee(replica, 'Mi Prima', { locationKind: 'unknown' });
  const later = sentTo(PERSON, { docNo: '900000101', payeeId: mine, categoryId: 'gifts' });
  addResult(replica, later.tx, 'exact', null, { payeeId: 'payee-other', categoryId: 'gifts' });

  await run(later.tx);

  assert.equal(txRow(later.tx).payeeId, mine);
  assert.equal(results(later.tx, 'evidence').length, 1, 'looked at, so not re-opened again');
  assert.deepEqual(selectEvidenceWork(replica, '2026-01-01'), []);
});

test('detail: an automated payee the counterparty contradicts is replaced (owner decision 2)', async () => {
  const { landlord } = paidLastMonth();
  const wrong = addPayee(replica, 'Wrong Guess', { locationKind: 'unknown' });
  const later = sentTo(PERSON, {
    docNo: '900000101',
    payeeId: wrong,
    categoryId: 'misc',
    memo: 'renta junio',
  });
  // Matched by description before the detail was known (a verdict with no evidence hash).
  const verdictId = addResult(replica, later.tx, 'rule', null, {
    payeeId: wrong,
    categoryId: 'misc',
  });
  ai.categoryAnswer = byMemo;

  resolver.sweep();
  await resolver.queue.onIdle();

  assert.equal(txRow(later.tx).payeeId, landlord);
  assert.equal(txRow(later.tx).categoryId, 'rent', 'cleared, then chosen by the category pass');
  const [verdict] = results(later.tx, 'counterparty');
  assert.deepEqual((verdict!.data as { replaced: unknown }).replaced, {
    payeeId: wrong,
    categoryId: 'misc',
    verdictId,
  });
});

test('detail: an automated payee whose category was set by hand is not replaced', async () => {
  paidLastMonth();
  const wrong = addPayee(replica, 'Wrong Guess', { locationKind: 'unknown' });
  const later = sentTo(PERSON, { docNo: '900000101', payeeId: wrong, categoryId: 'gifts' });
  addResult(replica, later.tx, 'rule', null, { payeeId: wrong, categoryId: 'misc' });

  await run(later.tx);

  assert.equal(txRow(later.tx).payeeId, wrong);
  assert.equal(txRow(later.tx).categoryId, 'gifts');
  assert.equal(results(later.tx, 'evidence').length, 1);
});

test('detail: an identical re-read changes nothing', async () => {
  paidLastMonth();
  const later = sentTo(PERSON, { docNo: '900000101', memo: 'renta junio' });
  ai.categoryAnswer = byMemo;
  await run(later.tx);
  const verdicts = () =>
    replica.db
      .select()
      .from(matcherResult)
      .where(eq(matcherResult.bankTxId, later.tx))
      .all()
      .filter((r) => r.type !== 'location').length;
  const before = verdicts();

  await detailPersisted(later.detail!, 'update');
  resolver.sweep();
  await resolver.queue.onIdle();

  assert.equal(verdicts(), before);
  assert.equal(ai.categoryCalls.length, 0, 'the category was copied from the payee');
});

test('detail: an ambiguous join is no evidence at all', async () => {
  const known = addPayee(replica, 'Ejemplo Rentals', { locationKind: 'local', country: 'GT' });
  addTx(replica, 'TF:ACH PERSONAS 900000101', {
    bankAccountId: BAC_GT.id,
    payeeId: known,
    categoryId: 'rent',
    date: '2026-04-01',
  });
  // Two statement rows the one detail could match: neither is joined.
  const a = sentTo(PERSON, { docNo: '900000101' });
  const b = sentTo(PERSON, { docNo: '900000101', date: '2026-06-24', withDetail: false });

  await run(a.tx, b.tx);

  assert.equal(txRow(a.tx).payeeId, known);
  assert.equal(txRow(a.tx).categoryId, 'rent', 'matched the ordinary way, category included');
  assert.equal(ai.categoryCalls.length, 0);
});

test('detail: one naming another tracked account marks a transfer to it', async () => {
  const out = sentTo(counterpartyAccountId('CR00010200009000000027', 'BAC Credomatic', 'gt'), {
    docNo: '900000102',
  });
  const inbound = addTx(replica, 'TEF DE: 900000102', {
    bankAccountId: BAC_CR.id,
    docNo: '900000102',
    date: '2026-06-23',
    amountCents: 210000,
  });

  await run(out.tx);

  assert.equal(txRow(out.tx).transferBankAccountId, BAC_CR.id);
  assert.equal(txRow(inbound).transferBankAccountId, BAC_GT.id);
  assert.deepEqual(results(out.tx, 'transfer')[0]!.data, {
    rule: 'bank-detail-names-tracked-account',
    partnerTxId: inbound,
  });
  assert.equal(ai.calls + ai.categoryCalls.length, 0);
});

test('transfer: a partner already marked to a different account is left alone', async () => {
  const { inbound, outbound } = transfer({ transferBankAccountId: BAC_GT.id });

  await run(inbound);

  assert.equal(txRow(inbound).transferBankAccountId, SAVINGS.id, 'the proven side is marked');
  assert.equal(txRow(outbound).transferBankAccountId, BAC_GT.id, 'the other mark is kept');
  assert.deepEqual(results(inbound, 'transfer')[0]!.data, {
    rule: 'banco-industrial-named-account',
    partnerTxId: null,
  });
  assert.equal(results(outbound, 'transfer').length, 0);
});

test('detail: the private-individual check ignores rows with no detail, not one naming a business', async () => {
  const cousin = addPayee(replica, 'Ejemplo Store');
  addTx(replica, 'EJEMPLO STORE            GUATE', {
    payeeId: cousin,
    categoryId: 'c',
    date: '2026-06-01',
  });
  // A card purchase has no detail: it says nothing about who the payee is.
  const other = sentTo(counterpartyAccountId('977000556', 'Banco Industrial', 'gt'), {
    docNo: '900000109',
    payeeId: cousin,
    categoryId: 'c',
    name: 'OTRA PERSONA EJEMPLO',
  });
  addResult(replica, other.tx, 'evidence', { evidenceHash: hashOf(other.detail!) });

  await run(other.tx);

  assert.equal(payeeLocation.state.calls[0]!.trigger.privateCounterparty, true, 'neutral rows');

  // A detail naming a business among the payee's transactions makes it a business.
  replica.db.update(payee).set({ locationKind: null }).where(eq(payee.id, cousin)).run();
  sentTo(counterpartyAccountId('977000557', 'Banco Industrial', 'gt'), {
    docNo: '900000110',
    date: '2026-06-10',
    payeeId: cousin,
    categoryId: 'c',
    name: 'EJEMPLO STORE, S.A.',
  });
  await run(other.tx);
  assert.equal(payeeLocation.state.calls[1]!.trigger.privateCounterparty, false);
});
