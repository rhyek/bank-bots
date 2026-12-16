import { Skeleton } from '~/components/ui/skeleton';
import { cn } from '~/lib/utils';

const CARD = 'rounded-md border p-4 text-left';
const INTERACTIVE =
  'transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none';

/**
 * One headline figure: a small uppercase label over a large value. The Overview and Spending pages
 * build their summary rows from these, so the two read as the same thing.
 *
 * `children` is the value (a `<Money>` or a count); leave it undefined while loading. `as` renders
 * the card as whatever makes it clickable — a `<button>` or a router `<Link>` — or a plain `<div>`.
 */
export function StatCard({
  label,
  hint,
  children,
  valueClassName,
  render,
}: {
  label: string;
  /** A muted line under the value: the month a figure is for, what a count counts. */
  hint?: string;
  children: React.ReactNode | undefined;
  valueClassName?: string;
  /** Wraps the card's content in an interactive element, given the classes to put on it. */
  render?: (className: string, content: React.ReactNode) => React.ReactNode;
}) {
  const content = (
    <>
      <div className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
        {label}
      </div>
      {children === undefined ? (
        <Skeleton className="mt-1 h-7 w-28" />
      ) : (
        <div className={cn('text-2xl tabular-nums', valueClassName)}>{children}</div>
      )}
      {hint && <div className="mt-0.5 text-xs text-muted-foreground">{hint}</div>}
    </>
  );
  return render ? render(cn(CARD, INTERACTIVE), content) : <div className={CARD}>{content}</div>;
}
