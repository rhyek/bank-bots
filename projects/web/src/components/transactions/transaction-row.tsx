import { Badge } from '~/components/ui/badge';
import { formatCents, formatDate } from '~/lib/format';
import { cn } from '~/lib/utils';
import type { TxRow } from '~/server/queries/transactions';
import { TRANSACTIONS_GRID } from './columns';

type TransactionRowProps = {
  row: TxRow;
  showAccountColumn: boolean;
  /** Absolute positioning + translateY, computed by the virtualizer in <Transactions/>. */
  style: React.CSSProperties;
  /** Arrived here from the spending page's drill-down — ring it so it's findable on a dense page. */
  highlighted?: boolean;
  /** Double-click opens the row editor, YNAB-style. */
  onEdit: () => void;
};

export function TransactionRow({
  row,
  showAccountColumn,
  style,
  highlighted,
  onEdit,
}: TransactionRowProps) {
  return (
    <div
      style={style}
      onDoubleClick={onEdit}
      className={cn(
        'grid cursor-default items-center gap-3 border-b px-3 text-sm hover:bg-muted/50',
        showAccountColumn ? TRANSACTIONS_GRID.withAccount : TRANSACTIONS_GRID.withoutAccount,
        highlighted && 'bg-primary/10 ring-1 ring-primary/50 ring-inset hover:bg-primary/15',
      )}
    >
      {showAccountColumn && (
        <div className="truncate text-muted-foreground" title={row.accountLabel}>
          {row.accountLabel}
        </div>
      )}
      <div className="tabular-nums text-muted-foreground">{formatDate(row.date)}</div>
      <PayeeCell row={row} />
      <CategoryCell row={row} />
      <div className="flex min-w-0 items-center gap-2">
        <span className="truncate" title={row.description}>
          {row.description}
        </span>
        {/* Hand-entered reconciliation rows aren't on any bank statement and the scraper never
            touches them — worth flagging inline so they don't read as a scraping artifact. */}
        {row.reconcile && (
          <Badge variant="outline" className="shrink-0">
            manual
          </Badge>
        )}
      </div>
      <div className="truncate text-right tabular-nums">
        {row.amountCents < 0 ? formatCents(-row.amountCents) : ''}
      </div>
      <div className="truncate text-right tabular-nums text-emerald-600 dark:text-emerald-400">
        {row.amountCents > 0 ? formatCents(row.amountCents) : ''}
      </div>
    </div>
  );
}

function PayeeCell({ row }: { row: TxRow }) {
  // Read-only: `tx-payees` marks a transfer between two tracked accounts; nothing here sets one.
  if (row.transferAccountLabel) {
    return (
      <div
        className="truncate text-muted-foreground"
        title={`Transfer: ${row.transferAccountLabel}`}
      >
        Transfer: {row.transferAccountLabel}
      </div>
    );
  }
  if (!row.payeeName) {
    return <div className="text-muted-foreground">—</div>;
  }
  return (
    <div className="truncate" title={row.payeeName}>
      {row.payeeName}
    </div>
  );
}

function CategoryCell({ row }: { row: TxRow }) {
  // Money moved between the owner's own accounts is neither income nor spending: it has no
  // category, and is not waiting for one.
  if (row.transferAccountLabel) {
    return <div />;
  }
  if (!row.categoryId) {
    // An uncategorized transaction is a to-do, not an error: a soft amber label, quiet enough to
    // sit on every row of the Unmatched page without drowning the descriptions.
    return (
      <div className="min-w-0">
        <Badge className="max-w-full truncate border-transparent bg-amber-500/15 font-normal text-amber-700 dark:text-amber-400">
          Needs a category
        </Badge>
      </div>
    );
  }
  // The category first, its group after and muted: when the column is narrow the group is what
  // gets cut. YNAB's bookkeeping group ("Internal Master Category") says nothing, so it is left out.
  const group = row.categoryGroupName === 'Internal Master Category' ? null : row.categoryGroupName;
  return (
    <div
      className="truncate"
      title={group ? `${group}: ${row.categoryName}` : (row.categoryName ?? '')}
    >
      {row.categoryName}
      {group && <span className="text-muted-foreground"> · {group}</span>}
    </div>
  );
}
