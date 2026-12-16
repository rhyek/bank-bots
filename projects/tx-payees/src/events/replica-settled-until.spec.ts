import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { StructuredLoggerService } from '@rhyek/nestjs-utils';
import { AppEvents } from '~/events/app-events';
import { ReplicaSettled } from '~/events/replica-settled.service';

// `until` is the barrier for an UPDATE: the row is already in the replica, so presence proves
// nothing; it waits for the new values (`landed`) instead.

function make() {
  const events = new AppEvents();
  const replica = {
    raw: { prepare: () => ({ get: () => ({}) }) },
  } as unknown as ConstructorParameters<typeof ReplicaSettled>[1];
  return { events, settled: new ReplicaSettled(events, replica, new StructuredLoggerService()) };
}

afterEach(() => {
  delete process.env.TX_AI_SETTLE_TIMEOUT_MS;
});

test('until: waits past the row being present, until the new values have landed', async () => {
  const { events, settled } = make();
  let local = 'old';
  let released = false;
  const pending = settled
    .until(
      'bank_tx',
      'tx1',
      async () => true,
      () => local === 'new',
    )
    .then((changed) => {
      released = true;
      return changed;
    });

  // An event for the row that still carries the old values does not release it.
  await events.emit('replica-sync.row-persisted', { table: 'bank_tx', op: 'update', id: 'tx1' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(released, false);

  local = 'new';
  await events.emit('replica-sync.row-persisted', { table: 'bank_tx', op: 'update', id: 'tx1' });
  assert.equal(await pending, true);
});

test('until: a write that changed nothing returns at once, without waiting', async () => {
  process.env.TX_AI_SETTLE_TIMEOUT_MS = '5000';
  const { settled } = make();
  const started = Date.now();
  const changed = await settled.until(
    'bank_tx',
    'tx1',
    async () => false,
    () => false,
  );
  assert.equal(changed, false);
  assert.ok(Date.now() - started < 1000);
});

test('until: times out with a warning rather than throwing', async () => {
  process.env.TX_AI_SETTLE_TIMEOUT_MS = '50';
  const { settled } = make();
  assert.equal(
    await settled.until(
      'bank_tx',
      'tx1',
      async () => true,
      () => false,
    ),
    true,
  );
});
