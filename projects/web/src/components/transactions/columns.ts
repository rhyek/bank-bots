/**
 * The transactions list is a CSS grid, not a <table>. Virtualized rows are absolutely positioned,
 * which native table layout cannot express — and every column here is fixed or bounded, so the grid
 * gives identical alignment without a row model.
 */
export const TRANSACTIONS_GRID = {
  withAccount:
    'grid-cols-[minmax(110px,140px)_110px_minmax(140px,1fr)_minmax(160px,1fr)_minmax(180px,2fr)_120px_120px]',
  withoutAccount:
    'grid-cols-[110px_minmax(140px,1fr)_minmax(160px,1fr)_minmax(180px,2fr)_120px_120px]',
} as const;

/** Fixed row height, in px. The virtualizer needs this to estimate offsets. */
export const ROW_HEIGHT = 44;

/**
 * Sum of every column's minimum plus the gaps between them and the row's padding, in px: the
 * table's `minWidth` (see `DataTable`). Leaving the gaps and padding out makes the rows narrower
 * than their own columns. Without it a
 * narrow viewport lets the header's background stop at the container edge while the columns keep
 * going, so the sticky header visibly detaches from the rows once you scroll right.
 */
export const TRANSACTIONS_MIN_WIDTH = {
  // columns 940 + six 12px gaps + 24px of padding
  withAccount: 1036,
  // columns 830 + five 12px gaps + 24px of padding
  withoutAccount: 914,
} as const;
