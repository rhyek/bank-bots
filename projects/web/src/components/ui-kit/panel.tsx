import { cn } from '~/lib/utils';

/** The bordered, scrolling box every table and list in the app sits in. */
export const PANEL = 'rounded-md border';

/** A table's sticky column-header row, and the title row of a panel: the same strip everywhere. */
export const PANEL_HEADER =
  'border-b bg-background px-3 text-xs font-medium tracking-wide text-muted-foreground uppercase';

/** One row of a list inside a panel. */
export const PANEL_ROW = 'border-b px-3 text-sm last:border-b-0';

/** A titled panel: the header strip (title left, an optional action right) over its content. */
export function Panel({
  title,
  action,
  className,
  children,
}: {
  title: string;
  action?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <section className={cn(PANEL, 'overflow-hidden', className)}>
      <div className={cn(PANEL_HEADER, 'flex h-10 items-center justify-between gap-3')}>
        <h2>{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}
