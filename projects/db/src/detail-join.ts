import { createHash } from 'node:crypto';

// How a `bank_tx_detail` entry joins to its `bank_tx` statement row. Shared by scrape-txs (for its
// own checks) and tx-payees (which evaluates it against its SQLite replica), so both agree.
//
// A match needs, all at once: the same account; not a reconciliation row; the same signed amount
// (which also fixes the direction); the source's reference rule; and the statement posting on or
// after the entry's date, at most `MAX_POSTING_LAG_DAYS` later. It must be ONE-TO-ONE in both
// directions across every source, which only the caller can check (it sees the candidates). The
// join is evaluated when used and never stored: a row scraped later can make it ambiguous.

export const MAX_POSTING_LAG_DAYS = 10;

export const DETAIL_SOURCES = ['bac-transfers', 'bac-international-transfers'] as const;
export type DetailSource = (typeof DETAIL_SOURCES)[number];

export interface JoinableDetail {
  bankAccountId: string;
  source: string;
  reference: string;
  date: string;
  amountCents: number;
}

export interface JoinableTx {
  bankAccountId: string;
  docNo: string;
  date: string;
  amountCents: number;
  reconcile: boolean;
}

/**
 * The statement `doc_no` a detail's reference corresponds to, per source.
 * `bac-transfers`: equal (seen on ACH, TEF, BACHON and inbound TEF rows).
 * `bac-international-transfers`: see the design doc; set from the observed pages.
 */
export function statementDocNoFor(source: string, reference: string): string | null {
  const ref = reference.trim();
  switch (source) {
    case 'bac-transfers':
      return ref;
    case 'bac-international-transfers':
      // Not read yet, and no real entry has been seen: no join until one has.
      return null;
    default:
      return null;
  }
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** Whether this pair satisfies the join's per-pair conditions (uniqueness is the caller's check). */
export function detailMatchesTx(detail: JoinableDetail, tx: JoinableTx): boolean {
  if (tx.reconcile || tx.bankAccountId !== detail.bankAccountId) {
    return false;
  }
  if (tx.amountCents !== detail.amountCents) {
    return false;
  }
  const docNo = statementDocNoFor(detail.source, detail.reference);
  if (docNo === null || tx.docNo.trim().replace(/^0+/, '') !== docNo.replace(/^0+/, '')) {
    return false;
  }
  const lag = daysBetween(detail.date, tx.date);
  return lag >= 0 && lag <= MAX_POSTING_LAG_DAYS;
}

/**
 * Pairs details with statement rows one-to-one. A pair is kept only when the detail has exactly one
 * candidate row AND that row has exactly one candidate detail; everything else is left unmatched.
 */
export function joinDetails<
  D extends JoinableDetail & { id: string },
  T extends JoinableTx & { id: string },
>(details: readonly D[], txs: readonly T[]): Map<string, { detail: D; tx: T }> {
  const txsOfDetail = new Map<string, T[]>();
  const detailsOfTx = new Map<string, D[]>();
  for (const d of details) {
    for (const t of txs) {
      if (detailMatchesTx(d, t)) {
        (txsOfDetail.get(d.id) ?? txsOfDetail.set(d.id, []).get(d.id)!).push(t);
        (detailsOfTx.get(t.id) ?? detailsOfTx.set(t.id, []).get(t.id)!).push(d);
      }
    }
  }
  const byTxId = new Map<string, { detail: D; tx: T }>();
  for (const d of details) {
    const candidates = txsOfDetail.get(d.id) ?? [];
    if (candidates.length !== 1) {
      continue;
    }
    const t = candidates[0]!;
    if ((detailsOfTx.get(t.id) ?? []).length === 1) {
      byTxId.set(t.id, { detail: d, tx: t });
    }
  }
  return byTxId;
}

export interface DetailEvidence {
  direction: string;
  amountCents: number;
  counterpartyName: string | null;
  counterpartyBank: string | null;
  counterpartyAccountId: string | null;
  memo: string | null;
}

/** Fingerprint of what matching uses; changes only when that evidence does. */
export function detailEvidenceHash(e: DetailEvidence): string {
  const canonical = JSON.stringify([
    e.direction,
    e.amountCents,
    e.counterpartyName?.trim() ?? null,
    e.counterpartyBank?.trim() ?? null,
    e.counterpartyAccountId,
    e.memo?.trim() ?? null,
  ]);
  return createHash('sha256').update(canonical).digest('hex').slice(0, 32);
}
