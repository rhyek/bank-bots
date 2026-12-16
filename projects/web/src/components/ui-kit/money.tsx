import { formatCents } from '~/lib/format';
import { cn } from '~/lib/utils';

/**
 * A signed amount, the way every page shows one: tabular figures, money coming in in green, money
 * going out in the text colour with its minus sign. The transactions list is the one exception — it
 * splits the two into Outflow and Inflow columns, like a bank statement.
 */
export function Money({
  cents,
  balance,
  className,
}: {
  cents: number;
  /** A balance is a standing amount, not money coming in: never coloured. */
  balance?: boolean;
  className?: string;
}) {
  return (
    <span
      className={cn(
        'tabular-nums',
        !balance && cents > 0 && 'text-emerald-600 dark:text-emerald-400',
        className,
      )}
    >
      {formatCents(cents)}
    </span>
  );
}
