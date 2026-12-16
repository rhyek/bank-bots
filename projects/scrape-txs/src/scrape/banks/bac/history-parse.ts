// Parsing of BAC's "Histórico transaccional" pages: pure functions over what the page shows, so
// they are specced from fixtures without a browser. See the design:
// docs/superpowers/specs/2026-12-15-bank-tx-detail-design.md.

import dayjs from 'dayjs';
import customParseFormat from 'dayjs/plugin/customParseFormat.js';

dayjs.extend(customParseFormat);

/** One row of the history list, as the table shows it. */
export interface HistoryListRow {
  status: string;
  /** DD/MM/YYYY */
  date: string;
  reference: string;
  origin: string;
  destination: string;
  /** `1,300.00 USD` */
  amount: string;
}

export interface ParsedListRow {
  direction: 'out' | 'in';
  /** YYYY-MM-DD */
  date: string;
  reference: string;
  status: string;
  /** Unsigned cents. */
  cents: number;
  currency: string | null;
  /** The other side's holder name: the destination for `out`, the origin for `in`. */
  counterpartyName: string | null;
  raw: HistoryListRow;
}

/** `1,300.00 USD` → { cents: 130000, currency: 'USD' }; null when it is not an amount. */
export function parseAmount(text: string): { cents: number; currency: string | null } | null {
  const m = /^\s*([0-9][0-9,]*(?:\.\d{1,2})?)\s*([A-Z]{3})?\s*$/.exec(text.replace(/ /g, ' '));
  if (!m) {
    return null;
  }
  const cents = Math.round(Number(m[1]!.replace(/,/g, '')) * 100);
  return Number.isFinite(cents) ? { cents, currency: m[2] ?? null } : null;
}

/** `Enviada` → out, `Recibido`/`Recibida` → in; anything else is not a movement we understand. */
export function directionOf(status: string): 'out' | 'in' | null {
  const s = status.trim().toLowerCase();
  if (s.startsWith('enviad')) {
    return 'out';
  }
  if (s.startsWith('recibid')) {
    return 'in';
  }
  return null;
}

export function parseListRow(row: HistoryListRow): ParsedListRow | null {
  const direction = directionOf(row.status);
  const date = dayjs(row.date.trim(), 'DD/MM/YYYY', true);
  const amount = parseAmount(row.amount);
  const reference = row.reference.trim();
  if (!direction || !date.isValid() || !amount || !reference) {
    return null;
  }
  const counterparty = (direction === 'out' ? row.destination : row.origin).trim();
  return {
    direction,
    date: date.format('YYYY-MM-DD'),
    reference,
    status: row.status.trim(),
    cents: amount.cents,
    currency: amount.currency,
    counterpartyName: counterparty || null,
    raw: row,
  };
}

/** What a transfer's detail page says. */
export interface ParsedDetail {
  originBank: string | null;
  originAccount: string | null;
  originHolder: string | null;
  debit: { cents: number; currency: string | null } | null;
  exchangeRate: string | null;
  destinationBank: string | null;
  destinationAccount: string | null;
  destinationHolder: string | null;
  credit: { cents: number; currency: string | null } | null;
  memo: string | null;
  reference: string | null;
  transferType: string | null;
  status: string | null;
  /** ISO, with the America/Guatemala offset (BAC shows local time). */
  occurredAt: string | null;
  /** Every label/value pair, verbatim, in page order. */
  pairs: [string, string][];
}

const SECTION = /^CUENTA (ORIGEN|DESTINO)\s*(.*)$/i;
// A `Label:` line starts with a letter, so a value like `19/06/2026 18:07:02` is never one.
const LABEL = /^(\p{L}[^:]{0,59}):\s*(.*)$/u;

/** `904201043 CARLOS …` → account + holder (the account is the leading run without spaces). */
function splitAccount(value: string): { account: string | null; holder: string | null } {
  const m = /^\s*([A-Z]{0,2}[0-9][0-9A-Z-]*)\s*(.*)$/i.exec(value);
  if (!m) {
    return { account: null, holder: value.trim() || null };
  }
  return { account: m[1]!, holder: m[2]!.trim() || null };
}

/**
 * Parses the detail page from its visible text (`innerText`), which lays the page out as lines:
 * a `CUENTA ORIGEN <bank>` / `CUENTA DESTINO <bank>` heading, then `Label:` lines each followed by
 * its value on the next non-empty line.
 */
export function parseDetailText(text: string): ParsedDetail {
  const lines = text
    .split('\n')
    .map((l) => l.replace(/ /g, ' ').trim())
    .filter((l) => l.length > 0);
  const start = lines.findIndex((l) => /^Detalle de consulta de Transferencias/i.test(l));
  const body = start >= 0 ? lines.slice(start + 1) : lines;

  const out: ParsedDetail = {
    originBank: null,
    originAccount: null,
    originHolder: null,
    debit: null,
    exchangeRate: null,
    destinationBank: null,
    destinationAccount: null,
    destinationHolder: null,
    credit: null,
    memo: null,
    reference: null,
    transferType: null,
    status: null,
    occurredAt: null,
    pairs: [],
  };
  let section: 'origin' | 'destination' | null = null;
  for (let i = 0; i < body.length; i++) {
    const line = body[i]!;
    if (/^Todos los derechos reservados/i.test(line)) {
      break;
    }
    const heading = SECTION.exec(line);
    if (heading) {
      section = heading[1]!.toUpperCase() === 'ORIGEN' ? 'origin' : 'destination';
      const bank = heading[2]!.trim() || null;
      if (section === 'origin') {
        out.originBank = bank;
      } else {
        out.destinationBank = bank;
      }
      out.pairs.push([`CUENTA ${heading[1]!.toUpperCase()}`, bank ?? '']);
      continue;
    }
    const label = LABEL.exec(line);
    if (!label) {
      continue;
    }
    const key = label[1]!.trim();
    let value = label[2]!.trim();
    if (!value && i + 1 < body.length && !LABEL.test(body[i + 1]!) && !SECTION.test(body[i + 1]!)) {
      value = body[++i]!;
    }
    out.pairs.push([section ? `${section}.${key}` : key, value]);
    const k = key.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
    if (k === 'cuenta') {
      const { account, holder } = splitAccount(value);
      if (section === 'origin') {
        out.originAccount = account;
        out.originHolder = holder;
      } else if (section === 'destination') {
        out.destinationAccount = account;
        out.destinationHolder = holder;
      }
    } else if (k.startsWith('monto del debito')) {
      out.debit = parseAmount(value);
    } else if (k.startsWith('monto del credito')) {
      out.credit = parseAmount(value);
    } else if (k.startsWith('tipo de cambio')) {
      out.exchangeRate = value || null;
    } else if (k === 'descripcion') {
      out.memo = value || null;
    } else if (k === 'referencia') {
      out.reference = value || null;
    } else if (k.startsWith('tipo de transferencia')) {
      out.transferType = value || null;
    } else if (k === 'estado') {
      out.status = value || null;
    } else if (k === 'fecha') {
      const when = dayjs(value, ['DD/MM/YYYY HH:mm:ss', 'DD/MM/YYYY'], true);
      out.occurredAt = when.isValid() ? `${when.format('YYYY-MM-DDTHH:mm:ss')}-06:00` : null;
    }
  }
  return out;
}

/**
 * The page BAC shows for several checked rows at once: one detail block per transfer, each
 * starting at its `CUENTA ORIGEN` heading.
 */
export function parseDetailsText(text: string): ParsedDetail[] {
  const lines = text.split('\n');
  const starts = lines
    .map((l, i) => (/^\s*CUENTA ORIGEN\b/i.test(l) ? i : -1))
    .filter((i) => i >= 0);
  return starts
    .map((from, k) => lines.slice(from, starts[k + 1] ?? lines.length).join('\n'))
    .map(parseDetailText)
    .filter((d) => d.reference !== null);
}

/** The bank's answer for a range with no entries (also its answer for a range past its window). */
export const NO_ENTRIES_TEXT = /no se obtuvo detalle de transacciones/i;
