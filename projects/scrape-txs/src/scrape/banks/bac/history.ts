// BAC "Histórico transaccional": who each transfer went to or came from. Runs inside the BAC
// login, after every account's statements were read, and never fails the statement scrape (the
// caller catches whatever this throws). Design:
// docs/superpowers/specs/2026-12-15-bank-tx-detail-design.md.

import { counterpartyAccountId, type DetailSource, detailEvidenceHash } from '@bank-bots/db';
import dayjs from 'dayjs';
import type { Page } from 'playwright';
import type { HistoryBudget } from '../../detail/history-budget';
import type { HistoryEntry, HistoryRead, HistoryState } from '../../detail/history-types';
import { type ScrapeLog, waitRandomMs } from '../utils';
import {
  type HistoryListRow,
  NO_ENTRIES_TEXT,
  type ParsedDetail,
  type ParsedListRow,
  parseDetailsText,
  parseDetailText,
  parseListRow,
} from './history-parse';

/** BAC keeps about six months; this is the earliest start date a read asks for. */
export const WINDOW_DAYS = 179;
/** Overlap with the last complete read: send dates precede posting dates by days. */
const OVERLAP_DAYS = 15;
/** "No entries" is trusted as a real empty answer only this far inside the window. */
const EMPTY_TRUST_MARGIN_DAYS = 30;

const LIST_PATH = '/ebac/module/transfer/showTransferQuery.go';
/** Rows checked for one combined detail page: BAC refuses more ("La cantidad maxima de detalles a seleccionar es de 10"). */
const COMBINED_MAX = 10;
const SOURCE_TYPE_LABEL: Record<DetailSource, string> = {
  'bac-transfers': 'Transferir',
  'bac-international-transfers': 'Transferencias Internacionales',
};

/** History work stopped for the whole site: a lost session, a block, the budget's deadline. */
export class HistoryStop extends Error {
  override name = 'HistoryStop';
}

export interface HistoryAccount {
  bankAccountId: string;
  number: string;
}

function key(bankAccountId: string, source: string) {
  return `${bankAccountId}|${source}`;
}

export function entryKey(e: {
  bankAccountId: string;
  source: string;
  reference: string;
  date: string;
  amountCents: number;
}) {
  return `${e.bankAccountId}|${e.source}|${e.reference}|${e.date}|${e.amountCents}`;
}

/** The range a read asks for, and the interval that may have aged out of the bank unseen. */
export function readRange(
  today: dayjs.Dayjs,
  lastCompleteDate: string | undefined,
  oldestPending: string | undefined,
): { start: dayjs.Dayjs; end: dayjs.Dayjs; gap: { from: string; to: string } | null } {
  const earliest = today.subtract(WINDOW_DAYS, 'day');
  let start = lastCompleteDate ? dayjs(lastCompleteDate).subtract(OVERLAP_DAYS, 'day') : earliest;
  if (oldestPending && dayjs(oldestPending).isBefore(start)) {
    start = dayjs(oldestPending);
  }
  let gap: { from: string; to: string } | null = null;
  if (start.isBefore(earliest)) {
    if (lastCompleteDate) {
      gap = {
        from: start.format('YYYY-MM-DD'),
        to: earliest.subtract(1, 'day').format('YYYY-MM-DD'),
      };
    }
    start = earliest;
  }
  return { start, end: today, gap };
}

async function assertSession(page: Page) {
  const url = page.url();
  if (/showLogin|logout|\/redir\//i.test(url)) {
    throw new HistoryStop(`BAC session lost (landed on ${new URL(url).pathname})`);
  }
  if (/showError|showSessionRestriction/i.test(url)) {
    // An unexpected page: stop all history work rather than keep poking at the site.
    throw new HistoryStop(`BAC showed an error page (${new URL(url).pathname})`);
  }
  const title = await page.title().catch(() => '');
  if (/access denied/i.test(title)) {
    throw new HistoryStop('BAC refused the request (Access Denied)');
  }
}

/**
 * Opens Histórico transaccional the way a person does: from the products page, through the menu's
 * link. Requesting its URL directly makes BAC redirect to its error page (seen 2026-12-15).
 */
async function openHistoryPage(page: Page, host: string) {
  await page.goto(`https://${host}/ebac/module/consolidatedQuery/consolidatedQuery.go`);
  await assertSession(page);
  await waitRandomMs();
  // The sidebar's entries are <a> without href inside <div>s whose click handlers navigate; the
  // "Consultar" section (`#divStepQuerySectionGuideTour`) is collapsed at first. The entry's label
  // arrives mis-encoded (`HistÃ³rico`), hence the pattern.
  const entry = page
    .locator('.side-submenu-text')
    .filter({ hasText: /Hist.{1,3}rico transaccional/ })
    .first();
  if (!(await entry.isVisible())) {
    await page.locator('#divStepQuerySectionGuideTour').click();
    await entry.waitFor({ state: 'visible', timeout: 10_000 });
    await waitRandomMs();
  }
  await Promise.all([page.waitForURL(`**${LIST_PATH}**`), entry.click()]);
  await page.waitForLoadState('load');
  await assertSession(page);
  await waitRandomMs();
}

/** Opens the history list for one account and type, runs the query, and reads every row. */
async function queryList(
  page: Page,
  host: string,
  account: HistoryAccount,
  source: DetailSource,
  start: dayjs.Dayjs,
  end: dayjs.Dayjs,
): Promise<{
  rows: HistoryListRow[];
  empty: boolean;
  ownAccounts: string[];
  notOffered?: boolean;
}> {
  await openHistoryPage(page, host);

  // The account selector reloads the page when it changes, and which types are offered depends on
  // the account: pick the account first.
  const productSelect = page.locator('select[name="productId"]');
  const options = await productSelect.locator('option').evaluateAll((els) =>
    els.map((el) => ({
      value: (el as HTMLOptionElement).value,
      text: (el.textContent ?? '').replace(/\s+/g, ' ').trim(),
      selected: (el as HTMLOptionElement).selected,
    })),
  );
  const ownAccounts = options
    .map((o) => /^[A-Z]{2}\s+([A-Z0-9]+)\s/.exec(o.text)?.[1])
    .filter((n): n is string => !!n);
  const option = options.find((o) => o.text.split(' ').includes(account.number));
  if (!option) {
    throw new Error(`history: account ${account.number} is not in the history's account list`);
  }
  if (!option.selected) {
    await Promise.all([page.waitForLoadState('load'), productSelect.selectOption(option.value)]);
    await page.waitForLoadState('load');
    await assertSession(page);
    await waitRandomMs();
  }

  // The type selector only changes where the query form posts (`changeFormAction`); it does not
  // load a page. A type the bank does not offer for this account is simply not read.
  const label = SOURCE_TYPE_LABEL[source];
  const types = await page.evaluate(() => {
    const select = document.querySelector<HTMLSelectElement>('select[name="transactionSelect"]');
    if (!select) {
      throw new Error('history: the type selector is not on the page');
    }
    return {
      offered: Array.from(select.options).map((o) => (o.textContent ?? '').trim()),
      current: select.selectedOptions[0]?.textContent?.trim() ?? null,
    };
  });
  if (!types.offered.includes(label)) {
    return { rows: [], empty: false, ownAccounts, notOffered: true };
  }
  if (types.current !== label) {
    await page.locator('select[name="transactionSelect"]').selectOption({ label });
    await page.waitForLoadState('load');
    await assertSession(page);
    await waitRandomMs();
  }

  await page.evaluate(
    ([s, e]) => {
      const startInput = document.querySelector<HTMLInputElement>('input[name="startDate"]');
      const endInput = document.querySelector<HTMLInputElement>('input[name="endDate"]');
      if (!startInput || !endInput) {
        throw new Error('history: date inputs not found');
      }
      startInput.value = s!;
      endInput.value = e!;
    },
    [start.format('DD/MM/YYYY'), end.format('DD/MM/YYYY')],
  );
  await waitRandomMs();
  await Promise.all([
    page.waitForLoadState('load'),
    page.getByRole('link', { name: 'Aceptar', exact: true }).first().click(),
  ]);
  await page.waitForLoadState('load');
  await assertSession(page);

  // A read counts only if the page shows what was asked for.
  const shown = await page.evaluate(() => ({
    account:
      document
        .querySelector<HTMLSelectElement>('select[name="productId"]')
        ?.selectedOptions[0]?.textContent?.replace(/\s+/g, ' ')
        .trim() ?? '',
    start: document.querySelector<HTMLInputElement>('input[name="startDate"]')?.value ?? '',
    end: document.querySelector<HTMLInputElement>('input[name="endDate"]')?.value ?? '',
    text: document.body.innerText,
  }));
  if (!shown.account.split(' ').includes(account.number)) {
    throw new Error(`history: the page shows account "${shown.account}", not ${account.number}`);
  }
  if (shown.start !== start.format('DD/MM/YYYY') || shown.end !== end.format('DD/MM/YYYY')) {
    throw new Error(`history: the page shows ${shown.start}–${shown.end}, not the requested range`);
  }
  if (/\b(siguiente|p[áa]gina \d+ de \d+)\b/i.test(shown.text)) {
    // Never seen; until it is, a paginated list is an incomplete read rather than a silent cut.
    throw new Error('history: the list appears to be paginated; pagination is not supported yet');
  }

  const rows = await page.evaluate(() =>
    Array.from(document.querySelectorAll('tr'))
      .map((tr) =>
        Array.from(tr.querySelectorAll('td')).map((td) =>
          (td.textContent ?? '').replace(/\s+/g, ' ').trim(),
        ),
      )
      .filter((cells) => cells.length >= 6 && /^\d{2}\/\d{2}\/\d{4}$/.test(cells[1] ?? ''))
      .map((cells) => ({
        status: cells[0]!,
        date: cells[1]!,
        reference: cells[2]!,
        origin: cells[3]!,
        destination: cells[4]!,
        amount: cells[5]!,
      })),
  );
  return { rows, empty: rows.length === 0 && NO_ENTRIES_TEXT.test(shown.text), ownAccounts };
}

/**
 * Checks the given rows on a freshly run list query and opens BAC's combined detail page for them
 * ("Consultar" at the foot of the list): one page load for several transfers. Returns the details
 * whose reference was asked for; the caller falls back to one page per row if this fails.
 */
async function readDetails(page: Page, references: string[]): Promise<ParsedDetail[]> {
  for (const reference of references) {
    const ref = reference.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const row = page
      .locator('tr')
      .filter({ has: page.locator(':scope > td', { hasText: new RegExp(`^\\s*${ref}\\s*$`) }) })
      .last();
    await row.locator('input[type="checkbox"]').check();
  }
  await waitRandomMs();
  await Promise.all([
    page.waitForURL(/Detail/i),
    page.getByRole('img', { name: 'Consultar' }).last().click(),
  ]);
  await page.waitForLoadState('load');
  await assertSession(page);
  const wanted = new Set(references);
  return parseDetailsText(await page.evaluate(() => document.body.innerText)).filter(
    (d) => d.reference !== null && wanted.has(d.reference),
  );
}

/** Opens one list row's detail page (from a freshly run list query) and parses it. */
async function readDetail(page: Page, reference: string): Promise<ParsedDetail> {
  // The innermost row whose own cell is exactly the reference (outer layout rows contain it too);
  // its amount is the link that opens the detail.
  const ref = reference.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const row = page
    .locator('tr')
    .filter({ has: page.locator(':scope > td', { hasText: new RegExp(`^\\s*${ref}\\s*$`) }) })
    .last();
  const amountLink = row
    .locator('a')
    .filter({ hasText: /\d\.\d{2}/ })
    .first();
  await Promise.all([page.waitForURL(/showTransferQueryDetails|Detail/i), amountLink.click()]);
  await page.waitForLoadState('load');
  await assertSession(page);
  const detail = parseDetailText(await page.evaluate(() => document.body.innerText));
  if (detail.reference !== reference) {
    throw new Error(
      `history: opened the detail of ${detail.reference ?? 'nothing'}, not ${reference}`,
    );
  }
  return detail;
}

function digits(s: string | null | undefined) {
  return (s ?? '').replace(/[\s-]/g, '').toUpperCase();
}

function toEntry(
  account: HistoryAccount,
  source: DetailSource,
  row: ParsedListRow,
  detail: ParsedDetail | null,
  loginCountry: string,
  ownUntracked: boolean,
): HistoryEntry {
  const amountCents = row.direction === 'out' ? -row.cents : row.cents;
  if (ownUntracked) {
    // The owner's own account that is not tracked: nothing about it is stored (only five accounts
    // may be in the database). The row exists so the entry is not fetched again every run.
    const evidence = {
      direction: row.direction,
      amountCents,
      counterpartyName: null,
      counterpartyBank: null,
      counterpartyAccountId: null,
      memo: null,
    };
    return {
      bankAccountId: account.bankAccountId,
      source,
      reference: row.reference,
      direction: row.direction,
      date: row.date,
      occurredAt: null,
      amountCents,
      status: 'own-untracked-account',
      transferType: null,
      counterpartyName: null,
      counterpartyBank: null,
      counterpartyAccountId: null,
      memo: null,
      counterpartyAccount: null,
      data: {},
      evidenceHash: detailEvidenceHash(evidence),
      detailFetched: true,
    };
  }
  const otherBank = detail
    ? row.direction === 'out'
      ? detail.destinationBank
      : detail.originBank
    : null;
  const otherAccount = detail
    ? row.direction === 'out'
      ? detail.destinationAccount
      : detail.originAccount
    : null;
  const accountIdValue = detail
    ? counterpartyAccountId(otherAccount, otherBank, loginCountry)
    : null;
  const evidence = {
    direction: row.direction,
    amountCents,
    counterpartyName: row.counterpartyName,
    counterpartyBank: otherBank,
    counterpartyAccountId: accountIdValue,
    memo: detail?.memo ?? null,
  };
  return {
    bankAccountId: account.bankAccountId,
    source,
    reference: row.reference,
    direction: row.direction,
    date: row.date,
    occurredAt: detail?.occurredAt ?? null,
    amountCents,
    status: row.status,
    transferType: detail?.transferType ?? null,
    counterpartyName: row.counterpartyName,
    counterpartyBank: otherBank,
    counterpartyAccount: otherAccount,
    counterpartyAccountId: accountIdValue,
    memo: detail?.memo ?? null,
    data: {
      list: row.raw,
      ...(detail
        ? { detail: Object.fromEntries(detail.pairs.map(([k, v], i) => [`${i}:${k}`, v])) }
        : {}),
      ...(row.currency ? { currency: row.currency } : {}),
    },
    evidenceHash: detailEvidenceHash(evidence),
    detailFetched: !!detail,
  };
}

export interface BacHistoryResult {
  entries: HistoryEntry[];
  reads: HistoryRead[];
  detailPagesRead: number;
  pending: number;
  gaps: { bankAccountId: string; source: string; from: string; to: string }[];
  errors: string[];
  /** Set when history work stopped for the whole site (lost session, block, deadline). */
  stopped: string | null;
}

/**
 * Reads the history of every account, per source. An error on one account/source is recorded and
 * the next one is tried; a `HistoryStop` (lost session, block, deadline) ends all history work.
 */
export async function scrapeBacHistory({
  page,
  host,
  accounts,
  sources,
  loginCountry,
  trackedNumbers,
  state,
  budget,
  log,
  today = dayjs().startOf('day'),
}: {
  page: Page;
  host: string;
  accounts: HistoryAccount[];
  sources: readonly DetailSource[];
  loginCountry: string;
  /** Every tracked account number (all banks), so an own tracked account is never dropped. */
  trackedNumbers: Set<string>;
  state: HistoryState;
  budget: HistoryBudget;
  log: ScrapeLog;
  today?: dayjs.Dayjs;
}): Promise<BacHistoryResult> {
  const result: BacHistoryResult = {
    entries: [],
    reads: [],
    detailPagesRead: 0,
    pending: 0,
    gaps: [],
    errors: [],
    stopped: null,
  };
  const trackedCompact = new Set([...trackedNumbers].map(digits));
  budget.startSession();
  try {
    await readAll();
  } catch (error) {
    if (!(error instanceof HistoryStop)) {
      throw error;
    }
    result.stopped = error.message;
    budget.stop(error.message);
    log.warn({ reason: error.message }, 'transfer history stopped');
  }
  return result;

  async function readAll() {
    for (const account of accounts) {
      for (const source of sources) {
        budget.check();
        const k = key(account.bankAccountId, source);
        const { start, end, gap } = readRange(
          today,
          state.lastCompleteDate.get(k),
          state.oldestPending.get(k),
        );
        if (gap) {
          result.gaps.push({ bankAccountId: account.bankAccountId, source, ...gap });
        }
        try {
          const list = await queryList(page, host, account, source, start, end);
          if (list.notOffered) {
            log.info(
              { account: account.number, source },
              'the bank offers no such history for this account',
            );
            continue;
          }
          const ownUntrackedCompact = new Set(
            list.ownAccounts.map(digits).filter((n) => !trackedCompact.has(n)),
          );
          const parsed = list.rows.map((r) => ({ raw: r, row: parseListRow(r) }));
          const unparsed = parsed.filter((p) => !p.row);
          if (unparsed.length > 0) {
            throw new Error(
              `history: ${unparsed.length} list row(s) could not be read, e.g. ${JSON.stringify(unparsed[0]!.raw)}`,
            );
          }
          const rows = parsed.map((p) => p.row!);
          // An empty answer is the bank's answer for a range past its window too, so it counts only
          // well inside the window — or on a first read, when there is no earlier coverage to protect.
          const emptyTrusted =
            rows.length > 0 ||
            (list.empty &&
              (!state.lastCompleteDate.has(k) ||
                start.isAfter(today.subtract(WINDOW_DAYS - EMPTY_TRUST_MARGIN_DAYS, 'day'))));
          log.info(
            {
              account: account.number,
              source,
              start: start.format('YYYY-MM-DD'),
              rows: rows.length,
            },
            'read the transfer history list',
          );

          // Detail pages: entries not yet detailed, oldest first, within the shared budget.
          const needDetail = rows
            .filter(
              (r) =>
                !state.detailed.has(
                  entryKey({
                    ...r,
                    bankAccountId: account.bankAccountId,
                    source,
                    amountCents: r.direction === 'out' ? -r.cents : r.cents,
                  }),
                ),
            )
            .sort((a, b) => a.date.localeCompare(b.date));
          const details = new Map<string, ParsedDetail>();
          try {
            // Through the combined detail page, COMBINED_MAX rows per page load, while the budget
            // allows; one page per row only for a chunk whose combined page failed. The budget counts
            // page loads. After any detail page the list is gone: run the same query again first.
            const key = (r: ParsedListRow) => r.reference + r.date + r.cents;
            let onList = true;
            const backToList = async () => {
              if (!onList) {
                await queryList(page, host, account, source, start, end);
                onList = true;
              }
            };
            for (let i = 0; i < needDetail.length; i += COMBINED_MAX) {
              const chunk = needDetail.slice(i, i + COMBINED_MAX);
              if (!budget.takeDetailPage()) {
                break;
              }
              await backToList();
              let combined: ParsedDetail[] = [];
              try {
                combined = await readDetails(
                  page,
                  chunk.map((r) => r.reference),
                );
              } catch (error) {
                if (error instanceof HistoryStop) {
                  throw error;
                }
                log.warn(
                  { reason: String(error) },
                  'combined transfer detail failed; reading one by one',
                );
              }
              onList = page.url().includes(LIST_PATH) && combined.length === 0;
              if (combined.length > 0) {
                result.detailPagesRead++;
              }
              for (const d of combined) {
                const row = chunk.find((r) => r.reference === d.reference);
                if (row) {
                  details.set(key(row), d);
                }
              }
              for (const row of chunk.filter((r) => !details.has(key(r)))) {
                if (!budget.takeDetailPage()) {
                  break;
                }
                await backToList();
                await waitRandomMs();
                details.set(key(row), await readDetail(page, row.reference));
                onList = false;
                result.detailPagesRead++;
              }
            }
          } catch (error) {
            if (error instanceof HistoryStop) {
              throw error;
            }
            // The list itself was read: keep its rows (list-only) and leave the rest for a later run.
            const message = `${account.number} ${source} detail: ${(error as Error).message}`;
            log.warn({ reason: message }, 'transfer detail page failed');
            result.errors.push(message);
          }

          for (const row of rows) {
            const detail = details.get(row.reference + row.date + row.cents) ?? null;
            const other = detail
              ? row.direction === 'out'
                ? detail.destinationAccount
                : detail.originAccount
              : null;
            const ownUntracked = !!other && ownUntrackedCompact.has(digits(other));
            const entry = toEntry(account, source, row, detail, loginCountry, ownUntracked);
            if (!entry.detailFetched && !state.detailed.has(entryKey(entry))) {
              result.pending++;
            }
            result.entries.push(entry);
          }
          result.reads.push({
            bankAccountId: account.bankAccountId,
            source,
            start: start.format('YYYY-MM-DD'),
            end: end.format('YYYY-MM-DD'),
            complete: emptyTrusted,
          });
        } catch (error) {
          if (error instanceof HistoryStop) {
            throw error;
          }
          const message = `${account.number} ${source}: ${(error as Error).message}`;
          log.warn({ reason: message }, 'transfer history read failed');
          result.errors.push(message);
        }
      }
    }
  }
}
