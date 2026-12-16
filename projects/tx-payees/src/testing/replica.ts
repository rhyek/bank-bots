import { detailEvidenceHash } from '@bank-bots/db';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { ReplicaDb } from '~/replica-db/replica-db.service';
import * as schema from '~/replica-db/replica-schema';

/**
 * An in-memory stand-in for ReplicaDb, set up the way ReplicaDb.onModuleInit does it: create the
 * schema and register regexp(). Without that function every REGEXP query fails at prepare().
 */
export function makeReplica(): ReplicaDb {
  const sqlite = new Database(':memory:');
  sqlite.exec(schema.CREATE_SCHEMA_SQL);
  sqlite.function('regexp', (pattern: string, value: string) =>
    value != null && new RegExp(pattern, 'i').test(value) ? 1 : 0,
  );
  return { raw: sqlite, db: drizzle(sqlite, { schema }) } as unknown as ReplicaDb;
}

const STAMP = '2026-07-01T00:00:00Z';
let seq = 0;

/** Ids ascend with insertion, mirroring uuidv7 — so "most recent" tiebreaks as in production. */
export function nextId(prefix: string): string {
  return `${prefix}-${String(++seq).padStart(5, '0')}`;
}

export function addPayee(
  replica: ReplicaDb,
  name: string,
  place: { locationKind?: string | null; country?: string | null; location?: string | null } = {},
): string {
  const id = nextId('payee');
  replica.db
    .insert(schema.payee)
    .values({ id, name, ...place, createdAt: STAMP, updatedAt: STAMP })
    .run();
  return id;
}

export function addTx(
  replica: ReplicaDb,
  description: string,
  opts: Partial<typeof schema.bankTx.$inferInsert> = {},
): string {
  const id = nextId('tx');
  const date = opts.date ?? '2026-07-01';
  replica.db
    .insert(schema.bankTx)
    .values({
      id,
      bankAccountId: 'acct-1',
      month: date.slice(0, 7),
      date,
      docNo: 'D1',
      description,
      amountCents: -1000,
      reconcile: false,
      createdAt: STAMP,
      updatedAt: STAMP,
      ...opts,
    })
    .run();
  return id;
}

export function addResult(
  replica: ReplicaDb,
  bankTxId: string,
  type: string,
  data: unknown = null,
  row: { payeeId?: string | null; categoryId?: string | null; sourceTxId?: string | null } = {},
): string {
  const id = nextId('result');
  replica.db
    .insert(schema.matcherResult)
    .values({ id, bankTxId, type, data, ...row, createdAt: STAMP, updatedAt: STAMP })
    .run();
  return id;
}

/**
 * A `bank_tx_detail` row. Its evidence hash is derived from the evidence fields with the real
 * function, so a test that changes the evidence changes the hash the way the scraper would.
 */
export function addDetail(
  replica: ReplicaDb,
  opts: Partial<typeof schema.bankTxDetail.$inferInsert> & {
    bankAccountId: string;
    reference: string;
    date: string;
    amountCents: number;
  },
): string {
  const id = nextId('detail');
  const row = {
    id,
    source: 'bac-transfers',
    direction: opts.amountCents < 0 ? 'out' : 'in',
    transferType: null,
    counterpartyName: null,
    counterpartyBank: null,
    counterpartyAccountId: null,
    memo: null,
    detailFetchedAt: STAMP,
    createdAt: STAMP,
    updatedAt: STAMP,
    ...opts,
  };
  replica.db
    .insert(schema.bankTxDetail)
    .values({ ...row, evidenceHash: opts.evidenceHash ?? detailEvidenceHash(row) })
    .run();
  return id;
}

/** Change a detail's evidence (as a detail page read would), recomputing its hash. */
export function updateDetail(
  replica: ReplicaDb,
  id: string,
  patch: Partial<typeof schema.bankTxDetail.$inferInsert>,
) {
  const current = replica.db
    .select()
    .from(schema.bankTxDetail)
    .where(eq(schema.bankTxDetail.id, id))
    .get()!;
  const next = { ...current, ...patch };
  replica.db
    .update(schema.bankTxDetail)
    .set({ ...patch, evidenceHash: detailEvidenceHash(next) })
    .where(eq(schema.bankTxDetail.id, id))
    .run();
}
