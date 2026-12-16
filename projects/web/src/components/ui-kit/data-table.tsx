import { PANEL, PANEL_HEADER } from '~/components/ui-kit/panel';
import { cn } from '~/lib/utils';

/**
 * The scrolling box every table in the app is drawn in, and the one place its sideways scrolling
 * is handled.
 *
 * `minWidth` is the sum of the columns' minimums (plus gaps and padding), in px. The content is
 * never narrower than that, so on a narrow screen the header, any group rows and the data rows are
 * all the same width and scroll sideways together. Without it each block-level row is as wide as
 * the visible area while the grid's columns keep going, and backgrounds and borders stop partway
 * across once you scroll.
 *
 * The content wrapper is `relative`, so a virtualized list can position its rows inside it.
 */
export function DataTable({
  minWidth,
  className,
  ref,
  children,
}: {
  minWidth?: number;
  /** Sizing of the scroll box: `min-h-0 flex-1` to fill a page, `max-h-…` in a dialog. */
  className?: string;
  ref?: React.Ref<HTMLDivElement>;
  children: React.ReactNode;
}) {
  return (
    <div ref={ref} className={cn(PANEL, 'overflow-auto', className)}>
      <div className="relative" style={minWidth ? { minWidth } : undefined}>
        {children}
      </div>
    </div>
  );
}

/** Height of a table's header row, in px. A virtualized list needs it as its scroll margin. */
export const DATA_TABLE_HEADER_HEIGHT = 40;

/**
 * A table's column-header row: one grid row that stays at the top while the rows scroll under it.
 * `className` carries the table's `grid-cols-[…]` template, the same one its rows use.
 */
export function DataTableHeader({
  className,
  sticky = true,
  children,
}: {
  className: string;
  /** False inside a panel that does not scroll vertically. */
  sticky?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div
      style={{ height: DATA_TABLE_HEADER_HEIGHT }}
      className={cn(
        PANEL_HEADER,
        'grid items-center gap-3',
        sticky && 'sticky top-0 z-10',
        className,
      )}
    >
      {children}
    </div>
  );
}
