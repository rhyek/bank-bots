import { MAX_POSTING_LAG_DAYS, detailMatchesTx, joinDetails } from '@bank-bots/db';
import { and, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import type { ReplicaDb } from '~/replica-db/replica-db.service';
import { bankTx, bankTxDetail } from '~/replica-db/replica-schema';

// A statement row's detail: what the bank's own history page says about it (`bank_tx_detail`).
//
// The join is `joinDetails` from @bank-bots/db, the one scrape-txs uses too, evaluated here against
// the replica whenever it is needed and never stored: it is one-to-one in both directions, and a
// row scraped later can make a match ambiguous. Each lookup below loads every row, of every source,
// that could take part in the match it asks about, so the one-to-one check sees all the candidates.

/** What matching reads of a detail. */
export interface TxDetail {
  id: string;
  bankAccountId: string;
  source: string;
  reference: string;
  /** 'out' | 'in'. */
  direction: string;
  /** The date the bank lists (the send date); the statement posts on it or up to 10 days later. */
  date: string;
  amountCents: number;
  transferType: string | null;
  counterpartyName: string | null;
  counterpartyBank: string | null;
  /** Canonical id of the other side's account (`account-identity.ts`), or null when unsure. */
  counterpartyAccountId: string | null;
  memo: string | null;
  evidenceHash: string;
}

const DETAIL = {
  id: bankTxDetail.id,
  bankAccountId: bankTxDetail.bankAccountId,
  source: bankTxDetail.source,
  reference: bankTxDetail.reference,
  direction: bankTxDetail.direction,
  date: bankTxDetail.date,
  amountCents: bankTxDetail.amountCents,
  transferType: bankTxDetail.transferType,
  counterpartyName: bankTxDetail.counterpartyName,
  counterpartyBank: bankTxDetail.counterpartyBank,
  counterpartyAccountId: bankTxDetail.counterpartyAccountId,
  memo: bankTxDetail.memo,
  evidenceHash: bankTxDetail.evidenceHash,
};

const JOIN_TX = {
  id: bankTx.id,
  bankAccountId: bankTx.bankAccountId,
  docNo: bankTx.docNo,
  date: bankTx.date,
  amountCents: bankTx.amountCents,
  reconcile: bankTx.reconcile,
};

type JoinTx = {
  id: string;
  bankAccountId: string;
  docNo: string;
  date: string;
  amountCents: number;
  reconcile: boolean;
};

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** Does the detail say who is on the other side? Only then does the counterparty regime apply. */
export function namesCounterparty(detail: TxDetail): boolean {
  return Boolean(detail.counterpartyAccountId || detail.counterpartyName?.trim());
}

function detailsOn(
  replica: ReplicaDb,
  accountId: string,
  amountCents: number,
  from: string,
  to: string,
): TxDetail[] {
  return replica.db
    .select(DETAIL)
    .from(bankTxDetail)
    .where(
      and(
        eq(bankTxDetail.bankAccountId, accountId),
        eq(bankTxDetail.amountCents, amountCents),
        gte(bankTxDetail.date, from),
        lte(bankTxDetail.date, to),
      ),
    )
    .all();
}

function txsOn(
  replica: ReplicaDb,
  accountId: string,
  amountCents: number,
  from: string,
  to: string,
): JoinTx[] {
  return replica.db
    .select(JOIN_TX)
    .from(bankTx)
    .where(
      and(
        eq(bankTx.bankAccountId, accountId),
        eq(bankTx.amountCents, amountCents),
        gte(bankTx.date, from),
        lte(bankTx.date, to),
      ),
    )
    .all();
}

/**
 * The detail joined to this statement row, or null when there is none or the match is ambiguous.
 *
 * A detail matches only rows on its own account with its exact amount, posted 0-10 days after it.
 * So every detail that could match this row is dated within the 10 days before it, and every row
 * any of those details could match is within 10 days either side of it.
 */
export function joinedDetailOf(replica: ReplicaDb, txId: string): TxDetail | null {
  const tx = replica.db.select(JOIN_TX).from(bankTx).where(eq(bankTx.id, txId)).get();
  if (!tx || tx.reconcile) {
    return null;
  }
  const details = detailsOn(
    replica,
    tx.bankAccountId,
    tx.amountCents,
    addDays(tx.date, -MAX_POSTING_LAG_DAYS),
    tx.date,
  );
  if (details.length === 0) {
    return null;
  }
  const txs = txsOn(
    replica,
    tx.bankAccountId,
    tx.amountCents,
    addDays(tx.date, -MAX_POSTING_LAG_DAYS),
    addDays(tx.date, MAX_POSTING_LAG_DAYS),
  );
  return joinDetails(details, txs).get(txId)?.detail ?? null;
}

/**
 * Every statement row this detail could match, one-to-one or not. When a detail is persisted, all
 * of them are worth another look: the new detail may be the one-to-one match of one of them, or
 * have made an earlier match of another ambiguous.
 */
export function candidateTxIdsOf(replica: ReplicaDb, detailId: string): string[] {
  const detail = replica.db
    .select(DETAIL)
    .from(bankTxDetail)
    .where(eq(bankTxDetail.id, detailId))
    .get();
  if (!detail) {
    return [];
  }
  return txsOn(
    replica,
    detail.bankAccountId,
    detail.amountCents,
    detail.date,
    addDays(detail.date, MAX_POSTING_LAG_DAYS),
  )
    .filter((tx) => detailMatchesTx(detail, tx))
    .map((tx) => tx.id);
}

/**
 * Every one-to-one join among statement rows dated on or after `fromDate`, keyed by the row's id.
 * For a sweep. Grouped by account and amount, which every match shares, so the pairwise check in
 * `joinDetails` runs over a handful of rows at a time instead of the whole year.
 */
export function joinedDetailsSince(replica: ReplicaDb, fromDate: string): Map<string, TxDetail> {
  const details = replica.db
    .select(DETAIL)
    .from(bankTxDetail)
    .where(gte(bankTxDetail.date, addDays(fromDate, -MAX_POSTING_LAG_DAYS)))
    .all();
  const byTx = new Map<string, TxDetail>();
  if (details.length === 0) {
    return byTx;
  }
  const accounts = [...new Set(details.map((d) => d.bankAccountId))];
  const txs = replica.db
    .select(JOIN_TX)
    .from(bankTx)
    .where(
      and(
        inArray(bankTx.bankAccountId, accounts),
        sql`${bankTx.date} >= ${addDays(fromDate, -MAX_POSTING_LAG_DAYS)}`,
      ),
    )
    .all();

  const key = (r: { bankAccountId: string; amountCents: number }) =>
    `${r.bankAccountId}|${r.amountCents}`;
  const txGroups = new Map<string, JoinTx[]>();
  for (const tx of txs) {
    (txGroups.get(key(tx)) ?? txGroups.set(key(tx), []).get(key(tx))!).push(tx);
  }
  const detailGroups = new Map<string, TxDetail[]>();
  for (const d of details) {
    (detailGroups.get(key(d)) ?? detailGroups.set(key(d), []).get(key(d))!).push(d);
  }
  for (const [k, group] of detailGroups) {
    for (const [txId, { detail }] of joinDetails(group, txGroups.get(k) ?? [])) {
      byTx.set(txId, detail);
    }
  }
  return byTx;
}

/**
 * The details that name this counterparty account, in this direction, other than `exceptDetailId`.
 * The counterparty tier joins each to its statement row to find an earlier mapping.
 */
export function detailsOfCounterparty(
  replica: ReplicaDb,
  counterpartyAccountId: string,
  direction: string,
  exceptDetailId: string,
): TxDetail[] {
  return replica.db
    .select(DETAIL)
    .from(bankTxDetail)
    .where(
      and(
        eq(bankTxDetail.counterpartyAccountId, counterpartyAccountId),
        eq(bankTxDetail.direction, direction),
        sql`${bankTxDetail.id} != ${exceptDetailId}`,
      ),
    )
    .all();
}

/** The statement row this detail is joined to one-to-one, if any. */
export function joinedTxIdOf(replica: ReplicaDb, detail: TxDetail): string | null {
  const txs = txsOn(
    replica,
    detail.bankAccountId,
    detail.amountCents,
    addDays(detail.date, -MAX_POSTING_LAG_DAYS),
    addDays(detail.date, 2 * MAX_POSTING_LAG_DAYS),
  );
  const details = detailsOn(
    replica,
    detail.bankAccountId,
    detail.amountCents,
    addDays(detail.date, -MAX_POSTING_LAG_DAYS),
    addDays(detail.date, MAX_POSTING_LAG_DAYS),
  );
  for (const [txId, pair] of joinDetails(details, txs)) {
    if (pair.detail.id === detail.id) {
      return txId;
    }
  }
  return null;
}
