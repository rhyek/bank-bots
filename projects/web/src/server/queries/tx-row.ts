import {
  alias,
  and,
  bankAccount,
  bankTx,
  category,
  categoryGroup,
  db,
  eq,
  gte,
  isNull,
  payee,
} from '@bank-bots/db';

/**
 * One transaction, with every foreign key already resolved to something displayable.
 *
 * Shared by the transactions list and the spending page's drill-down so the two render identical rows. The
 * join set is wide enough that duplicating it would drift the first time a column was added to one
 * and not the other.
 */
export type TxRow = {
  id: string;
  date: string;
  description: string;
  amountCents: number;
  reconcile: boolean;
  accountId: string;
  accountLabel: string;
  payeeId: string | null;
  payeeName: string | null;
  categoryId: string | null;
  categoryName: string | null;
  categoryGroupName: string | null;
  transferAccountLabel: string | null;
};

const transferAccount = alias(bankAccount, 'transfer_account');

/**
 * The first day the Unmatched page and its badge look at. Older transactions without a payee are
 * history no one will go back to fill, so listing them would keep the backlog from ever reaching
 * zero. It is also where tx-payees' sweep starts.
 */
export const NEEDS_PAYEE_SINCE = '2026-01-01';

/**
 * A transaction still waiting for a payee: what the Unmatched page lists and its badge counts.
 *
 * Not a transfer between two of the owner's accounts. That has no payee and never will, so
 * counting it would leave work on the list that cannot be done. Nothing before `NEEDS_PAYEE_SINCE`.
 */
export function needsPayee() {
  return and(
    isNull(bankTx.payeeId),
    isNull(bankTx.transferBankAccountId),
    gte(bankTx.date, NEEDS_PAYEE_SINCE),
  );
}

/**
 * The joined base query. Callers add their own `where` / `orderBy` / `limit`.
 *
 * Every join but the account one is a LEFT join: a transaction need not have a payee, a category or
 * a transfer counterpart, and an INNER join would silently drop exactly the uncategorized rows the
 * spending page exists to surface.
 */
export function txRowQuery() {
  return db
    .select({
      id: bankTx.id,
      date: bankTx.date,
      description: bankTx.description,
      amountCents: bankTx.amountCents,
      reconcile: bankTx.reconcile,
      accountId: bankAccount.id,
      accountName: bankAccount.name,
      accountNumber: bankAccount.accountNumber,
      payeeId: bankTx.payeeId,
      payeeName: payee.name,
      categoryId: bankTx.categoryId,
      categoryName: category.name,
      categoryGroupName: categoryGroup.name,
      transferName: transferAccount.name,
      transferNumber: transferAccount.accountNumber,
    })
    .from(bankTx)
    .innerJoin(bankAccount, eq(bankTx.bankAccountId, bankAccount.id))
    .leftJoin(payee, eq(bankTx.payeeId, payee.id))
    .leftJoin(category, eq(bankTx.categoryId, category.id))
    .leftJoin(categoryGroup, eq(category.groupId, categoryGroup.id))
    .leftJoin(transferAccount, eq(bankTx.transferBankAccountId, transferAccount.id));
}

type RawTxRow = Awaited<ReturnType<typeof txRowQuery>>[number];

/** Collapses the account and transfer-account joins to a single display label each. */
export function mapTxRow(row: RawTxRow): TxRow {
  return {
    id: row.id,
    date: row.date,
    description: row.description,
    amountCents: row.amountCents,
    reconcile: row.reconcile,
    accountId: row.accountId,
    accountLabel: row.accountName ?? row.accountNumber,
    payeeId: row.payeeId,
    payeeName: row.payeeName,
    categoryId: row.categoryId,
    categoryName: row.categoryName,
    categoryGroupName: row.categoryGroupName,
    transferAccountLabel: row.transferName ?? row.transferNumber,
  };
}
