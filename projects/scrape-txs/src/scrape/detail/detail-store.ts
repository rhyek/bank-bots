import { and, bankTxDetail, bankTxDetailRead, db, eq, inArray, isNull, sql } from '@bank-bots/db';
import { entryKey } from '../banks/bac/history';
import type { HistoryEntry, HistoryOutcome, HistoryState } from './history-types';

/** Coverage, entries waiting for a detail page, and entries already detailed, for some accounts. */
export async function loadHistoryState(bankAccountIds: string[]): Promise<HistoryState> {
  const state: HistoryState = {
    lastCompleteDate: new Map(),
    oldestPending: new Map(),
    detailed: new Set(),
  };
  if (bankAccountIds.length === 0) {
    return state;
  }
  const reads = await db
    .select()
    .from(bankTxDetailRead)
    .where(inArray(bankTxDetailRead.bankAccountId, bankAccountIds));
  for (const r of reads) {
    state.lastCompleteDate.set(`${r.bankAccountId}|${r.source}`, r.lastCompleteDate);
  }
  const pending = await db
    .select({
      bankAccountId: bankTxDetail.bankAccountId,
      source: bankTxDetail.source,
      oldest: sql<string>`min(${bankTxDetail.date})::text`,
    })
    .from(bankTxDetail)
    .where(
      and(
        inArray(bankTxDetail.bankAccountId, bankAccountIds),
        isNull(bankTxDetail.detailFetchedAt),
      ),
    )
    .groupBy(bankTxDetail.bankAccountId, bankTxDetail.source);
  for (const p of pending) {
    state.oldestPending.set(`${p.bankAccountId}|${p.source}`, p.oldest);
  }
  const detailed = await db
    .select({
      bankAccountId: bankTxDetail.bankAccountId,
      source: bankTxDetail.source,
      reference: bankTxDetail.reference,
      date: bankTxDetail.date,
      amountCents: bankTxDetail.amountCents,
    })
    .from(bankTxDetail)
    .where(
      and(
        inArray(bankTxDetail.bankAccountId, bankAccountIds),
        sql`${bankTxDetail.detailFetchedAt} is not null`,
      ),
    );
  for (const d of detailed) {
    state.detailed.add(entryKey(d));
  }
  return state;
}

export interface PersistedHistory {
  upserted: number;
  conflicts: string[];
}

function same(a: string | null, b: string | null) {
  return a === null || b === null || a === b;
}

/**
 * Writes a run's history in ONE transaction of its own, separate from the statements': entries
 * (a list-only read never blanks what a detail read filled), then the coverage of complete reads.
 * A re-read that contradicts a stored entry is not merged: it is reported as a conflict.
 */
export async function persistHistory(outcome: HistoryOutcome): Promise<PersistedHistory> {
  const result: PersistedHistory = { upserted: 0, conflicts: [] };
  await db.transaction(async (tx) => {
    const accountIds = [...new Set(outcome.entries.map((e) => e.bankAccountId))];
    const stored =
      accountIds.length === 0
        ? []
        : await tx
            .select()
            .from(bankTxDetail)
            .where(inArray(bankTxDetail.bankAccountId, accountIds));
    const byKey = new Map(stored.map((s) => [entryKey(s), s]));

    for (const entry of outcome.entries) {
      const existing = byKey.get(entryKey(entry));
      if (!existing) {
        await tx.insert(bankTxDetail).values(toRow(entry));
        result.upserted++;
        continue;
      }
      const contradicts =
        !same(existing.counterpartyName, entry.counterpartyName) ||
        (entry.detailFetched &&
          existing.detailFetchedAt !== null &&
          (!same(existing.counterpartyAccountId, entry.counterpartyAccountId) ||
            !same(existing.memo, entry.memo)));
      if (contradicts) {
        result.conflicts.push(
          `${entry.source} ${entry.reference} ${entry.date}: the bank now shows other details than stored`,
        );
        continue;
      }
      if (entry.detailFetched) {
        await tx
          .update(bankTxDetail)
          .set({ ...toRow(entry), id: undefined })
          .where(eq(bankTxDetail.id, existing.id));
      } else if (existing.status !== entry.status) {
        await tx
          .update(bankTxDetail)
          .set({ status: entry.status })
          .where(eq(bankTxDetail.id, existing.id));
      } else {
        continue;
      }
      result.upserted++;
    }

    for (const read of outcome.reads.filter((r) => r.complete)) {
      await tx
        .insert(bankTxDetailRead)
        .values({
          bankAccountId: read.bankAccountId,
          source: read.source,
          lastCompleteDate: read.end,
        })
        .onConflictDoUpdate({
          target: [bankTxDetailRead.bankAccountId, bankTxDetailRead.source],
          // Never moves backwards.
          set: {
            lastCompleteDate: sql`greatest(${bankTxDetailRead.lastCompleteDate}, excluded.last_complete_date)`,
          },
        });
    }
  });
  return result;
}

function toRow(entry: HistoryEntry): typeof bankTxDetail.$inferInsert {
  return {
    bankAccountId: entry.bankAccountId,
    source: entry.source,
    reference: entry.reference,
    direction: entry.direction,
    date: entry.date,
    occurredAt: entry.occurredAt,
    amountCents: entry.amountCents,
    status: entry.status,
    transferType: entry.transferType,
    counterpartyName: entry.counterpartyName,
    counterpartyBank: entry.counterpartyBank,
    counterpartyAccount: entry.counterpartyAccount,
    counterpartyAccountId: entry.counterpartyAccountId,
    memo: entry.memo,
    data: entry.data,
    evidenceHash: entry.evidenceHash,
    detailFetchedAt: entry.detailFetched ? new Date().toISOString() : null,
  };
}
