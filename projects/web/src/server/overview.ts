import { createServerFn } from '@tanstack/react-start';
import { bankFreshnessQuery } from './queries/overview';
import { listTransactionsQuery } from './queries/transactions';

export const bankFreshness = createServerFn().handler(() => bankFreshnessQuery());

/** The newest transactions across every account, for the overview. */
export const recentTransactions = createServerFn().handler(async () => {
  const page = await listTransactionsQuery({
    filters: { window: 'all' },
    cursor: null,
    pageSize: 10,
  });
  return page.rows;
});
