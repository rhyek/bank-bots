// Recognising a transfer between two of the owner's own accounts.
//
// A transfer is never guessed from an amount and a date. That pairing linked a -$10,000 on one
// account to a +$10,000 on another a day later, which were two separate third-party movements.
// Every rule here names the evidence it rests on, and that evidence has to come from the bank's own
// rows: an account number in a description, a document number shared by both sides.
//
// To cover another bank or another wording, add a rule to TRANSFER_RULES, with a spec built from
// the real rows. Nothing else changes: PayeeResolver marks whatever a rule finds.

import { MAX_POSTING_LAG_DAYS, trackedAccountId } from '@bank-bots/db';

/** A row of `bank_account`: the accounts the scraper tracks. */
export interface TrackedAccount {
  id: string;
  bankKey: string;
  accountNumber: string;
}

/** What a rule may read of a transaction. */
export interface TransferTx {
  id: string;
  bankAccountId: string;
  date: string;
  docNo: string;
  description: string;
  amountCents: number;
}

/** What a rule may read of a transaction's joined bank detail (`bank_tx_detail`). */
export interface TransferDetail {
  /** 'out' | 'in'. */
  direction: string;
  /** The date the bank lists: the send date. The statement row posts 0-10 days later. */
  date: string;
  reference: string;
  /** Canonical id of the other side's account, comparable with `trackedAccountId`; null if unsure. */
  counterpartyAccountId: string | null;
}

export interface TransferContext {
  accounts: readonly TrackedAccount[];
  /** The bank rows of one account on one date. Never reconciliation rows. */
  rowsOn: (accountId: string, date: string) => TransferTx[];
  /** The bank rows of one account dated `from` to `to`, both included. Never reconciliation rows. */
  rowsBetween: (accountId: string, from: string, to: string) => TransferTx[];
  /** The detail joined one-to-one to a transaction, or null. */
  detailOf: (txId: string) => TransferDetail | null;
}

export interface TransferFinding {
  /** The rule that decided it, for the audit log. */
  rule: string;
  /** The account on the other side. */
  otherAccountId: string;
  /** The other side's own row, when it is stored and can be told apart. */
  partnerTxId: string | null;
}

export interface TransferRule {
  name: string;
  find(tx: TransferTx, context: TransferContext): Omit<TransferFinding, 'rule'> | null;
}

/** Does the description carry this account's number, as a whole number of its own? */
function names(description: string, account: TrackedAccount): boolean {
  const numbers = description.match(/\d+/g) ?? [];
  // Bi en Línea's web wording pads the number: "BELWEB TRANSF. PROPIA A 3388707000".
  return numbers.some((n) => n === account.accountNumber || n === `${account.accountNumber}000`);
}

/**
 * Banco Industrial prints the other account's number on one side of a transfer between two of its
 * accounts ("BI-APP TRANSF DE CTA GT 3388707", "BELWEB TRANSF. PROPIA A 3388707000"), in the same
 * form `bank_account.account_number` stores it. A transfer to somebody else is worded the same way,
 * so the number matching a tracked account is what tells them apart, not the wording.
 *
 * The other side says only "BANCA MOVIL". It is the row on the named account with the same date,
 * the same document number and the opposite amount, and it is found from either side.
 */
const bancoIndustrialNamedAccount: TransferRule = {
  name: 'banco-industrial-named-account',
  find(tx, { accounts, rowsOn }) {
    const own = accounts.find((a) => a.id === tx.bankAccountId);
    if (own?.bankKey !== 'bancoIndustrialGt') {
      return null;
    }
    const others = accounts.filter((a) => a.bankKey === own.bankKey && a.id !== own.id);
    const otherSides = (account: TrackedAccount) =>
      rowsOn(account.id, tx.date).filter(
        (r) => r.docNo === tx.docNo && r.amountCents === -tx.amountCents,
      );

    const named = others.find((a) => names(tx.description, a));
    if (named) {
      const sides = otherSides(named);
      return { otherAccountId: named.id, partnerTxId: sides.length === 1 ? sides[0]!.id : null };
    }

    for (const other of others) {
      const sides = otherSides(other).filter((r) => names(r.description, own));
      if (sides.length === 1) {
        return { otherAccountId: other.id, partnerTxId: sides[0]!.id };
      }
    }
    return null;
  },
};

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

const isBac = (a: TrackedAccount) => a.bankKey === 'bacGt' || a.bankKey === 'bacCr';
const sameRef = (a: string, b: string) =>
  a.trim().replace(/^0+/, '') === b.trim().replace(/^0+/, '');

/**
 * The one tracked account, other than its own, that a transaction's detail names, with the detail.
 * Null when there is no detail, it names no account, or the id fits no tracked account or more than
 * one: a transfer mark needs an unambiguous identity.
 */
function namedAccount(
  tx: TransferTx,
  { accounts, detailOf }: TransferContext,
): { own: TrackedAccount; named: TrackedAccount; detail: TransferDetail } | null {
  const own = accounts.find((a) => a.id === tx.bankAccountId);
  const detail = detailOf(tx.id);
  if (!own || !detail?.counterpartyAccountId) {
    return null;
  }
  const named = accounts.filter(
    (a) =>
      a.id !== own.id &&
      trackedAccountId(a.bankKey, a.accountNumber) === detail.counterpartyAccountId,
  );
  return named.length === 1 ? { own, named: named[0]!, detail } : null;
}

// ---- bac-to-bi-own-ach ----------------------------------------------------------------------------
//
// Owner decision 1 (2026-12-15). A transfer from a BAC account to the owner's tracked Banco
// Industrial account arrives at BI as an ACH credit from the owner's own name, with no reference
// BAC prints. It is paired strictly, and only on top of the BAC side's bank-named proof: the BAC
// side's detail names that exact tracked BI account; the BI row's description is an ACH credit from
// the owner's own name; its amount is exactly the opposite; it posted 0-3 days after the BAC side's
// send date; and exactly one BI row fits, which no other BAC transfer could claim too. Otherwise
// only the BAC side is marked.

/** How Banco Industrial words an ACH credit from the owner's own name (truncated by the bank). */
export const OWN_ACH_CREDIT_PREFIX = 'ACH CARLOS ROBERTO GONZA';
const BI_ACH_MAX_LAG_DAYS = 3;

const isOwnAchCredit = (r: TransferTx) =>
  r.amountCents > 0 && r.description.trim().toUpperCase().startsWith(OWN_ACH_CREDIT_PREFIX);

/** A BAC row whose detail sends money to a tracked BI account, with that account. */
function bacToBi(tx: TransferTx, context: TransferContext) {
  const found = namedAccount(tx, context);
  if (
    !found ||
    !isBac(found.own) ||
    found.named.bankKey !== 'bancoIndustrialGt' ||
    found.detail.direction !== 'out' ||
    tx.amountCents >= 0
  ) {
    return null;
  }
  return found;
}

/** The BI rows that could be this BAC transfer's other side. */
function biCandidates(
  bacTx: TransferTx,
  bi: TrackedAccount,
  detail: TransferDetail,
  context: TransferContext,
) {
  return context
    .rowsBetween(bi.id, detail.date, addDays(detail.date, BI_ACH_MAX_LAG_DAYS))
    .filter((r) => r.amountCents === -bacTx.amountCents && isOwnAchCredit(r));
}

/** The BAC transfers that could claim this BI row as their other side. */
function bacClaimants(biRow: TransferTx, bi: TrackedAccount, context: TransferContext) {
  const claimants: TransferTx[] = [];
  for (const bac of context.accounts.filter(isBac)) {
    // Sent 0-3 days before the BI row posted, and posted itself 0-10 days after it was sent.
    const rows = context.rowsBetween(
      bac.id,
      addDays(biRow.date, -BI_ACH_MAX_LAG_DAYS),
      addDays(biRow.date, MAX_POSTING_LAG_DAYS),
    );
    for (const r of rows) {
      if (r.amountCents !== -biRow.amountCents) {
        continue;
      }
      const found = bacToBi(r, context);
      if (
        found?.named.id === bi.id &&
        biRow.date >= found.detail.date &&
        biRow.date <= addDays(found.detail.date, BI_ACH_MAX_LAG_DAYS)
      ) {
        claimants.push(r);
      }
    }
  }
  return claimants;
}

/** The one BI row this BAC transfer pairs with, strictly, or null. */
function biPartner(
  bacTx: TransferTx,
  bi: TrackedAccount,
  detail: TransferDetail,
  context: TransferContext,
) {
  const candidates = biCandidates(bacTx, bi, detail, context);
  if (candidates.length !== 1) {
    return null;
  }
  const claimants = bacClaimants(candidates[0]!, bi, context);
  return claimants.length === 1 && claimants[0]!.id === bacTx.id ? candidates[0]! : null;
}

const bacToBiOwnAch: TransferRule = {
  name: 'bac-to-bi-own-ach',
  find(tx, context) {
    const found = bacToBi(tx, context);
    if (found) {
      return {
        otherAccountId: found.named.id,
        partnerTxId: biPartner(tx, found.named, found.detail, context)?.id ?? null,
      };
    }
    // From the BI side, which scrapes on its own schedule: the BAC transfer it pairs with.
    const own = context.accounts.find((a) => a.id === tx.bankAccountId);
    if (own?.bankKey !== 'bancoIndustrialGt' || !isOwnAchCredit(tx)) {
      return null;
    }
    const claimants = bacClaimants(tx, own, context);
    if (claimants.length !== 1) {
      return null;
    }
    const bacTx = claimants[0]!;
    const bac = bacToBi(bacTx, context)!;
    return biPartner(bacTx, own, bac.detail, context)?.id === tx.id
      ? { otherAccountId: bacTx.bankAccountId, partnerTxId: bacTx.id }
      : null;
  },
};

// ---- bank-detail-names-tracked-account ------------------------------------------------------------
//
// The bank's own history page names the other side's account, and that account is tracked. The
// detail's canonical `counterparty_account_id` must equal exactly one tracked account's id.
//
// The other side's row is marked too only when exactly one row on that account fits: the opposite
// amount, posted within the join's window after the send date, and either the same reference (BAC
// to BAC, where both sides carry the transfer's reference as their document number) or its own
// detail naming this account back. Otherwise only the proven side is marked.

/** The other side's row of a transfer whose detail names `other`, or null. */
function namedPartner(
  tx: TransferTx,
  own: TrackedAccount,
  other: TrackedAccount,
  detail: TransferDetail,
  context: TransferContext,
): TransferTx | null {
  const ownId = trackedAccountId(own.bankKey, own.accountNumber);
  const fits = context
    .rowsBetween(other.id, detail.date, addDays(detail.date, MAX_POSTING_LAG_DAYS))
    .filter((r) => {
      if (r.amountCents !== -tx.amountCents) {
        return false;
      }
      if (isBac(own) && isBac(other) && sameRef(r.docNo, detail.reference)) {
        return true;
      }
      const back = context.detailOf(r.id);
      return ownId !== null && back?.counterpartyAccountId === ownId;
    });
  return fits.length === 1 ? fits[0]! : null;
}

const bankDetailNamesTrackedAccount: TransferRule = {
  name: 'bank-detail-names-tracked-account',
  find(tx, context) {
    const found = namedAccount(tx, context);
    if (found) {
      const partner = namedPartner(tx, found.own, found.named, found.detail, context);
      return { otherAccountId: found.named.id, partnerTxId: partner?.id ?? null };
    }
    // From the side whose own detail names nothing (or that has none): a row on another tracked
    // account whose detail names this one, and that pairs with this row by the rule above.
    const own = context.accounts.find((a) => a.id === tx.bankAccountId);
    if (!own) {
      return null;
    }
    const claimants: TransferTx[] = [];
    for (const other of context.accounts) {
      if (other.id === own.id) {
        continue;
      }
      const rows = context.rowsBetween(
        other.id,
        addDays(tx.date, -MAX_POSTING_LAG_DAYS),
        addDays(tx.date, MAX_POSTING_LAG_DAYS),
      );
      for (const r of rows) {
        if (r.amountCents !== -tx.amountCents) {
          continue;
        }
        const named = namedAccount(r, context);
        if (
          named?.named.id === own.id &&
          namedPartner(r, named.own, own, named.detail, context)?.id === tx.id
        ) {
          claimants.push(r);
        }
      }
    }
    return claimants.length === 1
      ? { otherAccountId: claimants[0]!.bankAccountId, partnerTxId: claimants[0]!.id }
      : null;
  },
};

// First match wins. `bac-to-bi-own-ach` comes before the generic detail rule, which would otherwise
// take every BAC -> BI transfer and never look for the BI side.
export const TRANSFER_RULES: readonly TransferRule[] = [
  bacToBiOwnAch,
  bankDetailNamesTrackedAccount,
  bancoIndustrialNamedAccount,
];

/** The first rule that recognises the transaction as one side of a transfer, if any does. */
export function findTransfer(tx: TransferTx, context: TransferContext): TransferFinding | null {
  for (const rule of TRANSFER_RULES) {
    const found = rule.find(tx, context);
    if (found) {
      return { rule: rule.name, ...found };
    }
  }
  return null;
}
