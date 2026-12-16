import { Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { StructuredLoggerService } from '@rhyek/nestjs-utils';
import { and, eq, sql } from 'drizzle-orm';
import PQueue from 'p-queue';
import { AppEvents } from '~/events/app-events';
import { windowDates } from '~/location/location-day';
import { OwnerLocationService } from '~/owner-location/owner-location.service';
import {
  WINDOW_DAYS,
  isSetByHand,
  sameTxLocation,
  type TxLocation,
} from '~/owner-location/tx-location';
import { PayeeLocationService } from '~/payee-location/payee-location.service';
import { isPrivateCounterparty } from '~/payee-resolver/ai/counterparty-evidence';
import { lastLocation, selectBacklog, selectEvidenceWork } from '~/payee-resolver/backlog';
import { TxAiResolver, isResolved, type MatchOutcome } from '~/payee-resolver/match-outcome';
import { MatchWriter, type VerdictRow } from '~/payee-resolver/match-writer.service';
import { TransferMatcher } from '~/payee-resolver/transfer-matcher.service';
import type { TransferTx } from '~/payee-resolver/transfer-rules';
import {
  candidateTxIdsOf,
  joinedDetailOf,
  namesCounterparty,
  type TxDetail,
} from '~/payee-resolver/tx-detail';
import { TxMatcher, type PayeeFinding } from '~/payee-resolver/tx-matcher.service';
import { automatedVerdicts, mappingState, type MappingState } from '~/payee-resolver/verdicts';
import { ReplicaDb } from '~/replica-db/replica-db.service';
import { bankTx, category, matchingRule, payee } from '~/replica-db/replica-schema';

// Only transactions on or after this date are matched or located. Deliberately the TRANSACTION
// date, not created_at: 3145 rows share a single created_at from the YNAB history ingest while
// spanning transaction dates back to 2022, so a created_at cutoff would sweep in four years of
// history.
const FROM_DATE = '2026-01-01';

// How often the sweep repeats while the service stays up. The boot sweep alone is not enough for a
// process that runs for weeks: a freshly scraped transaction is located from days that are still
// provisional, and only a later sweep can make that lookup final.
const RESWEEP_MS = 24 * 60 * 60 * 1000;

/** What process() needs of a transaction. */
interface TxRow {
  id: string;
  bankAccountId: string;
  date: string;
  docNo: string;
  description: string;
  amountCents: number;
  payeeId: string | null;
  categoryId: string | null;
  transferBankAccountId: string | null;
  reconcile: boolean;
  country: string | null;
  location: string | null;
}

// Gives every bank_tx row since FROM_DATE a payee + category, and a location: where the owner was
// when it was bought. Per transaction, in this order:
//
//   0. if it is one side of a transfer between two tracked accounts, mark both sides and stop:
//      a transfer has no payee and is not located              (transfer-rules.ts; no agent)
//   1. make sure the days of its ten-day window are resolved   (owner-location; may run an agent)
//   2. match a payee: exact, rule, then the AI tier            (skipped when it already has one)
//      — or, when a bank detail joined to it names the counterparty, the counterparty regime:
//      payee from the counterparty tier, else payee only from exact/rule, then the AI tier for the
//      category alone (or in full when no payee was found). See matchWithCounterparty.
//   3. look up its location among those days, and record it     (no agent)
//   4. if its payee's own place is unknown, look that up        (payee-location; runs an agent)
//      and, once it is known, redo step 3 for that payee's transactions
//
// Steps 1, 3 and 4 are the location steps. They are switched off together by
// TX_LOCATION_ENABLED=false, and none of them may fail step 2: each is guarded on its own.
//
// Work arrives entirely through AppEvents, so this module has no reference to replica-sync:
//   - 'replica-sync.startup-sync-finished' triggers the backlog sweep
//   - 'replica-sync.resync-finished'       sweeps again after a reconnect's catch-up
//   - 'replica-sync.row-persisted'          queues a freshly scraped transaction (inserts only), and
//                                           the statement rows a persisted bank_tx_detail may join
// Both funnel into enqueue(). Concurrency is 1, so jobs run strictly in order.
@Injectable()
export class PayeeResolver implements OnModuleInit, OnModuleDestroy {
  readonly queue = new PQueue({ concurrency: 1 });
  /** Queued and not started. Re-enqueueing one is a no-op: it reads its state when it runs. */
  private readonly pending = new Set<string>();
  /** The one transaction being processed, if any. */
  private running: string | null = null;
  /**
   * Re-enqueued while being processed: its evidence may have changed after it was read (a detail
   * persisted during an agent call), so it runs again once the current pass ends.
   */
  private readonly dirty = new Set<string>();
  private readonly unsubscribes: (() => void)[] = [];
  private started = false;
  private resweep: NodeJS.Timeout | undefined;
  private skipped = 0;
  private skipReason = '';
  private located = 0;
  /**
   * Payees whose place was asked about since the queue last drained. A lookup that fails leaves
   * `location_kind` NULL, and without this every other transaction of that payee — dozens, for a
   * supermarket — would run the same failing agent call again in the same sweep.
   */
  private readonly payeesAsked = new Set<string>();
  /**
   * Transactions marked as a transfer since the queue last drained. The mark is written to
   * Postgres, and the other side of the same transfer is usually the very next job: until the
   * write has come back through replication it still reads as unmarked, and would be written a
   * second time or handed to the payee tiers.
   */
  private readonly transferred = new Set<string>();

  constructor(
    private readonly replica: ReplicaDb,
    private readonly transfers: TransferMatcher,
    private readonly matcher: TxMatcher,
    private readonly writer: MatchWriter,
    private readonly ai: TxAiResolver,
    private readonly events: AppEvents,
    private readonly ownerLocation: OwnerLocationService,
    private readonly payeeLocation: PayeeLocationService,
    private readonly logger: StructuredLoggerService,
  ) {}

  // onModuleInit, not onApplicationBootstrap: Nest runs every onModuleInit hook before any
  // onApplicationBootstrap hook, and ReplicaSync kicks off its sync from the latter. Subscribing
  // here therefore guarantees the listener exists before the first event can be emitted, instead of
  // relying on ReplicaSync's initial `await` happening to yield first.
  onModuleInit() {
    // Order matters: report what this batch did and skipped, then hand the next batch a fresh
    // budget and a clean slate of failures to retry.
    this.queue.on('idle', () => {
      this.reportSkips();
      this.reportLocated();
      this.ai.resetBudget();
      this.payeesAsked.clear();
      this.transferred.clear();
      this.ownerLocation.resetFailures();
      this.transfers.reset();
    });
    this.unsubscribes.push(
      this.events.on('replica-sync.startup-sync-finished', () => {
        this.start();
      }),
      // A reconnect's catch-up emits no row-persisted for what it pulled, details included.
      this.events.on('replica-sync.resync-finished', () => {
        if (this.started) {
          this.sweep();
        }
      }),
      this.events.on('replica-sync.row-persisted', ({ data }) => {
        if (data.table === 'bank_tx_detail' && data.op !== 'delete') {
          this.onDetail(data.id);
          return;
        }
        // Inserts only. A scraped transaction always arrives unmapped, so an insert means real
        // work. An *update* to a still-unmapped row (a re-scrape changing amount_cents, say)
        // deliberately does not re-queue it — the next startup sweep picks it up. Note this filter
        // is not what prevents a feedback loop from our own payee writes; the payeeId check in
        // onNewTx does that, and would hold even without this.
        if (data.table !== 'bank_tx' || data.op !== 'insert') {
          return;
        }
        this.onNewTx(data.id);
      }),
    );
  }

  onModuleDestroy() {
    clearInterval(this.resweep);
    for (const off of this.unsubscribes) {
      off();
    }
    this.unsubscribes.length = 0;
  }

  /**
   * One line per decision, the same shape for every tier, with the agent's reasoning as `summary`
   * when there is any.
   *
   * Names beside the ids: a payee uuid tells someone watching the live log nothing. Whether a payee
   * was *created* or merely resolved matters even more — a new payee affects every future
   * transaction that matches it, so it should be visible as it happens rather than discovered later
   * in matcher_result.
   *
   * The amount is in the account's currency units, not cents: on a transfer to a bare account
   * number it is the one thing on the line that says which payment this was.
   */
  private logOutcome(tx: TxRow, outcome: MatchOutcome) {
    if (outcome.type === 'skipped') {
      return;
    }
    const about = {
      txId: tx.id,
      description: tx.description,
      amount: tx.amountCents / 100,
      type: outcome.type,
    };
    if (outcome.type === 'none') {
      this.logger.info({ ...about, summary: outcome.data?.summary || undefined }, 'payee decision');
      return;
    }

    const created = outcome.type === 'ai' ? outcome.data.created : undefined;
    const updated = outcome.type === 'ai' ? outcome.data.updated : undefined;

    this.logger.info(
      {
        ...about,
        payeeId: outcome.payeeId,
        payeeName: this.nameOf(payee, outcome.payeeId),
        payeeCreated: created?.payeeId === outcome.payeeId,
        categoryId: outcome.categoryId,
        categoryName: this.nameOf(category, outcome.categoryId),
        categoryCreated: created?.categoryId === outcome.categoryId,
        ruleCreated: created?.matchingRuleId ? this.labelOf(created.matchingRuleId) : undefined,
        ruleUpdated: updated?.matchingRuleId ? this.labelOf(updated.matchingRuleId) : undefined,
        summary: (outcome.type === 'ai' && outcome.data.summary) || undefined,
      },
      'payee decision',
    );
  }

  private nameOf(table: typeof payee | typeof category, id: string): string {
    return (
      this.replica.db.select({ name: table.name }).from(table).where(eq(table.id, id)).get()
        ?.name ?? id
    );
  }

  private labelOf(id: string): string {
    return (
      this.replica.db
        .select({ label: matchingRule.label })
        .from(matchingRule)
        .where(eq(matchingRule.id, id))
        .get()?.label ?? id
    );
  }

  /**
   * Report skips once the queue drains, rather than per row.
   *
   * Skips are silent per row by design — they arrive in bulk, the whole backlog at once, when the AI
   * tier is unavailable. Silent and *unreported* would be worse than noisy though: it would look
   * like the sweep succeeded when nothing was actually examined.
   */
  private reportSkips() {
    if (this.skipped === 0) {
      return;
    }
    this.logger.warn(
      { skipped: this.skipped, reason: this.skipReason },
      'transactions skipped without being examined; they remain unmapped and will be retried',
    );
    this.skipped = 0;
    this.skipReason = '';
  }

  /** Location lookups are silent per row, like skips, and reported once the queue drains. */
  private reportLocated() {
    if (this.located === 0) {
      return;
    }
    this.logger.info({ located: this.located }, 'located transactions');
    this.located = 0;
  }

  // A scraped transaction should always arrive unmapped, but the emitter can't guarantee that for
  // rows inserted by other paths (the ingest scripts, a manual INSERT), so confirm before queueing.
  private onNewTx(txId: string) {
    const row = this.replica.db
      .select({ payeeId: bankTx.payeeId })
      .from(bankTx)
      .where(eq(bankTx.id, txId))
      .get();
    if (!row || row.payeeId != null) {
      return;
    }
    this.enqueue(txId);
  }

  /**
   * A bank detail was written or enriched: every statement row it could join is looked at again —
   * the one it now matches, and any whose earlier match it has just made ambiguous. Delivery order
   * between the two tables is not guaranteed, so the row may also arrive later; its own insert
   * queues it then.
   */
  private onDetail(detailId: string) {
    for (const txId of candidateTxIdsOf(this.replica, detailId)) {
      this.enqueue(txId);
    }
  }

  /**
   * Begin sweeping: once now, then daily. Runs on 'replica-sync.startup-sync-finished' — matching
   * against a half-populated replica would copy from incomplete history.
   * Idempotent: a second call is a no-op.
   */
  start() {
    if (this.started) {
      return;
    }
    this.started = true;
    this.sweep();
    this.resweep = setInterval(() => this.sweep(), RESWEEP_MS);
    this.resweep.unref();
  }

  private sweepRunning = false;

  /**
   * One sweep on request (`POST /payee-resolver/sweep`, what the daily scheduled run calls): queue
   * it, then resolve once the queue is empty — every transfer, payee, category and location step it
   * led to has finished. One at a time: a second call while one runs throws `SweepInProgress`.
   */
  async runSweep(): Promise<void> {
    if (this.sweepRunning) {
      throw new SweepInProgress();
    }
    this.sweepRunning = true;
    try {
      this.sweep();
      await this.queue.onIdle();
    } finally {
      this.sweepRunning = false;
    }
  }

  /**
   * Queue every transaction since FROM_DATE that still has work: no payee, no final location, or a
   * payee whose own place has not been looked up. See selectBacklog for the exact conditions.
   *
   * Safe to repeat. A transaction that is still queued is not queued twice, and one with nothing
   * left to do is no longer selected.
   */
  sweep() {
    // Transfers first, and over every transaction rather than the backlog: one side of a transfer
    // can have been given a payee before the side that identifies it was scraped, and a row with a
    // payee and a final location is no longer in the backlog.
    void this.queue.add(() => this.markTransfers());

    const withLocation = this.ownerLocation.enabled;
    const backlog = selectBacklog(this.replica, FROM_DATE, withLocation);
    // Transactions whose joined bank detail changed since their latest automated verdict, or whose
    // category-only pass is still owed. Most already have a payee and a final location, so the
    // backlog above would not select them.
    const inBacklog = new Set(backlog.map((r) => r.id));
    const evidence = selectEvidenceWork(this.replica, FROM_DATE).filter(
      (r) => !inBacklog.has(r.id),
    );
    const rows = [...backlog, ...evidence];
    const unmapped = rows.filter((r) => r.payeeId === null).length;
    // Whatever is not `withoutPayee` or `evidence` was selected for a location step.
    this.logger.info(
      {
        transactions: rows.length,
        since: FROM_DATE,
        withoutPayee: unmapped,
        evidence: evidence.length,
        withLocation,
      },
      'backlog',
    );
    if (rows.length === 0) {
      return;
    }
    if (withLocation) {
      // Resolve every day the batch will need in one pass, before any transaction. Left to the
      // transactions themselves, days would be asked for ten at a time in created_at order — which
      // is not date order — and the resolver would get fragments instead of 14-day runs. The city
      // fields of the batch's descriptions go the same way: one call for all of them.
      const dates = rows.flatMap((r) => windowDates(r.date, WINDOW_DAYS));
      const descriptions = rows.map((r) => r.description);
      void this.queue.add(async () => {
        await this.ownerLocation.ensureDays(dates);
        await this.ownerLocation.ensurePlaces(descriptions);
      });
    }
    for (const r of rows) {
      this.enqueue(r.id);
    }
  }

  /**
   * Queue a transaction. Safe to call repeatedly: one already queued is not queued twice, and one
   * being processed right now is marked dirty and runs once more when it finishes.
   */
  enqueue(txId: string) {
    if (this.pending.has(txId)) {
      return;
    }
    if (this.running === txId) {
      this.dirty.add(txId);
      return;
    }
    this.pending.add(txId);
    void this.queue.add(() => this.process(txId));
  }

  private readTx(txId: string): TxRow | undefined {
    return this.replica.db
      .select({
        id: bankTx.id,
        bankAccountId: bankTx.bankAccountId,
        date: bankTx.date,
        docNo: bankTx.docNo,
        description: bankTx.description,
        amountCents: bankTx.amountCents,
        payeeId: bankTx.payeeId,
        categoryId: bankTx.categoryId,
        transferBankAccountId: bankTx.transferBankAccountId,
        reconcile: bankTx.reconcile,
        country: bankTx.country,
        location: bankTx.location,
      })
      .from(bankTx)
      .where(eq(bankTx.id, txId))
      .get();
  }

  private async process(txId: string) {
    this.pending.delete(txId);
    this.running = txId;
    try {
      // Re-read rather than trusting the enqueue-time state: the row may have been mapped, changed,
      // or deleted between being queued and being run.
      const tx = this.readTx(txId);
      if (!tx) {
        return;
      }
      if (tx.transferBankAccountId != null || tx.reconcile || tx.date < FROM_DATE) {
        return;
      }
      // 0. Never fails the steps below: a transfer that could not be checked for is matched like
      //    any other row, and the next sweep's pass over every transaction marks it then.
      if (await this.isTransfer(tx)) {
        return;
      }
      const withLocation = this.ownerLocation.enabled;

      // 1. Before matching, because the AI tier is told where the owner was. Never throws.
      if (withLocation) {
        await this.ownerLocation.ensureDays(windowDates(tx.date, WINDOW_DAYS));
        await this.ownerLocation.ensurePlaces([tx.description]);
      }

      // 2. The evidence is read now, not at enqueue time: a detail persisted since then counts.
      const detail = joinedDetailOf(this.replica, tx.id);
      const state = mappingState(
        tx,
        automatedVerdicts(this.replica, tx.id),
        detail?.evidenceHash ?? null,
      );
      const payeeId =
        detail && namesCounterparty(detail)
          ? await this.matchWithCounterparty(tx, detail, state)
          : await this.matchWithoutCounterparty(tx, detail, state);

      // 3 + 4.
      if (withLocation) {
        await this.locate(tx, payeeId, detail);
      }
    } catch (err) {
      // One bad row must not stall the backlog, so failures are logged and dropped; the transaction
      // keeps whatever it is missing and is retried on the next sweep.
      this.logger.error({ error: err as Error, txId }, 'could not process transaction');
    } finally {
      this.running = null;
      if (this.dirty.delete(txId)) {
        this.enqueue(txId);
      }
    }
  }

  /**
   * Step 2 for a transaction with no counterparty evidence: the three tiers, as always. A `none`
   * verdict that saw the same evidence is terminal — honored here too, because the same transaction
   * is still selected to be located. A re-opened one (a detail joined since, or gone) is asked again
   * when it still has no payee; one that has a payee keeps it, as nothing names a counterparty that
   * could contradict it, and an `evidence` row records that it was looked at.
   */
  private async matchWithoutCounterparty(
    tx: TxRow,
    detail: TxDetail | null,
    state: MappingState,
  ): Promise<string | null> {
    const evidenceHash = detail?.evidenceHash ?? null;
    if (tx.payeeId != null) {
      if (state.reopened) {
        await this.writer.recordVerdict(tx.id, { type: 'evidence', data: { evidenceHash } });
      }
      return tx.payeeId;
    }
    if (state.declined) {
      return null;
    }
    return this.matchPayee(tx, null, evidenceHash);
  }

  /**
   * Step 2 for a transaction whose joined bank detail names the other side of a transfer.
   *
   * No tier copies a category here: the same person is paid for different reasons. So:
   *   a. `counterparty`: the payee of the most recent mapping whose detail names the same
   *      counterparty account in the same direction — payee only;
   *   b. otherwise exact / rule — payee only;
   *   c. then the AI tier for the category alone, the payee fixed; or, when a and b found no payee,
   *      the AI tier in full.
   *
   * A payee or category set by hand is never changed. An automated payee is replaced only when the
   * evidence is new (the transaction is re-opened) and the counterparty tier names a different
   * payee (owner decision 2); its category is cleared for a category-only pass, unless that
   * category was set by hand, in which case nothing changes.
   */
  private async matchWithCounterparty(
    tx: TxRow,
    detail: TxDetail,
    state: MappingState,
  ): Promise<string | null> {
    const evidenceHash = detail.evidenceHash;
    const matchable = { id: tx.id, description: tx.description, detail };

    if (tx.payeeId == null) {
      if (state.declined) {
        return null;
      }
      const found =
        this.matcher.payeeFromCounterparty(matchable, detail) ??
        this.matcher.payeeFromHistory(matchable);
      if (!found) {
        return this.matchPayee(tx, detail, evidenceHash);
      }
      if (
        !(await this.writer.applyPayee(
          tx.id,
          found.payeeId,
          this.findingVerdict(found, evidenceHash),
        ))
      ) {
        this.logger.warn({ txId: tx.id }, 'payee set meanwhile; left alone');
        return null;
      }
      this.logFinding(tx, found);
      await this.matchCategory(tx, found.payeeId, detail);
      return found.payeeId;
    }

    if (state.reopened) {
      const handCategory = tx.categoryId != null && !state.categoryAutomated;
      const found =
        state.payeeAutomated && !handCategory
          ? this.matcher.payeeFromCounterparty(matchable, detail)
          : null;
      if (found && found.payeeId !== tx.payeeId) {
        const replaced = { payeeId: tx.payeeId, categoryId: tx.categoryId };
        const verdict = this.findingVerdict(found, evidenceHash, {
          ...replaced,
          verdictId: state.payeeVerdict?.id ?? null,
        });
        if (!(await this.writer.replacePayee(tx.id, replaced, found.payeeId, verdict))) {
          this.logger.warn({ txId: tx.id }, 'mapping changed meanwhile; left alone');
          return tx.payeeId;
        }
        this.logFinding(tx, found, replaced.payeeId);
        await this.matchCategory(tx, found.payeeId, detail);
        return found.payeeId;
      }
      // Nothing may change, or nothing contradicts what is there. Recorded, so the transaction is
      // not re-opened by the same evidence on every sweep. Assigns nothing: a hand-set payee stays
      // hand-set.
      await this.writer.recordVerdict(tx.id, { type: 'evidence', data: { evidenceHash } });
    }

    if (state.categoryPending) {
      await this.matchCategory(tx, tx.payeeId, detail);
    }
    return tx.payeeId;
  }

  private findingVerdict(
    found: PayeeFinding,
    evidenceHash: string,
    replaced?: { payeeId: string; categoryId: string | null; verdictId: string | null },
  ): VerdictRow {
    return {
      type: found.type,
      payeeId: found.payeeId,
      categoryId: null,
      sourceTxId: found.sourceTxId,
      matchingRuleId: found.type === 'rule' ? found.ruleId : null,
      data:
        found.type === 'counterparty'
          ? { detailId: found.detailId, sourceTxId: found.sourceTxId, evidenceHash, replaced }
          : { evidenceHash, payeeOnly: true },
    };
  }

  private logFinding(tx: TxRow, found: PayeeFinding, replacedPayeeId?: string) {
    this.logger.info(
      {
        txId: tx.id,
        description: tx.description,
        amount: tx.amountCents / 100,
        type: found.type,
        payeeId: found.payeeId,
        payeeName: this.nameOf(payee, found.payeeId),
        replacedPayeeId,
      },
      replacedPayeeId ? 'payee replaced by counterparty evidence' : 'payee decision',
    );
  }

  /**
   * The category-only pass: the payee is fixed and the AI tier chooses a category, or declines
   * (`category-none`, terminal for the category until the evidence changes). An error writes
   * nothing, so the next sweep selects the transaction again (selectEvidenceWork).
   */
  private async matchCategory(tx: TxRow, payeeId: string, detail: TxDetail) {
    const evidenceHash = detail.evidenceHash;
    // The payee's last category, when it has one (owner's call, 2026-12-15); the AI only otherwise.
    const last = this.matcher.lastCategoryOfPayee(payeeId, tx.id);
    if (last) {
      const verdict = {
        type: 'payee-category',
        categoryId: last.categoryId,
        sourceTxId: last.sourceTxId,
        data: { evidenceHash, sourceTxId: last.sourceTxId },
      };
      if (!(await this.writer.applyCategory(tx.id, payeeId, last.categoryId, verdict))) {
        this.logger.warn({ txId: tx.id }, 'mapping changed meanwhile; category left alone');
        return;
      }
      this.logger.info(
        {
          txId: tx.id,
          description: tx.description,
          payeeId,
          categoryId: last.categoryId,
          categoryName: this.nameOf(category, last.categoryId),
          sourceTxId: last.sourceTxId,
        },
        'category copied from the payee',
      );
      return;
    }
    try {
      const outcome = await this.ai.resolveCategory(
        { id: tx.id, description: tx.description, detail },
        payeeId,
      );
      if (outcome.type === 'skipped') {
        this.skipped += 1;
        this.skipReason = outcome.reason;
        return;
      }
      if (outcome.type === 'ai-category') {
        const verdict = {
          type: 'ai-category',
          categoryId: outcome.categoryId,
          data: { ...outcome.data, evidenceHash },
        };
        if (!(await this.writer.applyCategory(tx.id, payeeId, outcome.categoryId, verdict))) {
          this.logger.warn({ txId: tx.id }, 'mapping changed meanwhile; category left alone');
          return;
        }
      } else {
        await this.writer.recordVerdict(tx.id, {
          type: 'category-none',
          data: { ...outcome.data, evidenceHash },
        });
      }
      this.logger.info(
        {
          txId: tx.id,
          description: tx.description,
          amount: tx.amountCents / 100,
          type: outcome.type,
          payeeId,
          categoryId: outcome.type === 'ai-category' ? outcome.categoryId : undefined,
          categoryName:
            outcome.type === 'ai-category' ? this.nameOf(category, outcome.categoryId) : undefined,
          summary: outcome.data?.summary || undefined,
        },
        'category decision',
      );
    } catch (err) {
      this.logger.error({ error: err as Error, txId: tx.id }, 'could not choose a category');
    }
  }

  private async isTransfer(tx: TransferTx): Promise<boolean> {
    try {
      return await this.markTransfer(tx);
    } catch (err) {
      this.logger.warn({ error: err as Error, txId: tx.id }, 'could not check for a transfer');
      return false;
    }
  }

  /** The sweep's pass over every transaction not yet marked. One failure ends the pass. */
  private async markTransfers() {
    try {
      for (const tx of this.transfers.unmarkedSince(FROM_DATE)) {
        await this.markTransfer(tx);
      }
    } catch (err) {
      this.logger.warn({ error: err as Error }, 'could not check transactions for transfers');
    }
  }

  /**
   * Step 0. Marks the transaction, and the other side when its row is known, as a transfer to the
   * other account, clearing any payee and category. Resolves to whether it is one.
   */
  private async markTransfer(tx: TransferTx): Promise<boolean> {
    if (this.transferred.has(tx.id)) {
      return true;
    }
    const transfer = await this.transfers.find(tx);
    if (!transfer) {
      return false;
    }
    await this.writer.applyTransfer(transfer.legs, transfer.rule);
    for (const leg of transfer.legs) {
      this.transferred.add(leg.txId);
    }
    this.logger.info(
      { txId: tx.id, description: tx.description, rule: transfer.rule, legs: transfer.legs },
      'transfer',
    );
    return true;
  }

  /**
   * The three tiers, or with `detail` the AI tier alone in full mode (tiers 1 and 2 already ran
   * payee-only). Resolves to the payee the transaction now has, or null when it still has none.
   */
  private async matchPayee(
    tx: TxRow,
    detail: TxDetail | null,
    evidenceHash: string | null,
  ): Promise<string | null> {
    try {
      const matchable = { id: tx.id, description: tx.description, detail };
      const outcome = detail
        ? await this.ai.resolve(matchable)
        : await this.matcher.match(matchable);

      // Never examined (tier off, no token, budget spent). Leave no trace: recording it would make
      // the transaction look permanently unanswerable. Debug level because it is expected and
      // applies to the whole backlog at once — one line per row would bury everything else.
      if (outcome.type === 'skipped') {
        this.skipped += 1;
        this.skipReason = outcome.reason;
        this.logger.debug(
          { txId: tx.id, description: tx.description, reason: outcome.reason },
          'skipped',
        );
        return null;
      }

      // Recorded for every tier that actually ran, including 'none'. A 'none' row is the terminal
      // marker that stops this transaction being re-asked on every sweep; see selectBacklog. A
      // resolved one is written with its verdict, in one transaction.
      if (isResolved(outcome)) {
        await this.writer.applyMatch(tx.id, outcome, evidenceHash);
      } else {
        await this.writer.recordResult(tx.id, outcome, evidenceHash);
      }
      this.logOutcome(tx, outcome);
      return isResolved(outcome) ? outcome.payeeId : null;
    } catch (err) {
      // The transaction stays unmapped and is retried on the next sweep. It is still located.
      this.logger.error({ error: err as Error, txId: tx.id }, 'could not match transaction');
      return null;
    }
  }

  private readPayee(payeeId: string) {
    return this.replica.db
      .select({
        id: payee.id,
        name: payee.name,
        locationKind: payee.locationKind,
        country: payee.country,
        location: payee.location,
      })
      .from(payee)
      .where(eq(payee.id, payeeId))
      .get();
  }

  /**
   * Steps 3 and 4. A failure here is logged and nothing more: whatever was not written stays
   * unwritten, nothing terminal is recorded, and the next sweep picks the transaction up again.
   */
  private async locate(tx: TxRow, payeeId: string | null, detail: TxDetail | null) {
    try {
      const txPayee = payeeId ? this.readPayee(payeeId) : undefined;
      const location = await this.lookUp(tx, txPayee ?? null);

      if (!txPayee || txPayee.locationKind !== null || this.payeesAsked.has(txPayee.id)) {
        return;
      }
      this.payeesAsked.add(txPayee.id);
      const answer = await this.payeeLocation.resolve(txPayee.id, {
        txId: tx.id,
        date: tx.date,
        description: tx.description,
        ownerCountry: location.country,
        ownerLocation: location.location,
        privateCounterparty: this.onlyPrivateCounterparties(txPayee.id, detail),
      });

      // Step 3 ran before the payee's place was known, so it could not use it. A physical business
      // changes the answer for any purchase made around a trip — a shop abroad whose charge posted
      // after the owner flew home — so the payee's transactions are looked up again, this one
      // included. Whatever the kind: a payee that was re-asked may have stopped being a physical
      // business, and its transactions then have to move back. A lookup that changes nothing
      // writes nothing.
      if (answer) {
        await this.relocatePayee(txPayee.id);
      }
    } catch (err) {
      this.logger.warn({ error: err as Error, txId: tx.id }, 'could not locate transaction');
    }
  }

  /**
   * Look a transaction's location up and write it when the lookup says something new: a different
   * place, or the same place now final. A location set by hand is kept as it is and returned.
   */
  private async lookUp(
    tx: TxRow,
    txPayee: { locationKind: string | null; country: string | null } | null,
  ): Promise<TxLocation> {
    const last = lastLocation(this.replica, tx.id);
    if (last && isSetByHand(last)) {
      return last;
    }
    const location = await this.ownerLocation.locate(tx, txPayee);
    if (last && sameTxLocation(last, location)) {
      return location;
    }
    await this.writer.applyLocation(
      tx.id,
      location,
      tx.country !== location.country || tx.location !== location.location,
    );
    // Counted, not logged: a backfill looks up every transaction of the year, and a line each
    // would bury the payee decisions. reportLocated() gives the total when the queue drains.
    this.located += 1;
    return location;
  }

  /**
   * Was this payee created from a private individual's transfers? True when the triggering
   * transaction's counterparty looks like one, and no transaction of the payee is joined to a
   * detail naming anyone else. A transaction with no detail at all says nothing either way (BAC's
   * history reaches back about six months, and Banco Industrial has none), so it is neutral.
   */
  private onlyPrivateCounterparties(payeeId: string, detail: TxDetail | null): boolean {
    if (!isPrivateCounterparty(detail)) {
      return false;
    }
    const ids = this.replica.db
      .select({ id: bankTx.id })
      .from(bankTx)
      .where(eq(bankTx.payeeId, payeeId))
      .all();
    return ids.every(({ id }) => {
      const other = joinedDetailOf(this.replica, id);
      return other === null || isPrivateCounterparty(other);
    });
  }

  private async relocatePayee(payeeId: string) {
    const txPayee = this.readPayee(payeeId);
    if (!txPayee) {
      return;
    }
    const ids = this.replica.db
      .select({ id: bankTx.id })
      .from(bankTx)
      .where(
        and(
          eq(bankTx.payeeId, payeeId),
          eq(bankTx.reconcile, false),
          sql`${bankTx.date} >= ${FROM_DATE}`,
        ),
      )
      .all();
    for (const { id } of ids) {
      const tx = this.readTx(id);
      if (tx && tx.transferBankAccountId == null) {
        await this.lookUp(tx, txPayee);
      }
    }
  }
}

/** A requested sweep while another requested sweep is still running. */
export class SweepInProgress extends Error {
  override name = 'SweepInProgress';
  constructor() {
    super('a sweep is already running');
  }
}
