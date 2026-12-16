import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findPayees } from '~/payee-resolver/ai/read-tools';
import type { ReplicaDb } from '~/replica-db/replica-db.service';
import * as schema from '~/replica-db/replica-schema';
import { addPayee, addTx, makeReplica } from '~/testing/replica';

function addCategory(replica: ReplicaDb, name: string): string {
  const id = `cat-${name.toLowerCase()}`;
  replica.db
    .insert(schema.category)
    .values({ id, name, groupId: 'g1', hidden: false, createdAt: 'T', updatedAt: 'T' })
    .run();
  return id;
}

test('findPayees: lastCategory is the category of the most recent categorized transaction', () => {
  const replica = makeReplica();
  const rent = addCategory(replica, 'Rent');
  const loan = addCategory(replica, 'Loans');
  const landlord = addPayee(replica, 'Maria Ejemplo');
  addTx(replica, 'TF:ACH PERSONAS 900000101', {
    payeeId: landlord,
    categoryId: loan,
    date: '2026-05-01',
  });
  addTx(replica, 'TF:ACH PERSONAS 900000102', {
    payeeId: landlord,
    categoryId: rent,
    date: '2026-07-01',
  });
  addTx(replica, 'TF:ACH PERSONAS 900000103', { payeeId: landlord, date: '2026-08-01' });
  addPayee(replica, 'Pedro Ejemplo');

  const [maria] = findPayees(replica, 'maria', 20);
  assert.deepEqual(maria?.lastCategory, { categoryId: rent, name: 'Rent' });
  const [pedro] = findPayees(replica, 'pedro', 20);
  assert.equal(pedro?.lastCategory, null);
});
