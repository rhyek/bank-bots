// Canonical identity of a bank account, so that what a bank PRINTS about the other side of a transfer
// can be compared with a tracked `bank_account` and with what other entries printed.
//
// An id is `<institution>:<country>:<number>`. A function here returns null whenever it cannot be
// sure: an unknown institution, a masked or partial number, a format never observed. Matching then
// simply does not happen — a false match is worse than none (a false transfer mark hides real
// spending; a false payee misfiles it).
//
// Every rule below rests on values seen on the banks' own pages. Add a rule only with a spec built
// from a real printed value (with invented digits of the same shape).

/** Institution slug from a printed bank name, or null when the name is not recognised. */
export function institutionOf(printedBank: string | null | undefined): string | null {
  if (!printedBank) {
    return null;
  }
  const name = printedBank
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toUpperCase()
    .replace(/[^A-Z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!name) {
    return null;
  }
  if (/\bCREDOMATIC\b|^BAC\b|\bBAC\b/.test(name)) {
    return 'bac';
  }
  if (/\bINDUSTRIAL\b/.test(name)) {
    return 'bi';
  }
  // Any other institution: its printed name, as a slug. Two spellings of one bank stay apart (no
  // match) rather than two banks being merged.
  return name
    .replace(/^BANCO (DE )?/, '')
    .toLowerCase()
    .replace(/ /g, '-');
}

/** Spaces and dashes removed; null when anything but letters and digits is left (masked: `****`). */
function compact(printed: string | null | undefined): string | null {
  if (!printed) {
    return null;
  }
  const value = printed.replace(/[\s-]+/g, '').toUpperCase();
  return /^[A-Z0-9]+$/.test(value) ? value : null;
}

// A BAC Costa Rica IBAN: CRkk 0102 0000 <9-digit domestic account> <check digit>. Seen on tracked
// accounts and in `BACSJO BCO 913765160` ↔ `CR08010200009137651608`.
const BAC_CR_IBAN = /^CR\d{2}0102(\d{4})(\d{9})(\d)$/;

/** The id of an account of a known institution, from how it is printed. */
export function accountId(
  institution: string,
  printed: string | null | undefined,
  country: string | null = null,
): string | null {
  const value = compact(printed);
  if (!value) {
    return null;
  }
  const iban = BAC_CR_IBAN.exec(value);
  if (institution === 'bac' && iban) {
    return `bac:cr:${iban[2]}`;
  }
  if (!/^\d+$/.test(value) || value.length < 6) {
    // Non-IBAN alphanumerics and short numbers are not trusted as identities.
    return null;
  }
  if (institution === 'bac') {
    // A bare BAC number says nothing about its country; only the caller can (the login's own
    // country, for a number BAC printed for one of that login's accounts).
    return country ? `bac:${country}:${value}` : null;
  }
  if (institution === 'bi') {
    // BAC's transfer detail prints a Banco Industrial account as `215` + its 10 digits (seen
    // 2026-12-15 on three transfers to a tracked BI account).
    const bacSpelling = /^215(\d{10})$/.exec(value);
    return `bi:gt:${bacSpelling ? bacSpelling[1] : value}`;
  }
  return `${institution}:${country ?? '?'}:${value}`;
}

/** The id of a tracked account (`bank_account`). */
export function trackedAccountId(bankKey: string, accountNumber: string): string | null {
  switch (bankKey) {
    case 'bacGt':
    case 'bacCr': {
      // The two BAC logins hold Guatemalan accounts (plain numbers) and Costa Rican ones (IBANs).
      const value = compact(accountNumber);
      if (value && BAC_CR_IBAN.test(value)) {
        return accountId('bac', value);
      }
      return accountId('bac', value, bankKey === 'bacGt' ? 'gt' : 'cr');
    }
    case 'bancoIndustrialGt':
      return accountId('bi', accountNumber);
    default:
      return null;
  }
}

/** The country of a BAC entity named in a printed bank (`BAC | HONDURAS`, `BAC SAN JOSÉ`). */
export function bacCountryOf(printedBank: string | null | undefined): string | null {
  const name = (printedBank ?? '').normalize('NFD').replace(/\p{M}/gu, '').toUpperCase();
  if (/HONDURAS/.test(name)) {
    return 'hn';
  }
  if (/SAN JOSE|COSTA RICA/.test(name)) {
    return 'cr';
  }
  if (/GUATEMALA/.test(name)) {
    return 'gt';
  }
  if (/EL SALVADOR/.test(name)) {
    return 'sv';
  }
  if (/NICARAGUA/.test(name)) {
    return 'ni';
  }
  if (/PANAMA/.test(name)) {
    return 'pa';
  }
  return null;
}

// Any Costa Rican IBAN: CRkk 0 <3-digit bank code> <14 digits>. The bank code identifies the
// institution whatever the page prints as its name (an incoming SINPE transfer printed "CR01").
const CR_IBAN = /^CR\d{2}(0\d{3})(\d{14})$/;

/**
 * The id of the account on the other side of a history entry, from the printed bank and number.
 * `loginCountry` is the country of the BAC login that printed it, used only for a bare BAC number
 * whose printed bank names no country (`BAC | CREDOMATIC`).
 */
export function counterpartyAccountId(
  printedAccount: string | null | undefined,
  printedBank: string | null | undefined,
  loginCountry: string | null = null,
): string | null {
  const value = compact(printedAccount);
  const iban = value ? CR_IBAN.exec(value) : null;
  if (value && iban) {
    return iban[1] === '0102' ? accountId('bac', value) : `cr${iban[1]}:cr:${value}`;
  }
  const institution = institutionOf(printedBank);
  if (!institution) {
    return null;
  }
  if (institution === 'bac') {
    return accountId('bac', printedAccount, bacCountryOf(printedBank) ?? loginCountry);
  }
  return accountId(institution, printedAccount);
}
