import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  describeCounterparty,
  isPrivateCounterparty,
  looksLikePrivateIndividual,
  maskLongNumbers,
} from '~/payee-resolver/ai/counterparty-evidence';
import { SYSTEM_PROMPT, buildCategoryPrompt, buildUserPrompt } from '~/payee-resolver/ai/prompt';
import type { TxDetail } from '~/payee-resolver/tx-detail';

// Names and numbers are invented, in the shapes the bank prints.
const detail = (over: Partial<TxDetail> = {}): TxDetail => ({
  id: 'detail-1',
  bankAccountId: 'acct-bac-gt',
  source: 'bac-transfers',
  reference: '900000101',
  direction: 'out',
  date: '2026-06-19',
  amountCents: -210000,
  transferType: 'GuateACH',
  counterpartyName: 'MARIA EJEMPLO LOPEZ',
  counterpartyBank: 'Banco Industrial',
  counterpartyAccountId: 'bi:gt:977000123',
  memo: 'renta septiembre cta 977000123',
  evidenceHash: 'h1',
  ...over,
});

test('maskLongNumbers: every run of six or more digits is masked, shorter ones kept', () => {
  assert.equal(
    maskLongNumbers('renta 09 cta 977000123 ref 12345'),
    'renta 09 cta [number withheld] ref 12345',
  );
  assert.equal(maskLongNumbers('123456'), '[number withheld]');
});

test('looksLikePrivateIndividual: a name without business markers is a person', () => {
  assert.equal(looksLikePrivateIndividual('MARIA EJEMPLO LOPEZ'), true);
  assert.equal(looksLikePrivateIndividual('José Ejemplo'), true);
});

test('looksLikePrivateIndividual: a legal form or an institution word marks a business', () => {
  for (const name of [
    'INVERSIONES EJEMPLO, S.A.',
    'Distribuidora Ejemplo',
    'EJEMPLO SOCIEDAD ANONIMA',
    'CONDOMINIO LOS EJEMPLOS',
    'Servicios Ejemplo Ltda.',
    'COMPAÑIA EJEMPLO',
  ]) {
    assert.equal(looksLikePrivateIndividual(name), false, name);
  }
});

test('looksLikePrivateIndividual: no name is not flagged', () => {
  assert.equal(looksLikePrivateIndividual(null), false);
  assert.equal(looksLikePrivateIndividual('  '), false);
  assert.equal(isPrivateCounterparty(null), false);
  assert.equal(isPrivateCounterparty(detail()), true);
});

test('describeCounterparty: name, bank, type and note, and never a run of 6+ digits', () => {
  const block = describeCounterparty(detail());
  assert.match(block, /MARIA EJEMPLO LOPEZ/);
  assert.match(block, /Banco Industrial/);
  assert.match(block, /GuateACH/);
  assert.match(block, /renta septiembre/);
  assert.doesNotMatch(block, /\d{6,}/);
  assert.doesNotMatch(block, /bi:gt/, 'the account id is never passed');
  assert.match(block, /PRIVATE INDIVIDUAL/);
  assert.match(block, /Do not search the web/);
});

test('describeCounterparty: masks digits wherever they appear, and does not flag a business', () => {
  const block = describeCounterparty(
    detail({ counterpartyName: 'INVERSIONES 4455667788 S.A.', memo: null }),
  );
  assert.doesNotMatch(block, /\d{6,}/);
  assert.doesNotMatch(block, /PRIVATE INDIVIDUAL/);
  assert.match(block, /note on the transfer: none/);
});

test('buildUserPrompt: carries the counterparty block, never the account number', () => {
  const prompt = buildUserPrompt({
    description: 'TF:ACH PERSONAS 900000101',
    date: '2026-06-22',
    amountCents: -210000,
    detail: detail(),
  });
  assert.match(prompt, /bank's own record of this transfer/);
  assert.doesNotMatch(prompt, /977000123/);
});

test('buildCategoryPrompt: names the fixed payee and keeps the transaction and its record', () => {
  const prompt = buildCategoryPrompt({
    description: 'TF:ACH PERSONAS 900000101',
    date: '2026-06-22',
    amountCents: -210000,
    detail: detail(),
    payeeName: 'Maria Ejemplo',
  });
  assert.match(prompt, /payee \(fixed\): "Maria Ejemplo"/);
  assert.match(prompt, /description \(verbatim/);
  assert.doesNotMatch(prompt, /977000123/);
});

test('SYSTEM_PROMPT: never copies a category for a transfer with a bank record', () => {
  assert.match(SYSTEM_PROMPT, /## The bank's record of a transfer/);
  assert.match(SYSTEM_PROMPT, /NEVER copy a category/);
});
