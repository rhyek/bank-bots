import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { counterpartyAccountId, institutionOf, trackedAccountId } from './account-identity';
import { detailEvidenceHash, detailMatchesTx, joinDetails } from './detail-join';

// Every number here is invented, in the shape the banks print.

const detail = {
  id: 'd1',
  bankAccountId: 'acc',
  source: 'bac-transfers',
  reference: '900111222',
  date: '2026-06-19',
  amountCents: -130000,
};
const tx = {
  id: 't1',
  bankAccountId: 'acc',
  docNo: '900111222',
  date: '2026-06-22',
  amountCents: -130000,
  reconcile: false,
};

describe('detailMatchesTx', () => {
  test('matches on account, reference, amount and a posting lag inside the window', () => {
    assert.equal(detailMatchesTx(detail, tx), true);
  });
  test('rejects another amount, a reconcile row, another account', () => {
    assert.equal(detailMatchesTx(detail, { ...tx, amountCents: 130000 }), false);
    assert.equal(detailMatchesTx(detail, { ...tx, reconcile: true }), false);
    assert.equal(detailMatchesTx(detail, { ...tx, bankAccountId: 'other' }), false);
  });
  test('rejects a statement row dated before the entry or too long after it', () => {
    assert.equal(detailMatchesTx(detail, { ...tx, date: '2026-06-18' }), false);
    assert.equal(detailMatchesTx(detail, { ...tx, date: '2026-06-30' }), false);
  });
  test('an unknown source never matches', () => {
    assert.equal(detailMatchesTx({ ...detail, source: 'nope' }, tx), false);
  });
});

describe('joinDetails', () => {
  test('pairs a unique match', () => {
    const joined = joinDetails([detail], [tx]);
    assert.equal(joined.get('t1')?.detail.id, 'd1');
  });
  test('leaves a detail with two candidate rows unmatched', () => {
    const joined = joinDetails([detail], [tx, { ...tx, id: 't2', date: '2026-06-20' }]);
    assert.equal(joined.size, 0);
  });
  test('leaves a row with two candidate details unmatched', () => {
    const joined = joinDetails([detail, { ...detail, id: 'd2', date: '2026-06-20' }], [tx]);
    assert.equal(joined.size, 0);
  });
});

describe('account identity', () => {
  test('recognises the institutions', () => {
    assert.equal(institutionOf('BAC | CREDOMATIC'), 'bac');
    assert.equal(institutionOf('BANCO INDUSTRIAL'), 'bi');
    assert.equal(institutionOf('BANCO PROMERICA'), 'promerica');
    assert.equal(institutionOf(''), null);
  });
  test('a BAC CR IBAN and its domestic number are one account', () => {
    assert.equal(trackedAccountId('bacCr', 'CR12010200001234567890'), 'bac:cr:123456789');
    assert.equal(
      counterpartyAccountId('CR12 0102 0000 1234 5678 90', 'BAC CREDOMATIC'),
      'bac:cr:123456789',
    );
  });
  test('a bare BAC number needs the login country', () => {
    assert.equal(trackedAccountId('bacGt', '912345678'), 'bac:gt:912345678');
    assert.equal(counterpartyAccountId('912345678', 'BAC CREDOMATIC'), null);
    assert.equal(counterpartyAccountId('912345678', 'BAC CREDOMATIC', 'gt'), 'bac:gt:912345678');
  });
  test('a Costa Rican IBAN names its bank by code, whatever the printed name', () => {
    assert.equal(
      counterpartyAccountId('CR12015200001234567890', 'CR01'),
      'cr0152:cr:CR12015200001234567890',
    );
    assert.equal(counterpartyAccountId('CR12010200001234567890', 'CR01'), 'bac:cr:123456789');
  });
  test('a BAC entity named in the bank gives the country', () => {
    assert.equal(counterpartyAccountId('712345678', 'BAC | HONDURAS', 'gt'), 'bac:hn:712345678');
    assert.equal(counterpartyAccountId('912345678', 'BAC | CREDOMATIC', 'gt'), 'bac:gt:912345678');
  });
  test('Banco Industrial accounts', () => {
    assert.equal(trackedAccountId('bancoIndustrialGt', '3123456789'), 'bi:gt:3123456789');
    assert.equal(counterpartyAccountId('3123456789', 'BANCO INDUSTRIAL'), 'bi:gt:3123456789');
    // How BAC's transfer detail prints one.
    assert.equal(
      counterpartyAccountId('2153123456789', 'BANCO INDUSTRIAL, S.A.'),
      'bi:gt:3123456789',
    );
  });
  test('masked, short or unknown values give no identity', () => {
    assert.equal(counterpartyAccountId('****6789', 'BANCO PROMERICA'), null);
    assert.equal(counterpartyAccountId('12345', 'BANCO PROMERICA'), null);
    assert.equal(counterpartyAccountId('12345678901', null), null);
  });
});

describe('detailEvidenceHash', () => {
  const evidence = {
    direction: 'out',
    amountCents: -130000,
    counterpartyName: 'Someone',
    counterpartyBank: 'BANCO PROMERICA',
    counterpartyAccountId: null,
    memo: null,
  };
  test('is stable, and changes when evidence does', () => {
    assert.equal(detailEvidenceHash(evidence), detailEvidenceHash({ ...evidence }));
    assert.notEqual(
      detailEvidenceHash(evidence),
      detailEvidenceHash({ ...evidence, memo: 'rent' }),
    );
  });
});
