import { HistoryStop } from '../banks/bac/history';

/** Detail pages one batch may open on one bank site, all its logins together. */
export const DEFAULT_DETAIL_PAGES = 10;
/** Wall-clock limit for history work on one site, per batch. */
export const DEFAULT_HISTORY_MS = 8 * 60 * 1000;

/**
 * History work's allowance on one bank site for one batch. The site's logins run one after the
 * other, so what one login's history step spends (or the block it may provoke) is shared: once
 * stopped, no later login of the batch does history work. Statement scraping never consults it.
 */
export class HistoryBudget {
  private detailPagesLeft: number;
  /** The time limit of the current login's history step, set by `startSession`. The site's
   *  statements (and any retry backoff) run between two logins' history steps and must not eat
   *  their time, so the clock is per step; the page allowance and a stop are shared. */
  private deadline: number | null = null;
  private stoppedReason: string | null = null;

  constructor(
    detailPages = DEFAULT_DETAIL_PAGES,
    private readonly ms = DEFAULT_HISTORY_MS,
  ) {
    this.detailPagesLeft = detailPages;
  }

  /** A login's history step begins: its own time limit starts now. */
  startSession(now = Date.now()) {
    this.deadline = now + this.ms;
  }

  get stopped(): string | null {
    return this.stoppedReason;
  }

  stop(reason: string) {
    this.stoppedReason ??= reason;
  }

  /** Throws a `HistoryStop` when history work must end for the site. */
  check(now = Date.now()) {
    if (this.stoppedReason) {
      throw new HistoryStop(this.stoppedReason);
    }
    this.deadline ??= now + this.ms;
    if (now > this.deadline) {
      this.stop('the history time budget ran out');
      throw new HistoryStop(this.stoppedReason!);
    }
  }

  /** Takes one detail page from the allowance; false when none is left. */
  takeDetailPage(now = Date.now()): boolean {
    this.check(now);
    if (this.detailPagesLeft <= 0) {
      return false;
    }
    this.detailPagesLeft--;
    return true;
  }
}
