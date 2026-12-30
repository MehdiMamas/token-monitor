'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { pastWindows } = require('../../src/electron/limits/pastWindows');
const { createPastWindowUsage } = require('../../src/electron/limits/pastWindowUsage');
const { createHistoryDatabase } = require('../../src/electron/limits/historyDatabase');

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const T0 = Date.parse('2026-05-01T00:00:00Z');
const run = (day, value, resetDay, untilDay = day) => ({
  at: T0 + day * DAY, until: T0 + untilDay * DAY, value, reset: resetDay === null ? null : T0 + resetDay * DAY
});
const days = (windows) => windows.map(({ start, end, usedPercent, early }) => [(start - T0) / DAY, (end - T0) / DAY, usedPercent, early]);

test('scheduled resets give whole windows, newest first, without the current one', () => {
  const runs = [run(1, 10, 7), run(6.99, 80, 7), run(7.01, 1, 14), run(13.99, 40, 14), run(14.01, 0, 21), run(15, 5, 21)];
  assert.deepEqual(days(pastWindows(runs, WEEK, T0 + 15 * DAY)), [[7, 14, 40, false], [0, 7, 80, false]]);
  assert.equal(pastWindows(runs, WEEK, T0 + 15 * DAY, 1).length, 1);
});

test('an early reset ends the window before its own deadline', () => {
  const runs = [run(1, 10, 7), run(3, 60, 7), run(3.01, 1, 10), run(5, 20, 10)];
  const [window, ...rest] = pastWindows(runs, WEEK, T0 + 5 * DAY);
  assert.deepEqual(days([window]), [[0, 3, 60, true]]);
  assert.equal(window.approximate, false);
  assert.deepEqual(rest, []);
});

test('a reset between readings hours apart has an approximate time', () => {
  const [window] = pastWindows([run(1, 60, 7), run(3, 0, 10)], WEEK, T0 + 4 * DAY);
  assert.deepEqual(days([window]), [[0, 3, 60, true]]);
  assert.equal(window.approximate, true);
});

test('a reset that keeps the deadline splits the window at the fall', () => {
  const runs = [run(1, 60, 7), run(3, 70, 7), run(3.01, 2, 7), run(6, 30, 7), run(7.1, 0, 14)];
  assert.deepEqual(days(pastWindows(runs, WEEK, T0 + 7.2 * DAY)), [[3, 7, 30, false], [0, 3, 70, true]]);
});

test('an unused window whose reset keeps moving is not a reset', () => {
  const idle = Array.from({ length: 10 }, (_, day) => run(day, 0, day + 7));
  assert.deepEqual(pastWindows(idle, WEEK, T0 + 10 * DAY), []);
  // The first use fixes the deadline; the idle days before it are not a window.
  const used = [...idle, run(9.5, 1, 16.5), run(16, 50, 16.5), run(17, 0, 24)];
  assert.deepEqual(days(pastWindows(used, WEEK, T0 + 17 * DAY)), [[9.5, 16.5, 50, false]]);
  // Under one percent still counts once the deadline has stood still.
  assert.deepEqual(days(pastWindows([run(0, 0, 7, 6), run(8, 0, 15)], WEEK, T0 + 8 * DAY)), [[0, 7, 0, false]]);
});

test('added allowance is no reset', () => {
  const lowered = [run(1, 50, 7), run(2, 40, 7), run(6, 90, 7)];
  assert.deepEqual(days(pastWindows(lowered, WEEK, T0 + 7 * DAY)), [[0, 7, 90, false]]);
  const extended = [run(1, 50, 7, 3), run(3.01, 51, 8), run(6, 90, 8)];
  assert.deepEqual(days(pastWindows(extended, WEEK, T0 + 8 * DAY)), [[0, 8, 90, false]]);
});

test('readings without a deadline or after a quiet stretch keep the real dates', () => {
  const runs = [run(1, 50, 7), run(8, 0, null), run(20, 3, 26)];
  const [window] = pastWindows(runs, WEEK, T0 + 21 * DAY);
  assert.deepEqual(days([window]), [[0, 7, 50, false]]);
  assert.equal(window.seenUntil, T0 + DAY, 'the last reading before the reset is known');
});

test('the history card gets past windows only for known full cycles', (t) => {
  const database = createHistoryDatabase(':memory:');
  t.after(() => database.close());
  const id = 'a'.repeat(64);
  const now = T0 + 8 * DAY;
  for (const { at, value, reset } of [run(1, 10, 7), run(6, 80, 7), run(7.5, 1, 14)]) {
    database.record([{ account: 'b'.repeat(64), windows: [{ id, point: { at, value, reset, unit: 'pp', balance: false, interval: 300_000 } }] }], now);
  }
  const past = (provider, window) => database.query([{ id, key: 'k', provider, window }], { grain: 'day', day: '2026-05-09' }, now).windows[0].past;
  assert.deepEqual(days(past('codex', { kind: 'weekly' })), [[0, 7, 80, false]]);
  assert.equal(past('codex', { kind: 'session', windowMinutes: 300 }), undefined, 'five-hour windows are not listed');
  assert.equal(past('zai', { kind: 'weekly' }), undefined, 'other quotas can slide');
  assert.equal(past('codex', { kind: 'billing' }), undefined, 'unknown length');
});

function usageHarness() {
  const state = { now: T0, ready: true, changes: 0, reads: [], answer: null };
  const reader = createPastWindowUsage({
    now: () => state.now,
    context: () => state.ready ? { usageAccountKey: async (_provider, key) => ({ a: 'use-a', b: 'use-b' })[key] || '' } : null,
    readUsage: async (request) => {
      state.reads.push(request);
      if (state.answer instanceof Error) throw state.answer;
      return state.answer;
    },
    onChange: () => { state.changes += 1; }
  });
  return { state, reader };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));
const WINDOW = { start: T0, end: T0 + WEEK, usedPercent: 50 };

test('past usage answers at once, scans one time and is per account', async () => {
  const { state, reader } = usageHarness();
  state.answer = [{ accounts: { 'use-a': { tokens: 10, costUsd: 1, unpricedTokens: 0 } }, unattributedTokens: 3, days: 7, quietDays: 2 }];
  assert.deepEqual(await reader.read('codex', 'a', [WINDOW]), [{ state: 'pending' }]);
  await settle();
  assert.equal(state.changes, 1);
  const rest = { unattributedTokens: 3, days: 7, quietDays: 2 };
  assert.deepEqual(await reader.read('codex', 'a', [WINDOW]), [{ state: 'known', tokens: 10, costUsd: 1, unpricedTokens: 0, ...rest }]);
  assert.deepEqual(await reader.read('codex', 'b', [WINDOW]), [{ state: 'known', tokens: 0, costUsd: 0, unpricedTokens: 0, ...rest }]);
  assert.deepEqual(state.reads, [{ client: 'codex', ranges: [{ start: T0, end: T0 + WEEK }] }]);
});

test('a failed past scan is unknown, not zero, and is not retried in a loop', async () => {
  const { state, reader } = usageHarness();
  state.answer = new Error('scan failed');
  await reader.read('codex', 'a', [WINDOW]);
  await settle();
  assert.deepEqual(await reader.read('codex', 'a', [WINDOW]), [{ state: 'unknown' }]);
  assert.equal(state.reads.length, 1);
  state.now += 5 * 60_000;
  assert.deepEqual(await reader.read('codex', 'a', [WINDOW]), [{ state: 'pending' }]);
  assert.equal(state.reads.length, 2);
});

test('an account that cannot be joined never scans', async () => {
  const { state, reader } = usageHarness();
  assert.deepEqual(await reader.read('codex', 'other', [WINDOW]), [{ state: 'unknown' }]);
  state.ready = false;
  assert.deepEqual(await reader.read('codex', 'a', [WINDOW]), [{ state: 'pending' }]);
  assert.equal(state.reads.length, 0);
});
