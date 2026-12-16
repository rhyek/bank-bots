import { Money } from '~/components/ui-kit/money';
import { StatCard } from '~/components/ui-kit/stat-card';
import type { MonthSummary, SpendingBucket } from '~/server/queries/spending';

/**
 * The month's three figures. Each opens the drill-down for the transactions behind it.
 *
 * "Left over" is inflow − outflow rather than a running balance: it is the figure that stays
 * comparable month to month, and it reproduces what the owner's YNAB budget tracked in its Savings
 * category ($4,623.04 assigned in January 2026 against $4,626.18 net here).
 */
export function SummaryHeader({
  summary,
  onDrill,
}: {
  summary: MonthSummary | undefined;
  onDrill: (bucket: SpendingBucket, title: string) => void;
}) {
  const figure = (
    label: string,
    cents: number | undefined,
    bucket: SpendingBucket,
    title: string,
  ) => (
    <StatCard
      label={label}
      valueClassName={label === 'Left over' ? 'font-semibold' : undefined}
      render={(className, content) => (
        <button type="button" className={className} onClick={() => onDrill(bucket, title)}>
          {content}
        </button>
      )}
    >
      {cents === undefined ? undefined : (
        <Money
          cents={cents}
          className={cents < 0 && label === 'Left over' ? 'text-destructive' : ''}
        />
      )}
    </StatCard>
  );

  return (
    <div className="grid gap-3 sm:grid-cols-3">
      {figure('Inflow', summary?.inflowCents, { kind: 'inflow' }, 'Inflow')}
      {figure('Outflow', summary && -summary.outflowCents, { kind: 'outflow' }, 'Outflow')}
      {figure('Left over', summary?.netCents, { kind: 'all' }, 'All transactions')}
    </div>
  );
}
