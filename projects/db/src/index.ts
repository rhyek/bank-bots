import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema';

// Opening a connection to the hosted database costs ~340 ms on top of a query's ~80 ms round trip,
// and pg closes an idle connection after 10 seconds by default. A process that answers people (the
// web app) sets DB_POOL_IDLE_TIMEOUT_MS so its connections stay open between page loads; without
// it every query of every page paid for a new connection. Unset, pg's defaults apply.
const poolNumber = (name: string) => {
  const raw = process.env[name];
  return raw ? Number(raw) : undefined;
};

// One pool per process, kept on `globalThis`: a dev server re-evaluates this module on every code
// reload, and a pool per evaluation, each holding its connections open, ran the hosted database
// out of connections (its session pooler allows 15 in all).
const shared = globalThis as { __bankBotsPool?: pg.Pool };

function createPool() {
  const created = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    idleTimeoutMillis: poolNumber('DB_POOL_IDLE_TIMEOUT_MS'),
    max: poolNumber('DB_POOL_MAX'),
    keepAlive: true,
  });
  // An idle connection the server or the network dropped: pg removes it from the pool and emits
  // this. With no listener the error is unhandled and takes the process down.
  created.on('error', () => {});
  return created;
}

export const pool = (shared.__bankBotsPool ??= createPool());

// Pass `schema` so the RQB (`db.query.bankTxs` / `db.query.config`) is available.
export const db = drizzle(pool, { schema });

export {
  bankAccount,
  bankTx,
  payee,
  categoryGroup,
  category,
  config,
  matchingRule,
  matcherResult,
  ownerDayLocation,
  payeeLocationResult,
  placeField,
  scrapeRun,
  bankTxDetail,
  bankTxDetailRead,
} from './schema';

export { keysetBefore, type TxCursor } from './keyset';

// This package owns the `uuid` dependency (see schema.ts, which uses it for uuidv7 primary keys).
// Re-exported so consumers minting an id app-side — e.g. the web app creating a payee — use the
// same generator rather than adding their own `uuid` dependency.
export { v7 as uuidv7 } from 'uuid';

// Re-export the drizzle-orm query helpers consumers need, so @bank-bots/db is the single owner of
// the drizzle-orm dependency. Importing drizzle-orm directly from a consumer creates a second
// physical instance under pnpm (its optional `pg` peer resolves differently), whose SQL types are
// "unrelated" to this package's — so consumers get their operators from here instead.
export {
  and,
  or,
  not,
  eq,
  ne,
  gt,
  gte,
  lt,
  lte,
  inArray,
  notInArray,
  isNull,
  isNotNull,
  like,
  ilike,
  between,
  asc,
  desc,
  count,
  sql,
  sum,
  countDistinct,
  type SQL,
} from 'drizzle-orm';

// Same reasoning as above, for the pg-specific helpers. `alias` is needed by any consumer doing a
// self-join (e.g. resolving a transfer's counterpart account off `bank_tx`), and the table it
// returns must come from this package's drizzle instance to stay assignable to the query builder.
export { alias } from 'drizzle-orm/pg-core';

export {
  institutionOf,
  bacCountryOf,
  accountId,
  trackedAccountId,
  counterpartyAccountId,
} from './account-identity';
export {
  MAX_POSTING_LAG_DAYS,
  DETAIL_SOURCES,
  type DetailSource,
  type JoinableDetail,
  type JoinableTx,
  type DetailEvidence,
  statementDocNoFor,
  detailMatchesTx,
  joinDetails,
  detailEvidenceHash,
} from './detail-join';
