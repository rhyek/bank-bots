import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isAnonymousDeposit } from '~/payee-resolver/anonymous-deposit';

test('isAnonymousDeposit: the bank lines that only say a deposit happened', () => {
  for (const line of [
    'DEPOSITO MIXTO',
    'DEPOSITO AHORRO',
    'DEPOSITO EN EFECTIVO',
    'DEPOSITO',
    ' DEPOSITO MIXTO ',
  ]) {
    assert.equal(isAnonymousDeposit(line), true, line);
  }
});

test('isAnonymousDeposit: a line that names someone, or the owner’s own comment, is not one', () => {
  for (const line of [
    'deposito',
    'BELWEB RE INTEGRO DE DEPOSITO',
    'BELWEB deposito apartamento en FONT',
    'ACH DE ANA MARIA EJEMPLO LOP',
    'RETIRO EN EFECTIVO',
  ]) {
    assert.equal(isAnonymousDeposit(line), false, line);
  }
});
