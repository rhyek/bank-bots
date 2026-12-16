import { and, asc, eq, exists, inArray, isNull, notExists, or, sql } from 'drizzle-orm';
import type { TxLocation } from '~/owner-location/tx-location';
import { joinedDetailsSince, namesCounterparty } from '~/payee-resolver/tx-detail';
import { automatedVerdicts, mappingState } from '~/payee-resolver/verdicts';
import type { ReplicaDb } from '~/replica-db/replica-db.service';
import { bankTx, matcherResult, payee } from '~/replica-db/replica-schema';

/** The most recent location lookup recorded for a transaction, if any. */
export function lastLocation(replica: ReplicaDb, txId: string): TxLocation | null {
  const row = replica.db
    .select({ data: matcherResult.data })
    .from(matcherResult)
    .where(and(eq(matcherResult.bankTxId, txId), eq(matcherResult.type, 'location')))
    // uuidv7 ids sort by creation time, so this is the latest lookup.
    .orderBy(sql`${matcherResult.id} DESC`)
    .limit(1)
    .get();
  return (row?.data as TxLocation | undefined) ?? null;
}

/**
 * The transactions a sweep has work for, oldest-created first.
 *
 * A transaction dated on or after `fromDate` is picked up for any of three reasons:
 *
 *   1. it has no payee, and the AI tier has not already given up on it;
 *   2. it has no FINAL location lookup — never looked up, or looked up from days that could still
 *      change;
 *   3. its payee has not had its own place looked up (`location_kind IS NULL`).
 *
 * Reasons 2 and 3 apply only when `withLocation` is set. Transfers and reconciliation rows are
 * never matched and never located.
 *
 * A 'none' verdict is terminal for reason 1 only: the AI tier already looked and found no payee.
 * Roughly one in eight unmapped rows is an inter-account transfer that can never have one, and
 * without the exclusion they would cost an agent call on every sweep. Re-ask by hand with:
 * DELETE FROM matcher_result WHERE bank_tx_id = '<uuid>' AND type = 'none';
 */
export function selectBacklog(
  replica: ReplicaDb,
  fromDate: string,
  withLocation: boolean,
): { id: string; date: string; description: string; payeeId: string | null }[] {
  const { db } = replica;
  const verdict = (type: string, extra = sql`1`) =>
    db
      .select({ one: sql`1` })
      .from(matcherResult)
      .where(and(eq(matcherResult.bankTxId, bankTx.id), eq(matcherResult.type, type), extra));

  const unmapped = and(isNull(bankTx.payeeId), notExists(verdict('none')));
  // `data` is the JSON text of the lookup; json_extract reads its boolean as 1.
  const notLocated = notExists(
    verdict('location', sql`json_extract(${matcherResult.data}, '$.final') = 1`),
  );
  const payeeNotPlaced = exists(
    db
      .select({ one: sql`1` })
      .from(payee)
      .where(and(eq(payee.id, bankTx.payeeId), isNull(payee.locationKind))),
  );

  return (
    db
      .select({
        id: bankTx.id,
        date: bankTx.date,
        description: bankTx.description,
        payeeId: bankTx.payeeId,
      })
      .from(bankTx)
      .where(
        and(
          isNull(bankTx.transferBankAccountId),
          eq(bankTx.reconcile, false),
          sql`${bankTx.date} >= ${fromDate}`,
          withLocation ? or(unmapped, notLocated, payeeNotPlaced) : unmapped,
        ),
      )
      // created_at ties are common (one per scrape run), so id breaks them for a stable order.
      .orderBy(asc(bankTx.createdAt), asc(bankTx.id))
      .all()
  );
}

/**
 * The transactions a sweep has evidence work for: delivery order between Postgres and the replica
 * is not guaranteed, and a reconnect's catch-up announces nothing, so this is what makes the
 * outcome independent of which arrived first. A transaction dated on or after `fromDate`, not a
 * transfer or a reconciliation row, is picked up when:
 *
 *   1. it is RE-OPENED: the bank detail joined to it now (its `evidence_hash`, or none) differs
 *      from what its latest automated verdict recorded — a `none` given before the detail arrived,
 *      a list-only detail since enriched by its detail page, a detail gone or made ambiguous;
 *   2. its detail names a counterparty and its category-only pass is still owed: an automated
 *      payee-only verdict gave it a payee, it has no category, and no `ai-category` or
 *      `category-none` has seen this evidence (an interrupted pass, an agent error).
 *
 * Transactions with no automated verdict at all are the backlog's (no payee) or the owner's (a
 * mapping set by hand), never this function's.
 */
export function selectEvidenceWork(
  replica: ReplicaDb,
  fromDate: string,
): { id: string; date: string; description: string; payeeId: string | null }[] {
  const joined = joinedDetailsSince(replica, fromDate);
  // Rows whose last verdict saw a detail that may be gone now are candidates too.
  const sawDetail = replica.db
    .selectDistinct({ id: matcherResult.bankTxId })
    .from(matcherResult)
    .where(sql`json_extract(${matcherResult.data}, '$.evidenceHash') IS NOT NULL`)
    .all()
    .map((r) => r.id);
  const candidates = [...new Set([...joined.keys(), ...sawDetail])];
  if (candidates.length === 0) {
    return [];
  }

  const rows = [];
  for (const ids of chunks(candidates, 500)) {
    rows.push(
      ...replica.db
        .select({
          id: bankTx.id,
          date: bankTx.date,
          description: bankTx.description,
          payeeId: bankTx.payeeId,
          categoryId: bankTx.categoryId,
          createdAt: bankTx.createdAt,
        })
        .from(bankTx)
        .where(
          and(
            inArray(bankTx.id, ids),
            isNull(bankTx.transferBankAccountId),
            eq(bankTx.reconcile, false),
            sql`${bankTx.date} >= ${fromDate}`,
          ),
        )
        .all(),
    );
  }

  return rows
    .filter((tx) => {
      const detail = joined.get(tx.id) ?? null;
      const state = mappingState(
        tx,
        automatedVerdicts(replica, tx.id),
        detail?.evidenceHash ?? null,
      );
      return (
        state.reopened || (detail !== null && namesCounterparty(detail) && state.categoryPending)
      );
    })
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    .map(({ id, date, description, payeeId }) => ({ id, date, description, payeeId }));
}

function chunks<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size));
  }
  return out;
}
