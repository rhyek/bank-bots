import { db, desc, eq, scrapeRun } from '@bank-bots/db';

export type BankFreshness = {
  bankKey: string;
  /** When the bank's most recent real (not dry-run) scrape succeeded. Null: none on record. */
  lastSuccessAt: string | null;
  /** The most recent real run, whatever its outcome. */
  lastRunStatus: 'running' | 'succeeded' | 'failed';
  lastRunAt: string;
  /** The failure message when the most recent run failed. */
  lastError: string | null;
};

/**
 * How fresh each bank's data is: the overview's "updated … ago" line and its stale warning.
 *
 * Read from `scrape_run`, newest first; dry runs are left out because they write no transactions.
 * 200 rows is weeks of runs for three banks, far more than needed to find each bank's last success.
 */
export async function bankFreshnessQuery(): Promise<BankFreshness[]> {
  const runs = await db
    .select({
      bankKey: scrapeRun.bankKey,
      status: scrapeRun.status,
      startedAt: scrapeRun.startedAt,
      finishedAt: scrapeRun.finishedAt,
      error: scrapeRun.error,
    })
    .from(scrapeRun)
    .where(eq(scrapeRun.dryRun, false))
    .orderBy(desc(scrapeRun.startedAt))
    .limit(200);

  const byBank = new Map<string, BankFreshness>();
  for (const run of runs) {
    let entry = byBank.get(run.bankKey);
    if (!entry) {
      entry = {
        bankKey: run.bankKey,
        lastSuccessAt: null,
        lastRunStatus: run.status as BankFreshness['lastRunStatus'],
        lastRunAt: run.startedAt.toISOString(),
        lastError:
          run.status === 'failed'
            ? ((run.error as { message?: string } | null)?.message ?? 'failed')
            : null,
      };
      byBank.set(run.bankKey, entry);
    }
    if (entry.lastSuccessAt === null && run.status === 'succeeded') {
      entry.lastSuccessAt = (run.finishedAt ?? run.startedAt).toISOString();
    }
  }
  return [...byBank.values()].sort((a, b) => a.bankKey.localeCompare(b.bankKey));
}
