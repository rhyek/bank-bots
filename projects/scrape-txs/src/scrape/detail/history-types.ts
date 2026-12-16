import type { DetailSource } from '@bank-bots/db';

/** One history entry, ready for `bank_tx_detail`. */
export interface HistoryEntry {
  bankAccountId: string;
  source: DetailSource;
  reference: string;
  direction: 'out' | 'in';
  date: string;
  occurredAt: string | null;
  amountCents: number;
  status: string | null;
  transferType: string | null;
  counterpartyName: string | null;
  counterpartyBank: string | null;
  counterpartyAccount: string | null;
  counterpartyAccountId: string | null;
  memo: string | null;
  data: Record<string, unknown>;
  evidenceHash: string;
  /** Whether this read opened the entry's detail page. */
  detailFetched: boolean;
}

/** One list query: the range it covered, and whether it may advance the coverage. */
export interface HistoryRead {
  bankAccountId: string;
  source: DetailSource;
  start: string;
  end: string;
  complete: boolean;
}

/** What is already stored, so a read knows its range and which entries still need a detail page. */
export interface HistoryState {
  /** `<bankAccountId>|<source>` → last complete read's end date. */
  lastCompleteDate: Map<string, string>;
  /** `<bankAccountId>|<source>` → date of the oldest entry still waiting for its detail page. */
  oldestPending: Map<string, string>;
  /** Entry keys (see `entryKey`) whose detail page was already read. */
  detailed: Set<string>;
}

/** What the history step of one run produced, for persistence and the run's result. */
export interface HistoryOutcome {
  entries: HistoryEntry[];
  reads: HistoryRead[];
  detailPagesRead: number;
  pending: number;
  gaps: { bankAccountId: string; source: string; from: string; to: string }[];
  /** Per account/source failures, a site-wide stop, or a throw from the step itself. */
  errors: string[];
}
