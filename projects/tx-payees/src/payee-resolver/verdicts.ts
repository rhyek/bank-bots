import { and, eq, inArray } from 'drizzle-orm';
import type { ReplicaDb } from '~/replica-db/replica-db.service';
import { matcherResult } from '~/replica-db/replica-schema';

// What the automated tiers have decided about a transaction, read back from `matcher_result`, and
// what that says about the payee and category it has now.
//
// Every automated verdict records the evidence it saw, as `data.evidenceHash`: the joined detail's
// `evidence_hash`, or null when there was none (rows written before this existed have no key, which
// reads as null). A transaction is RE-OPENED for automated matching when the evidence joined to it
// now differs from the one its latest automated verdict recorded.
//
// A payee or category is AUTOMATED when the latest verdict that assigned one assigned exactly the
// value the row holds now. Anything else, including a mapping with no automated verdict at all (the
// YNAB import), was set by hand, and nothing automated ever changes it.

/** Verdicts that assign a payee (when their `payee_id` is set). */
export const PAYEE_VERDICTS = ['exact', 'rule', 'ai', 'counterparty'] as const;
/** Verdicts that assign a category (when their `category_id` is set). */
export const CATEGORY_VERDICTS = ['exact', 'rule', 'ai', 'payee-category', 'ai-category'] as const;
/** Verdicts about the category alone, written by the category pass (`payee-category` = copied
 *  from the payee's last categorized transaction). */
export const CATEGORY_PASS_VERDICTS = ['payee-category', 'ai-category', 'category-none'] as const;
/**
 * Every verdict an automated tier writes about payee or category. `evidence` assigns nothing: it
 * records that a re-opened transaction was looked at again and nothing was allowed to change.
 * `location` and `transfer` rows are not among them.
 */
export const AUTOMATED_VERDICTS = [
  'exact',
  'rule',
  'ai',
  'none',
  'counterparty',
  'payee-category',
  'ai-category',
  'category-none',
  'evidence',
] as const;

export interface Verdict {
  id: string;
  type: string;
  payeeId: string | null;
  categoryId: string | null;
  evidenceHash: string | null;
}

/** A transaction's automated verdicts, oldest first (uuidv7 ids sort by creation time). */
export function automatedVerdicts(replica: ReplicaDb, txId: string): Verdict[] {
  return replica.db
    .select({
      id: matcherResult.id,
      type: matcherResult.type,
      payeeId: matcherResult.payeeId,
      categoryId: matcherResult.categoryId,
      data: matcherResult.data,
    })
    .from(matcherResult)
    .where(
      and(eq(matcherResult.bankTxId, txId), inArray(matcherResult.type, [...AUTOMATED_VERDICTS])),
    )
    .orderBy(matcherResult.id)
    .all()
    .map(({ data, ...v }) => ({ ...v, evidenceHash: hashOf(data) }));
}

function hashOf(data: unknown): string | null {
  const hash = (data as { evidenceHash?: unknown } | null)?.evidenceHash;
  return typeof hash === 'string' ? hash : null;
}

export interface MappingState {
  /** The latest automated verdict, if any. */
  latest: Verdict | null;
  /** The evidence joined now differs from what the latest automated verdict saw. */
  reopened: boolean;
  /** The latest verdict that assigned a payee. */
  payeeVerdict: Verdict | null;
  /** The payee the row holds was put there by an automated tier (false when it has none). */
  payeeAutomated: boolean;
  /** The category the row holds was put there by an automated tier (false when it has none). */
  categoryAutomated: boolean;
  /** The latest automated verdict is a `none` that saw this same evidence: terminal for the payee. */
  declined: boolean;
  /**
   * The category-only pass still has work: the row's payee was assigned by an automated verdict
   * that set no category, the row has no category, and no category verdict since then has seen this
   * evidence. A `category-none` is terminal for this evidence; so is an `ai-category` whose category
   * was later cleared by hand.
   */
  categoryPending: boolean;
}

export function mappingState(
  tx: { payeeId: string | null; categoryId: string | null },
  verdicts: readonly Verdict[],
  evidenceHash: string | null,
): MappingState {
  const latest = verdicts.at(-1) ?? null;
  const reopened = latest !== null && latest.evidenceHash !== evidenceHash;
  const payeeVerdict =
    verdicts.findLast(
      (v) => (PAYEE_VERDICTS as readonly string[]).includes(v.type) && v.payeeId !== null,
    ) ?? null;
  const categoryVerdict =
    verdicts.findLast(
      (v) => (CATEGORY_VERDICTS as readonly string[]).includes(v.type) && v.categoryId !== null,
    ) ?? null;
  const payeeAutomated = tx.payeeId !== null && payeeVerdict?.payeeId === tx.payeeId;
  const categoryAutomated = tx.categoryId !== null && categoryVerdict?.categoryId === tx.categoryId;

  const categoryPending =
    payeeAutomated &&
    tx.categoryId === null &&
    payeeVerdict!.categoryId === null &&
    !verdicts.some(
      (v) =>
        v.id > payeeVerdict!.id &&
        (CATEGORY_PASS_VERDICTS as readonly string[]).includes(v.type) &&
        v.evidenceHash === evidenceHash,
    );

  return {
    latest,
    reopened,
    payeeVerdict,
    payeeAutomated,
    categoryAutomated,
    declined: latest?.type === 'none' && !reopened,
    categoryPending,
  };
}
