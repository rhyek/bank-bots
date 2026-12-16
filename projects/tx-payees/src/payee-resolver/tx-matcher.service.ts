import { Injectable } from '@nestjs/common';
import { StructuredLoggerService } from '@rhyek/nestjs-utils';
import { and, eq, isNotNull, ne, sql, type SQL } from 'drizzle-orm';
import { isAnonymousDeposit } from '~/payee-resolver/anonymous-deposit';
import { TxAiResolver, type MatchOutcome, type MatchableTx } from '~/payee-resolver/match-outcome';
import { detailsOfCounterparty, joinedTxIdOf, type TxDetail } from '~/payee-resolver/tx-detail';
import { ReplicaDb } from '~/replica-db/replica-db.service';
import { bankTx, matchingRule } from '~/replica-db/replica-schema';

export type { MatchableTx, MatchOutcome } from '~/payee-resolver/match-outcome';

// Resolves a payee + category for an unmapped transaction, in three tiers:
// (A transaction whose joined bank detail names a counterparty is matched differently, through
// payeeFromCounterparty and payeeFromHistory, which find a payee only; see PayeeResolver.)
//   1. exact description match against already-mapped history
//   2. merchant regex rules, in priority order
//   3. the AI tier, as a last resort
//
// Tiers 1 and 2 only select WHICH history row to copy from — the answer always comes from history,
// never from the rule itself. (A rule carrying a fixed payee is the `forcePayee` behavior that was
// deliberately removed from the backfill script: it pins an answer and so propagates whatever
// mis-categorization happens to be most recent.) Both exclude the transaction being matched, so a
// row can never source from itself.
//
// Tier 3 is different in kind: it may introduce payees, categories and rules that do not exist yet.
// That is why its writes go through a replica barrier — see ReplicaSettled.
@Injectable()
export class TxMatcher {
  constructor(
    private readonly replica: ReplicaDb,
    private readonly ai: TxAiResolver,
    private readonly logger: StructuredLoggerService,
  ) {}

  async match(tx: MatchableTx): Promise<MatchOutcome> {
    return this.fromHistory(tx, true) ?? this.ai.resolve(tx);
  }

  /**
   * Tiers 1 and 2 for a transaction with counterparty evidence: the PAYEE of the row they find,
   * never its category. The same person is paid for different reasons, and BAC's transfer
   * descriptions (`TEF A : 960000105`) repeat across unrelated payments, so a copied category would
   * be a guess presented as history.
   */
  payeeFromHistory(tx: MatchableTx): PayeeFinding | null {
    const found = this.fromHistory(tx, false);
    if (!found) {
      return null;
    }
    return found.type === 'rule'
      ? { type: 'rule', payeeId: found.payeeId, sourceTxId: found.sourceTxId, ruleId: found.ruleId }
      : { type: 'exact', payeeId: found.payeeId, sourceTxId: found.sourceTxId };
  }

  /**
   * The category of this payee's most recent categorized transaction (by an automated tier or by
   * hand), other than `txId` itself. Owner's call (2026-12-15): once a transfer's payee is known,
   * its category is the one that payee last had; the AI is asked only when the payee has none.
   */
  lastCategoryOfPayee(
    payeeId: string,
    txId: string,
  ): { categoryId: string; sourceTxId: string } | null {
    const found = this.mostRecentMapped(true, eq(bankTx.payeeId, payeeId), ne(bankTx.id, txId));
    return found ? { categoryId: found.categoryId, sourceTxId: found.sourceTxId } : null;
  }

  /**
   * The counterparty tier: the payee of the most recent mapped transaction (by an automated tier or
   * by hand) whose joined detail names the same counterparty account, in the same direction. Payee
   * only. Needs the canonical account id: a name alone is not an identity.
   */
  payeeFromCounterparty(tx: MatchableTx, detail: TxDetail): PayeeFinding | null {
    if (!detail.counterpartyAccountId) {
      return null;
    }
    let best: { id: string; date: string; payeeId: string } | null = null;
    for (const other of detailsOfCounterparty(
      this.replica,
      detail.counterpartyAccountId,
      detail.direction,
      detail.id,
    )) {
      const txId = joinedTxIdOf(this.replica, other);
      if (!txId || txId === tx.id) {
        continue;
      }
      const row = this.replica.db
        .select({
          id: bankTx.id,
          date: bankTx.date,
          payeeId: bankTx.payeeId,
          transfer: bankTx.transferBankAccountId,
        })
        .from(bankTx)
        .where(eq(bankTx.id, txId))
        .get();
      if (!row?.payeeId || row.transfer) {
        continue;
      }
      if (!best || row.date > best.date || (row.date === best.date && row.id > best.id)) {
        best = { id: row.id, date: row.date, payeeId: row.payeeId };
      }
    }
    return best
      ? { type: 'counterparty', payeeId: best.payeeId, sourceTxId: best.id, detailId: detail.id }
      : null;
  }

  /** Tiers 1 and 2. With `withCategory`, the source row must have a category too, and it is copied. */
  private fromHistory(
    tx: MatchableTx,
    withCategory: boolean,
  ): Extract<MatchOutcome, { type: 'exact' | 'rule' }> | null {
    // A line that names no one is never answered from history (see isAnonymousDeposit).
    if (isAnonymousDeposit(tx.description)) {
      return null;
    }
    const exact = this.mostRecentMapped(
      withCategory,
      ne(bankTx.id, tx.id),
      eq(bankTx.description, tx.description),
    );
    if (exact) {
      return { type: 'exact', ...exact };
    }

    for (const rule of this.rules()) {
      if (!this.patternMatches(rule.pattern, rule.label, tx.description)) {
        continue;
      }
      const src = this.mostRecentMapped(
        withCategory,
        ne(bankTx.id, tx.id),
        sql`${bankTx.description} REGEXP ${rule.pattern}`,
      );
      if (src) {
        return { type: 'rule', ...src, ruleId: rule.id, ruleLabel: rule.label };
      }
    }
    return null;
  }

  /** Enabled rules, lowest priority number first — first match wins. */
  private rules() {
    return this.replica.db
      .select({ id: matchingRule.id, label: matchingRule.label, pattern: matchingRule.pattern })
      .from(matchingRule)
      .where(eq(matchingRule.enabled, true))
      .orderBy(matchingRule.priority)
      .all();
  }

  // Tested in JS before touching SQL so a malformed pattern is skipped with a warning rather than
  // throwing out of the SQLite regexp() callback and failing the whole match.
  private patternMatches(pattern: string, label: string, description: string): boolean {
    try {
      return new RegExp(pattern, 'i').test(description);
    } catch (err) {
      this.logger.warn(
        { error: err as Error, rule: label, pattern },
        'skipping rule: invalid pattern',
      );
      return false;
    }
  }

  // Most recent fully-mapped transaction satisfying the given predicates. `date DESC, id DESC`
  // matches the backfill script's ordering; uuidv7 ids sort lexicographically by creation time, so
  // the id tiebreaker still means "most recently created". The row's own id comes back as
  // sourceTxId so the audit log can record exactly which transaction the answer was copied from.
  private mostRecentMapped(
    withCategory: boolean,
    ...conditions: SQL[]
  ): { payeeId: string; categoryId: string; sourceTxId: string } | null {
    const row = this.replica.db
      .select({ id: bankTx.id, payeeId: bankTx.payeeId, categoryId: bankTx.categoryId })
      .from(bankTx)
      .where(
        and(
          isNotNull(bankTx.payeeId),
          withCategory ? isNotNull(bankTx.categoryId) : undefined,
          ...conditions,
        ),
      )
      .orderBy(sql`${bankTx.date} DESC`, sql`${bankTx.id} DESC`)
      .limit(1)
      .get();
    if (row?.payeeId == null || (withCategory && row.categoryId == null)) {
      return null;
    }
    // Payee-only callers never read the category.
    return { payeeId: row.payeeId, categoryId: row.categoryId ?? '', sourceTxId: row.id };
  }
}

/** A payee found without a category, by the counterparty tier or by tiers 1 and 2 in payee-only mode. */
export type PayeeFinding =
  | { type: 'counterparty'; payeeId: string; sourceTxId: string; detailId: string }
  | { type: 'exact'; payeeId: string; sourceTxId: string }
  | { type: 'rule'; payeeId: string; sourceTxId: string; ruleId: string };
