import assert from 'node:assert/strict';
import { test } from 'node:test';
import { transferAccountCountry } from '~/payee-location/transfer-country';

test('transferAccountCountry: Banco Industrial and Guatemalan ACH lines are GT', () => {
  for (const line of [
    'BI-APP TRANSF A CTA GT 1000001',
    'BI-WEB TRANSF A CTA GT 1000001',
    'TF:ACH PERSONAS 900000101',
    'TF: ACH INMEDIATO 9000001',
    'ACH DE ANA MARIA EJEMPLO LOP',
  ]) {
    assert.equal(transferAccountCountry(line), 'GT', line);
  }
});

test('transferAccountCountry: a line that names no country is null', () => {
  for (const line of [
    'TEF A : 900000102',
    'BACSJO BCO  900000103',
    'TAMALES',
    'DEPOSITO MIXTO',
    'LA TORRE ZONA 14         GUATE',
    '',
  ]) {
    assert.equal(transferAccountCountry(line), null, line);
  }
});
