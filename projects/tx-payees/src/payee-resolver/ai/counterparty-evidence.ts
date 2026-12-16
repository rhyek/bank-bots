import type { TxDetail } from '~/payee-resolver/tx-detail';

// What an agent may be told about the other side of a transfer, from its joined bank detail.
//
// Owner decision 3: third-party account numbers and names are stored, but account numbers never
// reach an agent. So the block below carries the counterparty's name, bank, the transfer type and
// the owner's own note, never `counterparty_account` or its id, and any run of six or more digits
// anywhere in it (a number typed into the note, a number inside a name) is masked.

const LONG_NUMBER = /\d{6,}/g;

/** Masks every run of six or more digits. */
export function maskLongNumbers(text: string): string {
  return text.replace(LONG_NUMBER, '[number withheld]');
}

/**
 * Words that mark a business, an institution or an organisation, rather than a person, in how
 * Central American banks print a holder's name. Matched as whole words on the name with accents
 * stripped and upper-cased.
 */
const BUSINESS_MARKERS = [
  // legal forms
  'S A',
  'SA',
  'S R L',
  'SRL',
  'LTDA',
  'LIMITADA',
  'CIA',
  'COMPANIA',
  'CORP',
  'CORPORACION',
  'INC',
  'LLC',
  'LTD',
  'SOCIEDAD',
  'ANONIMA',
  'EMPRESA',
  'GRUPO',
  'HOLDING',
  // institutions
  'BANCO',
  'BANK',
  'FINANCIERA',
  'COOPERATIVA',
  'ASOCIACION',
  'FUNDACION',
  'MUNICIPALIDAD',
  'MINISTERIO',
  'SUPERINTENDENCIA',
  'INSTITUTO',
  'COLEGIO',
  'ESCUELA',
  'UNIVERSIDAD',
  'IGLESIA',
  'CONDOMINIO',
  'RESIDENCIAL',
  'HOSPITAL',
  'CLINICA',
  'SANATORIO',
  'LABORATORIO',
  'FARMACIA',
  // trades
  'SERVICIOS',
  'COMERCIAL',
  'COMERCIALIZADORA',
  'DISTRIBUIDORA',
  'INVERSIONES',
  'INMOBILIARIA',
  'CONSTRUCTORA',
  'SEGUROS',
  'ASEGURADORA',
  'TRANSPORTES',
  'IMPORTADORA',
  'EXPORTADORA',
  'INDUSTRIAS',
  'RESTAURANTE',
  'HOTEL',
  'TIENDA',
  'ALMACEN',
  'AGENCIA',
  'CONSULTORES',
  'TECNOLOGIA',
  'TELECOMUNICACIONES',
];

function normalized(name: string): string {
  return ` ${name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim()} `;
}

/**
 * Does this holder name look like a private individual?
 *
 * The heuristic, deliberately one-sided: a name is a private individual unless it carries a word
 * that marks a business or institution (BUSINESS_MARKERS: a legal form such as "S.A." or "LTDA", or
 * a word such as "BANCO", "SERVICIOS", "CONDOMINIO"). Erring towards "person" only costs a web
 * search and a payee location; erring the other way would put a private person's name into a web
 * search. No name at all is not flagged: there is nothing to search for.
 */
export function looksLikePrivateIndividual(name: string | null | undefined): boolean {
  if (!name?.trim()) {
    return false;
  }
  const n = normalized(name);
  return !BUSINESS_MARKERS.some((marker) => n.includes(` ${marker} `));
}

/** The detail's counterparty is a private individual (see looksLikePrivateIndividual). */
export function isPrivateCounterparty(detail: TxDetail | null | undefined): boolean {
  return detail != null && looksLikePrivateIndividual(detail.counterpartyName);
}

/**
 * The block appended to an agent's prompt for a transaction with a joined detail. Never carries an
 * account number; every long digit run is masked.
 */
export function describeCounterparty(detail: TxDetail): string {
  const person = looksLikePrivateIndividual(detail.counterpartyName);
  const lines = [
    "The bank's own record of this transfer (account numbers withheld):",
    `  direction: ${detail.direction === 'in' ? 'received from the counterparty' : 'sent to the counterparty'}`,
    detail.counterpartyName
      ? `  counterparty: "${maskLongNumbers(detail.counterpartyName.trim())}"`
      : '  counterparty: not shown',
    detail.counterpartyBank
      ? `  counterparty's bank: ${maskLongNumbers(detail.counterpartyBank.trim())}`
      : null,
    detail.transferType ? `  transfer type: ${maskLongNumbers(detail.transferType.trim())}` : null,
    detail.memo?.trim()
      ? `  the owner's note on the transfer: "${maskLongNumbers(detail.memo.trim())}"`
      : "  the owner's note on the transfer: none",
    person
      ? '  This counterparty looks like a PRIVATE INDIVIDUAL. Do not search the web for them: a ' +
        'search cannot say who a person is to the owner, and their name must not leave this system.'
      : null,
  ];
  return lines.filter((l): l is string => l !== null).join('\n');
}
