import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planAssignment, type AssignTx } from './assign-plan';

const payees = [
  { id: 'p-landlord', name: 'Maria Ejemplo' },
  { id: 'p-shop', name: 'Tienda Ejemplo' },
  { id: 'p-dup1', name: 'Juan Ejemplo' },
  { id: 'p-dup2', name: 'juan ejemplo ' },
];
const categories = [
  { id: 'c-rent', name: 'Rent' },
  { id: 'c-misc', name: 'Miscellaneous' },
];
const open: AssignTx = {
  id: 't1',
  payeeId: null,
  categoryId: null,
  reconcile: false,
  transferBankAccountId: null,
};
const plan = (over: Partial<Parameters<typeof planAssignment>[0]> = {}) =>
  planAssignment({
    tx: open,
    payees,
    categories,
    payee: 'Maria Ejemplo',
    createPayee: false,
    category: null,
    payeeLastCategoryId: () => 'c-rent',
    ...over,
  });

test("assign: an existing payee by name, with that payee's last category", () => {
  assert.deepEqual(plan({ payee: '  maria ejemplo ' }), {
    ok: true,
    payeeId: 'p-landlord',
    createName: null,
    categoryId: 'c-rent',
    categorySource: 'payee-last',
  });
});

test('assign: a given category wins; with none to copy, the category stays blank', () => {
  assert.equal(
    (plan({ category: 'Miscellaneous' }) as { categoryId: string }).categoryId,
    'c-misc',
  );
  const blank = plan({ payeeLastCategoryId: () => null });
  assert.equal(blank.ok && blank.categoryId, null);
  assert.equal(blank.ok && blank.categorySource, 'none');
});

test('assign: a new payee only when asked, and never one that exists', () => {
  assert.equal(plan({ payee: 'Octavio Ejemplo' }).ok, false);
  const created = plan({ payee: 'Octavio Ejemplo', createPayee: true });
  assert.equal(created.ok && created.createName, 'Octavio Ejemplo');
  assert.equal(created.ok && created.categoryId, null, 'a new payee has no category to copy');
  assert.equal(plan({ createPayee: true }).ok, false);
});

test('assign: never a guess between two payees or categories of the same name', () => {
  assert.equal(plan({ payee: 'Juan Ejemplo' }).ok, false);
  assert.equal(plan({ payee: 'p-dup2' }).ok, true, 'by id it is unambiguous');
  assert.equal(plan({ category: 'Nope' }).ok, false);
});

test('assign: fills gaps only', () => {
  const mapped = { ...open, payeeId: 'p-shop', categoryId: 'c-misc' };
  assert.equal(plan({ tx: mapped, payee: 'Tienda Ejemplo' }).ok, false);
  assert.equal(plan({ tx: { ...open, payeeId: 'p-shop' } }).ok, false, 'a different payee');
  const category = plan({ tx: { ...open, payeeId: 'p-landlord' } });
  assert.equal(category.ok && category.categoryId, 'c-rent', 'the category of its own payee');
  assert.equal(
    plan({ tx: { ...open, payeeId: 'p-landlord' }, payeeLastCategoryId: () => null }).ok,
    false,
    'nothing to write',
  );
});

test('assign: never a reconciliation row, a transfer or a missing transaction', () => {
  assert.equal(plan({ tx: { ...open, reconcile: true } }).ok, false);
  assert.equal(plan({ tx: { ...open, transferBankAccountId: 'acct' } }).ok, false);
  assert.equal(plan({ tx: null }).ok, false);
});

test('assign: a category already there is kept, and never replaced by another', () => {
  const tagged = { ...open, categoryId: 'c-misc' };
  const kept = plan({ tx: tagged });
  assert.equal(kept.ok && kept.categoryId, 'c-misc');
  assert.equal(kept.ok && kept.categorySource, 'kept');
  assert.equal(plan({ tx: tagged, category: 'Miscellaneous' }).ok, true);
  assert.equal(plan({ tx: tagged, category: 'Rent' }).ok, false);
});

test('assign: a row filed under Uncategorized can be given a real category, and only that', () => {
  const filed = { ...open, payeeId: 'p-landlord', categoryId: 'c-unc' };
  const fixed = plan({ tx: filed, category: 'Rent', uncategorizedId: 'c-unc' });
  assert.equal(fixed.ok && fixed.categoryId, 'c-rent');
  assert.equal(fixed.ok && fixed.categorySource, 'given');
  assert.equal(plan({ tx: filed, uncategorizedId: 'c-unc' }).ok, false, 'no category named');
  assert.equal(plan({ tx: filed, category: 'Rent' }).ok, false, 'not known to be Uncategorized');
  const real = { ...open, payeeId: 'p-landlord', categoryId: 'c-misc' };
  assert.equal(plan({ tx: real, category: 'Rent', uncategorizedId: 'c-unc' }).ok, false);
});
