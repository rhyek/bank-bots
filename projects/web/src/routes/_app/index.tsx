import { useQuery } from '@tanstack/react-query';
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router';
import { AlertTriangle, ArrowRight } from 'lucide-react';
import { Header } from '~/components/layout/header';
import { Main } from '~/components/layout/main';
import { ThemeSwitch } from '~/components/theme-switch';
import {
  ROW_HEIGHT,
  TRANSACTIONS_GRID,
  TRANSACTIONS_MIN_WIDTH,
} from '~/components/transactions/columns';
import { TransactionRow } from '~/components/transactions/transaction-row';
import { DataTable, DataTableHeader } from '~/components/ui-kit/data-table';
import { Money } from '~/components/ui-kit/money';
import { Panel, PANEL_ROW } from '~/components/ui-kit/panel';
import { StatCard } from '~/components/ui-kit/stat-card';
import { Skeleton } from '~/components/ui/skeleton';
import { bankName } from '~/lib/banks';
import { currentMonth, defaultSearch, formatMonth } from '~/lib/filters';
import { formatAgo } from '~/lib/format';
import {
  accountsQueryOptions,
  bankFreshnessQueryOptions,
  monthSummaryQueryOptions,
  recentTransactionsQueryOptions,
  unmatchedCountQueryOptions,
} from '~/lib/queries';
import { cn } from '~/lib/utils';
import type { AccountSummary } from '~/server/queries/accounts';
import type { BankFreshness } from '~/server/queries/overview';
import type { MonthSummary } from '~/server/queries/spending';
import type { TxRow } from '~/server/queries/transactions';

export const Route = createFileRoute('/_app/')({
  component: Overview,
  loader: ({ context: { queryClient } }) =>
    Promise.all([
      queryClient.ensureQueryData(monthSummaryQueryOptions(currentMonth())),
      queryClient.ensureQueryData(bankFreshnessQueryOptions()),
      queryClient.ensureQueryData(recentTransactionsQueryOptions()),
    ]),
});

/** A bank whose last successful scrape is older than this is called out as stale. */
const STALE_AFTER_HOURS = 36;

const ACTION_LINK = 'flex items-center gap-1 normal-case hover:text-foreground';

// ThemeSwitch lives per-page rather than in _app.tsx so each page composes its own Header.
function Overview() {
  const month = currentMonth();
  const monthLabel = formatMonth(month);
  const { data: accounts } = useQuery(accountsQueryOptions());
  const { data: unmatched } = useQuery(unmatchedCountQueryOptions());
  const { data: summary } = useQuery(monthSummaryQueryOptions(month));
  const { data: freshness } = useQuery(bankFreshnessQueryOptions());
  const { data: recent } = useQuery(recentTransactionsQueryOptions());

  const total = accounts?.reduce((sum, account) => sum + account.balanceCents, 0);
  const freshnessByBank = new Map(freshness?.map((bank) => [bank.bankKey, bank]));

  // The month's figures open that month on the Spending page, where the same three cards live.
  const toSpending = (className: string, content: React.ReactNode) => (
    <Link to="/spending" search={{ month }} className={className}>
      {content}
    </Link>
  );

  return (
    <>
      <Header>
        <h1 className="text-lg font-semibold">Overview</h1>
        <div className="ms-auto">
          <ThemeSwitch />
        </div>
      </Header>
      <Main fluid className="space-y-4">
        <StaleBanner freshness={freshness} />

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <StatCard label="Total balance" hint="all accounts" valueClassName="font-semibold">
            {total === undefined ? undefined : <Money cents={total} balance />}
          </StatCard>
          <StatCard label="Inflow" hint={monthLabel} render={toSpending}>
            {summary && <Money cents={summary.inflowCents} />}
          </StatCard>
          <StatCard label="Outflow" hint={monthLabel} render={toSpending}>
            {summary && <Money cents={-summary.outflowCents} />}
          </StatCard>
          <StatCard
            label="Left over"
            hint={monthLabel}
            valueClassName="font-semibold"
            render={toSpending}
          >
            {summary && (
              <Money
                cents={summary.netCents}
                className={summary.netCents < 0 ? 'text-destructive' : ''}
              />
            )}
          </StatCard>
          <StatCard
            label="Unmatched"
            hint="need a payee"
            valueClassName={unmatched ? 'text-amber-600 dark:text-amber-400' : undefined}
            render={(className, content) => (
              <Link to="/unmatched" search={defaultSearch('all')} className={className}>
                {content}
              </Link>
            )}
          >
            {unmatched}
          </StatCard>
        </div>

        <div className="grid gap-4 lg:grid-cols-2">
          <Panel title="Accounts">
            <AccountList accounts={accounts} freshnessByBank={freshnessByBank} />
          </Panel>
          <Panel
            title={`Top spending · ${monthLabel}`}
            action={
              <Link to="/spending" search={{ month }} className={ACTION_LINK}>
                All categories
                <ArrowRight className="size-3" />
              </Link>
            }
          >
            <TopSpending summary={summary} />
          </Panel>
        </div>

        <Panel
          title="Latest transactions"
          action={
            <Link to="/accounts" search={defaultSearch()} className={ACTION_LINK}>
              All transactions
              <ArrowRight className="size-3" />
            </Link>
          }
        >
          <RecentTransactions rows={recent} />
        </Panel>
      </Main>
    </>
  );
}

/** Says so, at the top, when a bank has not scraped lately or its last scrape failed. */
function StaleBanner({ freshness }: { freshness: BankFreshness[] | undefined }) {
  if (!freshness) {
    return null;
  }
  const now = Date.now();
  const problems = freshness.flatMap((bank) => {
    if (bank.lastRunStatus === 'failed') {
      return [`${bankName(bank.bankKey)}: the last scrape failed (${formatAgo(bank.lastRunAt)})`];
    }
    if (!bank.lastSuccessAt) {
      return [`${bankName(bank.bankKey)}: never scraped`];
    }
    const hours = (now - new Date(bank.lastSuccessAt).getTime()) / 3_600_000;
    return hours > STALE_AFTER_HOURS
      ? [`${bankName(bank.bankKey)}: last updated ${formatAgo(bank.lastSuccessAt)}`]
      : [];
  });
  if (problems.length === 0) {
    return null;
  }
  return (
    <div className="flex items-start gap-3 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
      <div>
        <div className="font-medium">The figures below may be out of date</div>
        <ul className="text-muted-foreground">
          {problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function AccountList({
  accounts,
  freshnessByBank,
}: {
  accounts: AccountSummary[] | undefined;
  freshnessByBank: Map<string, BankFreshness>;
}) {
  if (!accounts) {
    return <RowSkeletons count={5} />;
  }
  return (
    <ul>
      {accounts.map((account) => {
        const updated = freshnessByBank.get(account.bankKey)?.lastSuccessAt;
        return (
          <li key={account.id} className={PANEL_ROW}>
            <Link
              to="/accounts/$accountId"
              params={{ accountId: account.id }}
              search={defaultSearch()}
              className="-mx-3 flex items-center gap-3 px-3 py-2 transition-colors hover:bg-muted/50"
            >
              <div className="min-w-0 flex-1">
                <div className="truncate" title={account.label}>
                  {account.label}
                </div>
                <div className="truncate text-xs text-muted-foreground">
                  {bankName(account.bankKey)}
                  {updated && ` · updated ${formatAgo(updated)}`}
                </div>
              </div>
              <Money cents={account.balanceCents} balance />
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

/** The month's five biggest spending categories, as bars against the biggest. */
function TopSpending({ summary }: { summary: MonthSummary | undefined }) {
  if (!summary) {
    return <RowSkeletons count={5} />;
  }
  const categories = summary.groups
    .flatMap((group) => group.categories)
    .filter((category) => category.netCents < 0)
    .sort((a, b) => a.netCents - b.netCents)
    .slice(0, 5);
  if (categories.length === 0) {
    return <p className="p-8 text-center text-sm text-muted-foreground">No spending this month</p>;
  }
  const largest = -categories[0].netCents;
  return (
    <ul>
      {categories.map((category) => (
        <li key={category.id} className={cn(PANEL_ROW, 'py-2')}>
          <div className="flex items-baseline justify-between gap-3">
            <span className="truncate">{category.name}</span>
            <Money cents={category.netCents} />
          </div>
          <div className="mt-1.5 h-1 rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-primary/60"
              style={{ width: `${Math.max(2, (-category.netCents / largest) * 100)}%` }}
            />
          </div>
        </li>
      ))}
    </ul>
  );
}

/** The newest rows, drawn exactly like the transactions lists; a double-click opens the row there. */
function RecentTransactions({ rows }: { rows: TxRow[] | undefined }) {
  const navigate = useNavigate();
  if (!rows) {
    return <RowSkeletons count={6} />;
  }
  return (
    <DataTable minWidth={TRANSACTIONS_MIN_WIDTH.withAccount} className="rounded-none border-0">
      <DataTableHeader className={TRANSACTIONS_GRID.withAccount} sticky={false}>
        <div>Account</div>
        <div>Date</div>
        <div>Payee</div>
        <div>Category</div>
        <div>Description</div>
        <div className="text-right">Outflow</div>
        <div className="text-right">Inflow</div>
      </DataTableHeader>
      {rows.map((row) => (
        <TransactionRow
          key={row.id}
          row={row}
          showAccountColumn
          style={{ height: `${ROW_HEIGHT}px` }}
          onEdit={() =>
            void navigate({
              to: '/accounts/$accountId',
              params: { accountId: row.accountId },
              search: { ...defaultSearch('all'), highlight: row.id },
            })
          }
        />
      ))}
    </DataTable>
  );
}

function RowSkeletons({ count }: { count: number }) {
  return (
    <div className="space-y-3 p-4">
      {Array.from({ length: count }).map((_, index) => (
        <Skeleton key={index} className="h-5 w-full" />
      ))}
    </div>
  );
}
