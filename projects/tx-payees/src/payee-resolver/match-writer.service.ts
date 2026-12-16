import {
  bankTx as pgBankTx,
  matcherResult as pgMatcherResult,
  and as pgAnd,
  db as pgDb,
  eq as pgEq,
  isNull as pgIsNull,
  sql as pgSql,
  type SQL,
} from '@bank-bots/db';
import { Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { ReplicaSettled } from '~/events/replica-settled.service';
import type { TxLocation } from '~/owner-location/tx-location';
import type { MatchOutcome } from '~/payee-resolver/match-outcome';
import type { TransferLeg } from '~/payee-resolver/transfer-matcher.service';
import { ReplicaDb } from '~/replica-db/replica-db.service';
import { bankTx, matcherResult } from '~/replica-db/replica-schema';

/** One `matcher_result` row, as any tier writes it. */
export interface VerdictRow {
  type: string;
  payeeId?: string | null;
  categoryId?: string | null;
  sourceTxId?: string | null;
  matchingRuleId?: string | null;
  data: Record<string, unknown>;
}

/**
 * Every write payee-resolver makes, in one place.
 *
 * Extracted from PayeeResolver so the resolver can be tested without Postgres — and so the replica
 * barrier is applied in exactly one place rather than at each call site.
 */
@Injectable()
export class MatchWriter {
  constructor(
    private readonly settle: ReplicaSettled,
    private readonly replica: ReplicaDb,
  ) {}

  /** The payee and category the replica holds for a transaction now. */
  private local(txId: string) {
    return this.replica.db
      .select({ payeeId: bankTx.payeeId, categoryId: bankTx.categoryId })
      .from(bankTx)
      .where(eq(bankTx.id, txId))
      .get();
  }

  /** Is this `matcher_result` row in the replica yet? */
  private hasVerdict(id: string): boolean {
    return (
      this.replica.db
        .select({ id: matcherResult.id })
        .from(matcherResult)
        .where(eq(matcherResult.id, id))
        .get() !== undefined
    );
  }

  /**
   * A compare-and-set on one `bank_tx` row and the verdict that explains it, in ONE Postgres
   * transaction: a payee written without its verdict would read as set by hand forever after (see
   * verdicts.ts), and never be retried or replaced. The update applies only while `guard` still
   * holds in Postgres, so a change made by hand in the web app, which the replica may not have seen
   * yet, wins; then nothing is written and this resolves to false. Otherwise it waits until the
   * replica shows both the new values and the verdict, since the same transaction can be re-run as
   * soon as this job ends.
   */
  private async setWithVerdict(
    txId: string,
    set: { payeeId?: string; categoryId?: string | null },
    guard: SQL,
    verdict: VerdictRow,
    landed: (row: { payeeId: string | null; categoryId: string | null } | undefined) => boolean,
  ): Promise<boolean> {
    const verdictId = uuidv7();
    return this.settle.until(
      'bank_tx',
      txId,
      () =>
        pgDb.transaction(async (tx) => {
          const rows = await tx
            .update(pgBankTx)
            .set(set)
            .where(pgAnd(pgEq(pgBankTx.id, txId), guard))
            .returning({ id: pgBankTx.id });
          if (rows.length === 0) {
            return false;
          }
          await tx.insert(pgMatcherResult).values(this.verdictValues(verdictId, txId, verdict));
          return true;
        }),
      () => landed(this.local(txId)) && this.hasVerdict(verdictId),
    );
  }

  /**
   * Give a transaction with no payee a payee, and no category (the payee-only tiers), with its
   * verdict. Only while Postgres still has no payee. Resolves to whether it wrote.
   */
  async applyPayee(txId: string, payeeId: string, verdict: VerdictRow): Promise<boolean> {
    return this.setWithVerdict(
      txId,
      { payeeId },
      pgIsNull(pgBankTx.payeeId),
      verdict,
      (row) => row?.payeeId === payeeId,
    );
  }

  /**
   * Owner decision 2: replace an automated payee that new counterparty evidence contradicts, and
   * clear the category for a category-only pass, with its `counterparty` verdict. Only while both
   * values are still what was read. Resolves to whether it wrote.
   */
  async replacePayee(
    txId: string,
    from: { payeeId: string; categoryId: string | null },
    payeeId: string,
    verdict: VerdictRow,
  ): Promise<boolean> {
    return this.setWithVerdict(
      txId,
      { payeeId, categoryId: null },
      pgAnd(
        pgEq(pgBankTx.payeeId, from.payeeId),
        pgSql`${pgBankTx.categoryId} IS NOT DISTINCT FROM ${from.categoryId}`,
      )!,
      verdict,
      (row) => row?.payeeId === payeeId && row.categoryId === null,
    );
  }

  /**
   * The category-only pass's writer, with its `ai-category` verdict. Sets `category_id` and nothing
   * else, and only while the row still has exactly this payee and no category: it can never change
   * a payee, nor overwrite a category set meanwhile. Resolves to whether it wrote.
   */
  async applyCategory(
    txId: string,
    payeeId: string,
    categoryId: string,
    verdict: VerdictRow,
  ): Promise<boolean> {
    return this.setWithVerdict(
      txId,
      { categoryId },
      pgAnd(pgEq(pgBankTx.payeeId, payeeId), pgIsNull(pgBankTx.categoryId))!,
      verdict,
      (row) => row?.categoryId === categoryId,
    );
  }

  /**
   * Write a resolved match to Postgres, the source of truth, together with its verdict, and wait for
   * both to reach the replica.
   *
   * The barrier matters here: the queue runs at concurrency 1 precisely so the next transaction can
   * copy from this one, and the next job's exact-tier SELECT reads SQLite microseconds from now.
   * Postgres's trigger notifies the replica, and because payee_id is set by the time the row comes
   * back, the row is not re-enqueued — this cannot loop. One transaction with the verdict, because
   * a payee written without one would read as set by hand (verdicts.ts).
   */
  async applyMatch(
    txId: string,
    outcome: Extract<MatchOutcome, { payeeId: string }>,
    evidenceHash: string | null = null,
  ): Promise<void> {
    await this.setWithVerdict(
      txId,
      { payeeId: outcome.payeeId, categoryId: outcome.categoryId },
      pgSql`true`,
      this.outcomeVerdict(outcome, evidenceHash),
      (row) => row?.payeeId === outcome.payeeId && row.categoryId === outcome.categoryId,
    );
  }

  /**
   * Mark each leg as a transfer to the other account, clear whatever payee and category it had,
   * and append a `transfer` row to the audit log, all in one Postgres transaction: a transfer with
   * one side marked and the other still counted as spending is worse than neither.
   *
   * Barriered on every leg. The other side of a transfer is usually next in the queue, and it has
   * to read itself back as a transfer rather than be matched to a payee.
   */
  async applyTransfer(legs: TransferLeg[], rule: string): Promise<void> {
    const write = () =>
      pgDb.transaction(async (tx) => {
        for (const leg of legs) {
          await tx
            .update(pgBankTx)
            .set({ transferBankAccountId: leg.otherAccountId, payeeId: null, categoryId: null })
            .where(pgEq(pgBankTx.id, leg.txId));
          await tx.insert(pgMatcherResult).values({
            id: uuidv7(),
            bankTxId: leg.txId,
            type: 'transfer',
            data: { rule, partnerTxId: leg.partnerTxId },
          });
        }
      });
    // One barrier per leg, each wrapped around the last, with the write innermost.
    const barriered = legs.reduce<() => Promise<void>>(
      (inner, leg) => () => this.settle.around('bank_tx', leg.txId, inner),
      write,
    );
    await barriered();
  }

  /**
   * Append an attempt that wrote nothing to the transaction (a `none`) to the audit log, with the
   * evidence it saw (`data.evidenceHash`). A resolved one goes through applyMatch.
   *
   * Barriered on the insert. The sweep and a transaction re-run after a detail arrived both read
   * the latest verdict to decide whether a transaction is re-opened, so it must be in the replica
   * before the next job starts.
   */
  async recordResult(
    txId: string,
    // 'skipped' is excluded at the type level: a tier that never ran must leave no verdict behind,
    // and a recorded 'none' would be terminal.
    outcome: Exclude<MatchOutcome, { type: 'skipped' }>,
    evidenceHash: string | null = null,
  ): Promise<void> {
    await this.recordVerdict(txId, this.outcomeVerdict(outcome, evidenceHash));
  }

  private outcomeVerdict(
    outcome: Exclude<MatchOutcome, { type: 'skipped' }>,
    evidenceHash: string | null,
  ): VerdictRow {
    return {
      type: outcome.type,
      payeeId: outcome.type === 'none' ? null : outcome.payeeId,
      categoryId: outcome.type === 'none' ? null : outcome.categoryId,
      sourceTxId: outcome.type === 'exact' || outcome.type === 'rule' ? outcome.sourceTxId : null,
      matchingRuleId: outcome.type === 'rule' ? outcome.ruleId : null,
      data: {
        ...(outcome.type === 'ai' || outcome.type === 'none' ? outcome.data : undefined),
        evidenceHash,
      },
    };
  }

  /** Append any verdict row. Barriered, for the reason given on recordResult. */
  async recordVerdict(txId: string, row: VerdictRow): Promise<void> {
    const id = uuidv7();
    await this.settle.around('matcher_result', id, async () => {
      await pgDb.insert(pgMatcherResult).values(this.verdictValues(id, txId, row));
    });
  }

  private verdictValues(id: string, txId: string, row: VerdictRow) {
    return {
      id,
      bankTxId: txId,
      type: row.type,
      payeeId: row.payeeId ?? null,
      categoryId: row.categoryId ?? null,
      sourceTxId: row.sourceTxId ?? null,
      matchingRuleId: row.matchingRuleId ?? null,
      data: row.data,
    };
  }

  /**
   * Write where the owner was when a transaction was bought, and append the lookup to the audit
   * log as a `location` row.
   *
   * The two columns are only rewritten when they changed; the audit row is written either way,
   * because a lookup that reaches the same place for good (`final`) is news the sweep needs.
   *
   * Both writes are barriered, unlike recordResult. Later work in the same sweep reads them back
   * from the replica: the "did this lookup change anything" check compares against the last
   * `location` row, and a re-lookup can follow within the same job once the payee's own place is
   * known.
   */
  async applyLocation(txId: string, location: TxLocation, columnsChanged: boolean): Promise<void> {
    if (columnsChanged) {
      await this.settle.around('bank_tx', txId, async () => {
        await pgDb
          .update(pgBankTx)
          .set({ country: location.country, location: location.location })
          .where(pgEq(pgBankTx.id, txId));
      });
    }
    const id = uuidv7();
    await this.settle.around('matcher_result', id, async () => {
      await pgDb
        .insert(pgMatcherResult)
        .values({ id, bankTxId: txId, type: 'location', data: location });
    });
  }
}
