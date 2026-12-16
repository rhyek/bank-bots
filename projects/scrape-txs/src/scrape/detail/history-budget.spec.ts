import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import dayjs from 'dayjs';
import { HistoryStop, readRange, WINDOW_DAYS } from '../banks/bac/history';
import { HistoryBudget } from './history-budget';

describe('readRange', () => {
  const today = dayjs('2026-12-15');

  test('with no coverage, reads the whole window and reports no gap', () => {
    const r = readRange(today, undefined, undefined);
    assert.equal(
      r.start.format('YYYY-MM-DD'),
      today.subtract(WINDOW_DAYS, 'day').format('YYYY-MM-DD'),
    );
    assert.equal(r.gap, null);
  });

  test('overlaps the last complete read by 15 days', () => {
    const r = readRange(today, '2026-12-10', undefined);
    assert.equal(r.start.format('YYYY-MM-DD'), '2026-11-25');
    assert.equal(r.end.format('YYYY-MM-DD'), '2026-12-15');
  });

  test('reaches back to the oldest entry still waiting for its detail page', () => {
    const r = readRange(today, '2026-12-10', '2026-08-01');
    assert.equal(r.start.format('YYYY-MM-DD'), '2026-08-01');
  });

  test('clamps to the window and reports what may have aged out', () => {
    const r = readRange(today, '2026-05-01', undefined);
    assert.equal(
      r.start.format('YYYY-MM-DD'),
      today.subtract(WINDOW_DAYS, 'day').format('YYYY-MM-DD'),
    );
    assert.deepEqual(r.gap, {
      from: '2026-04-16',
      to: today.subtract(WINDOW_DAYS + 1, 'day').format('YYYY-MM-DD'),
    });
  });
});

describe('HistoryBudget', () => {
  test('hands out its detail pages, then refuses', () => {
    const budget = new HistoryBudget(2, 60_000);
    assert.equal(budget.takeDetailPage(1), true);
    assert.equal(budget.takeDetailPage(2), true);
    assert.equal(budget.takeDetailPage(3), false);
  });

  test('a stop ends history work for every later login of the batch', () => {
    const budget = new HistoryBudget(5, 60_000);
    budget.stop('Access Denied');
    assert.throws(() => budget.check(1), HistoryStop);
    assert.equal(budget.stopped, 'Access Denied');
  });

  test('the deadline stops it too', () => {
    const budget = new HistoryBudget(5, 1_000);
    budget.check(0);
    assert.throws(() => budget.takeDetailPage(2_000), HistoryStop);
  });

  test('the clock starts at the first history use, not when the batch starts', () => {
    // The batch's first login scrapes statements (maybe with a 5-minute retry backoff) long before
    // any history work asks for the budget.
    const budget = new HistoryBudget(5, 1_000);
    assert.equal(budget.takeDetailPage(10 * 60_000), true);
    assert.equal(budget.takeDetailPage(10 * 60_000 + 500), true);
    assert.throws(() => budget.check(10 * 60_000 + 2_000), HistoryStop);
  });

  test('each login gets its own time limit; pages and stops stay shared', () => {
    const budget = new HistoryBudget(2, 1_000);
    budget.startSession(0);
    assert.equal(budget.takeDetailPage(500), true);
    // The next login's history step starts after its statements, long after the first one's.
    budget.startSession(10 * 60_000);
    assert.equal(budget.takeDetailPage(10 * 60_000 + 500), true);
    assert.equal(budget.takeDetailPage(10 * 60_000 + 600), false);
  });
});
