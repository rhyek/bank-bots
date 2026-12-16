import { eq } from 'drizzle-orm';
import { loadAgentPrompt } from '~/agent/skill-prompt';
import { describeCounterparty } from '~/payee-resolver/ai/counterparty-evidence';
import type { TxDetail } from '~/payee-resolver/tx-detail';
import type { ReplicaDb } from '~/replica-db/replica-db.service';
import { category, categoryGroup } from '~/replica-db/replica-schema';

/**
 * The agent's instructions, read from `.claude/skills/tx-identify/agents/payee.md`: edit them there.
 *
 * What follows is where they came from, not what they say.
 *
 * Derived from a full pass over the history on 2026-07-19 — 6,025 mapped transactions, 505 payees,
 * 21 rules and the 154 unmapped rows. Every concrete claim in those instructions (field widths, the Uber date
 * overlap, the stale I/T rule, the Miscellaneous count) came out of that analysis and is recorded
 * with its evidence in docs/superpowers/specs/2026-07-19-tx-ai-matcher-design.md.
 *
 * "Where the owner was" was added on 2026-10-04 from a comparison of the owner's 2026 location
 * history against card charges that name a city: Costa Rican shops were dated 2-3 days after the
 * owner had left the country (the posting lag). It first showed the tracker's raw history, which
 * needed a warning about days the Google Timeline import had made up. It now shows days already
 * resolved by owner-location, which weighs the tracker against card charges, so the agent no longer
 * sees that filler at all. The same change added each payee's own place to search_payees, and the
 * note in step 3 that a place is not a reason to split a payee.
 *
 * "Amounts are US dollars" was added the same day: the first live run read "-2692" at a Guatemalan
 * restaurant as 26.92 quetzales. It holds because every tracked account is USD (see the repo
 * CLAUDE.md, "Currency"); bank_account is not replicated, so the currency is stated here rather
 * than read per account. Revisit if a non-USD account is ever added.
 *
 * The rest of that day's edits came from reading the first full run on this prompt (451 backlog
 * transactions, 54 agent matches, 49 declines):
 * - "Who the owner is" and "search with the place": IMPERIAL STORE ... ALAJU was declined although
 *   the agent had worked out it was an airport purchase; one search with the airport named finds it.
 * - "Knowing who the merchant is, is enough" and the reworded give-up test: Google Workspace charges
 *   for a new tenant were declined with the payee certain and only the category in doubt.
 * - The bank-generated list: cash withdrawals, deposits and certificates each spent several history
 *   and web searches before the same "no merchant here" conclusion.
 * - The Travel, Gas and Car Maintenance lines: a car rental went to Car Maintenance, a taxi to Gas,
 *   an airline to Miscellaneous. Travel was created that day at the owner's request.
 *
 * "The bank's record of a transfer" was added on 2026-12-15 with bank_tx_detail
 * (docs/superpowers/specs/2026-12-15-bank-tx-detail-design.md): BAC's statement describes a transfer
 * only by a reference, and its history page names who was paid. The same person is paid for
 * different reasons, so a category is never copied for such a transaction, and a private person is
 * never searched for on the web.
 */
export const SYSTEM_PROMPT = loadAgentPrompt('payee');

/**
 * The instructions for category-only mode, from `.claude/skills/tx-identify/agents/category.md`: the payee is already fixed (copied from a previous
 * transfer to the same counterparty, or set by the payee-only tiers) and only a category is asked
 * for. There is deliberately no payee field in the answer and no tool that can create one.
 */
export const CATEGORY_SYSTEM_PROMPT = loadAgentPrompt('category');

/**
 * The active categories, appended to the system prompt.
 *
 * Read from the replica at call time rather than hard-coded: 63 of 94 are active, small enough to
 * inline, and inlining saves a tool round-trip on every single run.
 */
export function buildCategoryList(replica: ReplicaDb): string {
  const rows = replica.db
    .select({
      id: category.id,
      name: category.name,
      groupId: category.groupId,
      groupName: categoryGroup.name,
    })
    .from(category)
    .innerJoin(categoryGroup, eq(categoryGroup.id, category.groupId))
    .where(eq(category.hidden, false))
    .orderBy(categoryGroup.name, category.name)
    .all();

  const lines = rows.map(
    (r) => `  [${r.groupName}] ${r.name}  (category_id: ${r.id}, group_id: ${r.groupId})`,
  );
  return [
    '',
    '## Active categories',
    '',
    'Choose one by category_id. Never invent an id. group_id is only needed if you create a new',
    'category, which should be rare.',
    '',
    ...lines,
  ].join('\n');
}

export interface PromptTx {
  description: string;
  date: string;
  amountCents: number;
  bankKey?: string;
  accountNumber?: string;
  /** The block from OwnerLocationService.describe(), or null when there is none to show. */
  location?: string | null;
  /** The joined bank detail that names the counterparty, when there is one. */
  detail?: TxDetail | null;
}

/**
 * The transaction under consideration.
 *
 * The description is passed verbatim, padding intact, with its length — the field widths are how
 * the agent tells a trailing country from one embedded in the merchant name.
 */
export function buildUserPrompt(tx: PromptTx): string {
  return [
    'Classify this transaction.',
    '',
    `description (verbatim, padding preserved): "${tx.description}"`,
    `description length: ${tx.description.length}`,
    `date: ${tx.date}`,
    `amount_cents: ${tx.amountCents} (USD cents, i.e. ${(tx.amountCents / 100).toFixed(2)} USD; negative = debit)`,
    tx.bankKey ? `bank: ${tx.bankKey}` : null,
    tx.accountNumber ? `account: ${tx.accountNumber}` : null,
    tx.location ? `\n${tx.location}` : null,
    tx.detail ? `\n${describeCounterparty(tx.detail)}` : null,
  ]
    .filter((l): l is string => l !== null)
    .join('\n');
}

/** Category-only mode: the transaction, the fixed payee, and the counterparty block. */
export function buildCategoryPrompt(tx: PromptTx & { payeeName: string }): string {
  return [
    'Choose a category for this transaction. Its payee is fixed.',
    '',
    `payee (fixed): "${tx.payeeName}"`,
    buildUserPrompt(tx).split('\n').slice(1).join('\n').trimStart(),
  ].join('\n');
}
