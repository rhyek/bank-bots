import assert from 'node:assert/strict';
import { test } from 'node:test';
import { counterpartyAccountId } from '@bank-bots/db';
import {
  OWN_ACH_CREDIT_PREFIX,
  findTransfer,
  type TrackedAccount,
  type TransferContext,
  type TransferDetail,
  type TransferTx,
} from '~/payee-resolver/transfer-rules';

// The detail-based transfer rules, from the shapes of real rows with INVENTED account numbers and
// amounts. A BAC history entry names the other side's bank and account; the scraper stores the
// canonical id `counterpartyAccountId` makes of it, which is what is compared here.

const BAC_GT: TrackedAccount = { id: 'acct-bac-gt', bankKey: 'bacGt', accountNumber: '900000001' };
// A BAC Costa Rica IBAN: CRkk 0102 0000 <9-digit account> <check digit>.
const BAC_CR: TrackedAccount = {
  id: 'acct-bac-cr',
  bankKey: 'bacCr',
  accountNumber: 'CR00010200009000000027',
};
const BI_CHECKING: TrackedAccount = {
  id: 'acct-bi',
  bankKey: 'bancoIndustrialGt',
  accountNumber: '3250000001',
};
const BI_SAVINGS: TrackedAccount = {
  id: 'acct-bi-savings',
  bankKey: 'bancoIndustrialGt',
  accountNumber: '3300007',
};

// How the BAC detail page prints each side, turned into the id the scraper stores.
const NAMES_BAC_CR = counterpartyAccountId('CR00010200009000000027', 'BAC Credomatic', 'gt');
const NAMES_BAC_GT = counterpartyAccountId('900000001', 'BAC Credomatic', 'gt');
const NAMES_BI = counterpartyAccountId('3250000001', 'Banco Industrial', 'gt');
const NAMES_STRANGER = counterpartyAccountId('977000123', 'Banco Industrial', 'gt');
const OWN_ACH = `${OWN_ACH_CREDIT_PREFIX}LEZ NAZAR`;

let seq = 0;
function row(account: TrackedAccount, description: string, over: Partial<TransferTx> = {}) {
  return {
    id: `tx-${++seq}`,
    bankAccountId: account.id,
    date: '2026-06-22',
    docNo: '900000101',
    description,
    amountCents: -130000,
    ...over,
  } satisfies TransferTx;
}

function context(
  rows: TransferTx[],
  details: Record<string, TransferDetail> = {},
): TransferContext {
  return {
    accounts: [BAC_GT, BAC_CR, BI_CHECKING, BI_SAVINGS],
    rowsOn: (accountId, date) =>
      rows.filter((r) => r.bankAccountId === accountId && r.date === date),
    rowsBetween: (accountId, from, to) =>
      rows.filter((r) => r.bankAccountId === accountId && r.date >= from && r.date <= to),
    detailOf: (txId) => details[txId] ?? null,
  };
}

/** A sent transfer's detail: listed on the 19th, posted on the statement on the 22nd. */
const sent = (counterparty: string | null, over: Partial<TransferDetail> = {}): TransferDetail => ({
  direction: 'out',
  date: '2026-06-19',
  reference: '900000101',
  counterpartyAccountId: counterparty,
  ...over,
});

test('the identities the specs rely on are what the scraper would store', () => {
  assert.equal(NAMES_BAC_CR, 'bac:cr:900000002');
  assert.equal(NAMES_BAC_GT, 'bac:gt:900000001');
  assert.equal(NAMES_BI, 'bi:gt:3250000001');
});

// ---- bank-detail-names-tracked-account ----

test('BAC to BAC: a detail naming a tracked account is a transfer, paired by the same reference', () => {
  const out = row(BAC_GT, 'TF:ACH PERSONAS 900000101');
  const inbound = row(BAC_CR, 'TEF DE: 900000101', { amountCents: 130000, date: '2026-06-23' });

  assert.deepEqual(findTransfer(out, context([out, inbound], { [out.id]: sent(NAMES_BAC_CR) })), {
    rule: 'bank-detail-names-tracked-account',
    otherAccountId: BAC_CR.id,
    partnerTxId: inbound.id,
  });
});

test('the receiving side, which names nobody, is found through the sender detail', () => {
  const out = row(BAC_GT, 'TF:ACH PERSONAS 900000101');
  const inbound = row(BAC_CR, 'TEF DE: 900000101', { amountCents: 130000, date: '2026-06-23' });

  assert.deepEqual(
    findTransfer(inbound, context([out, inbound], { [out.id]: sent(NAMES_BAC_CR) })),
    {
      rule: 'bank-detail-names-tracked-account',
      otherAccountId: BAC_GT.id,
      partnerTxId: out.id,
    },
  );
});

test('a partner with another reference is paired when its own detail names this account back', () => {
  const out = row(BAC_GT, 'TEF A : 960000105', { docNo: '400000103' });
  const inbound = row(BAC_CR, 'TEF DE: 400000104', {
    amountCents: 130000,
    docNo: '400000104',
    date: '2026-06-22',
  });
  const details = {
    [out.id]: sent(NAMES_BAC_CR, { reference: '400000103' }),
    [inbound.id]: sent(NAMES_BAC_GT, { direction: 'in', reference: '400000104' }),
  };

  assert.equal(findTransfer(out, context([out, inbound], details))?.partnerTxId, inbound.id);
});

test('without the same reference or a detail naming it back, an opposite amount is no partner', () => {
  const out = row(BAC_GT, 'TF:ACH PERSONAS 900000101');
  const unrelated = row(BAC_CR, 'DEPOSITO', {
    amountCents: 130000,
    docNo: '1',
    date: '2026-06-20',
  });

  const found = findTransfer(out, context([out, unrelated], { [out.id]: sent(NAMES_BAC_CR) }));
  assert.equal(found?.otherAccountId, BAC_CR.id, 'the proven side is still marked');
  assert.equal(found?.partnerTxId, null);
  assert.equal(
    findTransfer(unrelated, context([out, unrelated], { [out.id]: sent(NAMES_BAC_CR) })),
    null,
  );
});

test('two rows that could each be the partner leave the transfer unpaired', () => {
  const out = row(BAC_GT, 'TF:ACH PERSONAS 900000101');
  const a = row(BAC_CR, 'TEF DE: 900000101', { amountCents: 130000, date: '2026-06-20' });
  const b = row(BAC_CR, 'TEF DE: 900000101', { amountCents: 130000, date: '2026-06-24' });
  const ctx = context([out, a, b], { [out.id]: sent(NAMES_BAC_CR) });

  assert.equal(findTransfer(out, ctx)?.partnerTxId, null);
  assert.equal(findTransfer(a, ctx), null, 'nor is either receiving row marked from its side');
});

test('a partner posted outside the join window is not the partner', () => {
  const out = row(BAC_GT, 'TF:ACH PERSONAS 900000101');
  const late = row(BAC_CR, 'TEF DE: 900000101', { amountCents: 130000, date: '2026-06-30' });
  const early = row(BAC_CR, 'TEF DE: 900000101', { amountCents: 130000, date: '2026-06-18' });

  const ctx = context([out, late, early], { [out.id]: sent(NAMES_BAC_CR) });
  assert.equal(findTransfer(out, ctx)?.partnerTxId, null);
});

test('a detail naming an account that is not tracked is not a transfer', () => {
  const out = row(BAC_GT, 'TF:ACH PERSONAS 900000101');
  assert.equal(findTransfer(out, context([out], { [out.id]: sent(NAMES_STRANGER) })), null);
});

test('a detail with no account identity (list only, or not understood) is not a transfer', () => {
  const out = row(BAC_GT, 'TF:ACH PERSONAS 900000101');
  assert.equal(findTransfer(out, context([out], { [out.id]: sent(null) })), null);
});

test('a detail naming its own account is not a transfer', () => {
  const out = row(BAC_GT, 'TF:ACH PERSONAS 900000101');
  assert.equal(findTransfer(out, context([out], { [out.id]: sent(NAMES_BAC_GT) })), null);
});

// ---- bac-to-bi-own-ach (owner decision 1) ----

/** A BAC -> BI transfer: sent on the 19th, posted at BAC on the 22nd, at BI on `biDate`. */
function bacToBi(biDate: string, biOver: Partial<TransferTx> = {}) {
  const out = row(BAC_GT, 'TF:ACH PERSONAS 900000102', {
    docNo: '900000102',
    amountCents: -250000,
  });
  const credit = row(BI_CHECKING, OWN_ACH, {
    docNo: '7710001',
    date: biDate,
    amountCents: 250000,
    ...biOver,
  });
  return { out, credit, details: { [out.id]: sent(NAMES_BI, { reference: '900000102' }) } };
}

test('BAC to BI: paired with the one ACH credit from the owner, posted 0-3 days after sending', () => {
  for (const biDate of ['2026-06-19', '2026-06-22']) {
    const { out, credit, details } = bacToBi(biDate);
    assert.deepEqual(findTransfer(out, context([out, credit], details)), {
      rule: 'bac-to-bi-own-ach',
      otherAccountId: BI_CHECKING.id,
      partnerTxId: credit.id,
    });
  }
});

test('BAC to BI: the BI side, scraped later, finds the BAC transfer itself', () => {
  const { out, credit, details } = bacToBi('2026-06-21');
  assert.deepEqual(findTransfer(credit, context([out, credit], details)), {
    rule: 'bac-to-bi-own-ach',
    otherAccountId: BAC_GT.id,
    partnerTxId: out.id,
  });
});

test('BAC to BI: a credit posted 4 days after sending is out of the window; only BAC is marked', () => {
  const { out, credit, details } = bacToBi('2026-06-23');
  const ctx = context([out, credit], details);
  assert.deepEqual(findTransfer(out, ctx), {
    rule: 'bac-to-bi-own-ach',
    otherAccountId: BI_CHECKING.id,
    partnerTxId: null,
  });
  assert.equal(findTransfer(credit, ctx), null);
});

test('BAC to BI: a credit from somebody else, or of another amount, is not the other side', () => {
  for (const over of [
    { description: 'ACH MARIA EJEMPLO LOPEZ' },
    { amountCents: 249999 },
    { description: 'BI-APP TRANSF DE CTA GT 3300007' },
  ]) {
    const { out, credit, details } = bacToBi('2026-06-20', over);
    assert.equal(findTransfer(out, context([out, credit], details))?.partnerTxId, null);
  }
});

test('BAC to BI: two credits that fit leave it unpaired (ambiguous)', () => {
  const { out, credit, details } = bacToBi('2026-06-20');
  const second = row(BI_CHECKING, OWN_ACH, { date: '2026-06-21', amountCents: 250000 });
  const ctx = context([out, credit, second], details);
  assert.equal(findTransfer(out, ctx)?.partnerTxId, null);
  assert.equal(findTransfer(credit, ctx), null);
  assert.equal(findTransfer(second, ctx), null);
});

test('BAC to BI: two BAC transfers that could claim one credit pair neither', () => {
  const { out, credit, details } = bacToBi('2026-06-20');
  const twin = row(BAC_CR, 'TEF A : 960000105', { docNo: '400000103', amountCents: -250000 });
  const ctx = context([out, twin, credit], {
    ...details,
    [twin.id]: sent(NAMES_BI, { reference: '400000103', date: '2026-06-18' }),
  });
  assert.equal(findTransfer(out, ctx)?.partnerTxId, null);
  assert.equal(findTransfer(twin, ctx)?.partnerTxId, null);
  assert.equal(findTransfer(credit, ctx), null);
});

test('BAC to BI: an own-name ACH credit with no BAC transfer naming the account is no transfer', () => {
  const credit = row(BI_CHECKING, OWN_ACH, { amountCents: 250000 });
  assert.equal(findTransfer(credit, context([credit])), null);
});

test('BAC to BI: a detail naming the BI account the money came FROM is not this rule', () => {
  const inbound = row(BAC_GT, 'TEF DE: 900000102', { amountCents: 250000 });
  const found = findTransfer(
    inbound,
    context([inbound], { [inbound.id]: sent(NAMES_BI, { direction: 'in' }) }),
  );
  assert.equal(found?.rule, 'bank-detail-names-tracked-account');
  assert.equal(found?.otherAccountId, BI_CHECKING.id);
});
