import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { directionOf, parseAmount, parseDetailText, parseListRow } from './history-parse';

// Shapes as BAC shows them (2026-12-15); every name and number here is invented.

describe('parseAmount', () => {
  test('reads BAC amounts', () => {
    assert.deepEqual(parseAmount('1,300.00 USD'), { cents: 130000, currency: 'USD' });
    assert.deepEqual(parseAmount('67.39 USD'), { cents: 6739, currency: 'USD' });
    assert.equal(parseAmount('abc'), null);
  });
});

describe('parseListRow', () => {
  test('a sent transfer: the counterparty is the destination', () => {
    const row = parseListRow({
      status: 'Enviada',
      date: '19/06/2026',
      reference: '900111222',
      origin: 'OWNER NAME',
      destination: 'someone',
      amount: '1,300.00 USD',
    });
    assert.deepEqual(
      { ...row, raw: undefined },
      {
        direction: 'out',
        date: '2026-06-19',
        reference: '900111222',
        status: 'Enviada',
        cents: 130000,
        currency: 'USD',
        counterpartyName: 'someone',
        raw: undefined,
      },
    );
  });
  test('a received transfer: the counterparty is the origin', () => {
    const row = parseListRow({
      status: 'Recibido',
      date: '02/12/2026',
      reference: '406000111',
      origin: 'SENDER NAME',
      destination: 'OWNER NAME',
      amount: '1,100.00 USD',
    });
    assert.equal(row?.direction, 'in');
    assert.equal(row?.counterpartyName, 'SENDER NAME');
  });
  test('an unknown status is not a movement', () => {
    assert.equal(directionOf('Pendiente'), null);
  });
});

describe('parseDetailText', () => {
  const text = `Inicio / Histórico transaccional

Fecha: 15/12/2026

Detalle de consulta de Transferencias

CUENTA ORIGEN BAC | CREDOMATIC

Cuenta:

912345678 OWNER NAME

Monto del débito:

1,300.00 USD

Tipo de Cambio:

1.00

CUENTA DESTINO BANCO PROMERICA

Cuenta:

11112222333344445 someone

Monto del crédito:

1,300.00 USD

Descripción:

pago de acuerdo

Referencia:

900111222

Tipo de Transferencia:
GuateACH

Estado:
Enviada

Fecha:

19/06/2026 18:07:02

Todos los derechos reservados. 2026 © BAC International Bank.`;

  test('reads both sides, the amounts, the note and the time', () => {
    const d = parseDetailText(text);
    assert.equal(d.originBank, 'BAC | CREDOMATIC');
    assert.equal(d.originAccount, '912345678');
    assert.equal(d.originHolder, 'OWNER NAME');
    assert.equal(d.destinationBank, 'BANCO PROMERICA');
    assert.equal(d.destinationAccount, '11112222333344445');
    assert.equal(d.destinationHolder, 'someone');
    assert.deepEqual(d.debit, { cents: 130000, currency: 'USD' });
    assert.deepEqual(d.credit, { cents: 130000, currency: 'USD' });
    assert.equal(d.memo, 'pago de acuerdo');
    assert.equal(d.reference, '900111222');
    assert.equal(d.transferType, 'GuateACH');
    assert.equal(d.status, 'Enviada');
    assert.equal(d.occurredAt, '2026-06-19T18:07:02-06:00');
  });
  test('an empty note stays null', () => {
    const d = parseDetailText(text.replace('pago de acuerdo\n\n', ''));
    assert.equal(d.memo, null);
    assert.equal(d.reference, '900111222');
  });
});
