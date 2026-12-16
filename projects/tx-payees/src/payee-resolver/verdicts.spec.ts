import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mappingState, type Verdict } from '~/payee-resolver/verdicts';

let seq = 0;
const v = (type: string, over: Partial<Verdict> = {}): Verdict => ({
  id: `result-${String(++seq).padStart(4, '0')}`,
  type,
  payeeId: null,
  categoryId: null,
  evidenceHash: null,
  ...over,
});

test('a mapping with no automated verdict is hand-set, and is never re-opened', () => {
  const state = mappingState({ payeeId: 'p1', categoryId: 'c1' }, [], 'h1');
  assert.equal(state.payeeAutomated, false);
  assert.equal(state.categoryAutomated, false);
  assert.equal(state.reopened, false);
});

test('a payee is automated only while it is the one the latest assigning verdict wrote', () => {
  const verdicts = [v('exact', { payeeId: 'p1', categoryId: 'c1' })];
  assert.equal(
    mappingState({ payeeId: 'p1', categoryId: 'c1' }, verdicts, null).payeeAutomated,
    true,
  );
  const changed = mappingState({ payeeId: 'p2', categoryId: 'c1' }, verdicts, null);
  assert.equal(changed.payeeAutomated, false, 'changed by hand since');
  assert.equal(changed.categoryAutomated, true);
});

test('re-opened when the evidence differs from what the latest verdict saw; a missing key is null', () => {
  const legacy = [v('none')];
  assert.equal(mappingState({ payeeId: null, categoryId: null }, legacy, null).reopened, false);
  assert.equal(mappingState({ payeeId: null, categoryId: null }, legacy, null).declined, true);
  const now = mappingState({ payeeId: null, categoryId: null }, legacy, 'h1');
  assert.equal(now.reopened, true);
  assert.equal(now.declined, false);
});

test('an evidence marker assigns nothing: a hand-set payee stays hand-set', () => {
  const verdicts = [
    v('exact', { payeeId: 'p1', categoryId: 'c1' }),
    v('evidence', { evidenceHash: 'h1' }),
  ];
  const state = mappingState({ payeeId: 'p2', categoryId: 'c1' }, verdicts, 'h1');
  assert.equal(state.payeeAutomated, false);
  assert.equal(state.reopened, false);
});

test('a category pass is owed after a payee-only verdict until a category verdict sees the evidence', () => {
  const payeeOnly = v('counterparty', { payeeId: 'p1', evidenceHash: 'h1' });
  const tx = { payeeId: 'p1', categoryId: null };
  assert.equal(mappingState(tx, [payeeOnly], 'h1').categoryPending, true);
  assert.equal(
    mappingState(tx, [payeeOnly, v('category-none', { evidenceHash: 'h1' })], 'h1').categoryPending,
    false,
  );
  // A decline under other evidence does not count for this one.
  assert.equal(
    mappingState(tx, [payeeOnly, v('category-none', { evidenceHash: 'h0' })], 'h1').categoryPending,
    true,
  );
  // Not after a verdict that set both, nor for a payee set by hand.
  assert.equal(
    mappingState(tx, [v('ai', { payeeId: 'p1', categoryId: 'c1' })], null).categoryPending,
    false,
  );
  assert.equal(mappingState(tx, [], 'h1').categoryPending, false);
});
