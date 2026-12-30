'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  accountRangeUsage, summarizeRangePeriod, summarizeWindowPeriod, windowRangePeriod, windowRangeScans,
  windowUsageFigure, windowUsageScan, windowUsageStart
} = require('../../src/shared/limits/windowUsage');

const HOUR = 3_600_000;
const at = (iso) => Date.parse(iso);
const session = (sessionId, totalTokens, accountKey) => ({
  client: 'codex', sessionId, totalTokens, ...(accountKey ? { accountKey } : {})
});
const period = (rows, extra = {}) => ({
  totalTokens: rows.reduce((sum, row) => sum + row.totalTokens, 0),
  costUsd: 3,
  sessions: Object.fromEntries(rows.map((row) => [`${row.client}:${row.sessionId}`, row])),
  ...extra
});

test('a window starts at its reset minus its length, rounded up to a whole hour', () => {
  const now = at('2026-05-10T12:00:00Z');
  const start = (resetsAt, windowMinutes) => windowUsageStart({ resetsAt, windowMinutes }, now);
  assert.equal(start('2026-05-10T14:00:00Z', 300), at('2026-05-10T09:00:00Z'), 'on the hour stays exact');
  assert.equal(start('2026-05-10T14:20:00Z', 300), at('2026-05-10T10:00:00Z'), 'the partial hour is left out');
  assert.equal(start('2026-05-12T09:59:59Z', 10080), at('2026-05-05T10:00:00Z'));
});

test('a window without a usable start has none', () => {
  const now = at('2026-05-10T12:00:00Z');
  assert.equal(windowUsageStart({ resetsAt: '2026-05-10T14:00:00Z' }, now), null, 'no length');
  assert.equal(windowUsageStart({ resetsAt: '2026-05-10T14:00:00Z', windowMinutes: null }, now), null);
  assert.equal(windowUsageStart({ windowMinutes: 300 }, now), null, 'no reset time');
  assert.equal(windowUsageStart({ resetsAt: 'soon', windowMinutes: 300 }, now), null);
  assert.equal(windowUsageStart({ resetsAt: '2026-05-10T12:00:00Z', windowMinutes: 300 }, now), null, 'already reset');
  assert.equal(windowUsageStart({ resetsAt: '2026-05-10T17:00:00Z', windowMinutes: 300 }, now), null, 'not started');
  assert.equal(windowUsageStart({ resetsAt: '2026-05-10T16:40:00Z', windowMinutes: 300 }, now), null,
    'no whole hour has begun yet');
});

test('a manual reset moves the start with the new reset time', () => {
  const now = at('2026-05-10T12:30:00Z');
  const before = windowUsageStart({ resetsAt: '2026-05-12T03:00:00Z', windowMinutes: 10080 }, now);
  const after = windowUsageStart({ resetsAt: '2026-05-17T09:00:00Z', windowMinutes: 10080 }, now);
  assert.equal(before, at('2026-05-05T03:00:00Z'));
  assert.equal(after, at('2026-05-10T09:00:00Z'));
});

test('the length of a window is elapsed time across a DST change', () => {
  // US clocks go back on 2026-11-01 and forward on 2026-03-08.
  for (const resetsAt of ['2026-11-04T17:00:00Z', '2026-03-11T17:00:00Z']) {
    const start = windowUsageStart({ resetsAt, windowMinutes: 10080 }, at(resetsAt) - HOUR);
    assert.equal(at(resetsAt) - start, 168 * HOUR);
  }
});

test('every UTC hour is midnight on the scanned day in the chosen zone', () => {
  for (let hour = 0; hour < 24; hour += 1) {
    const start = Date.UTC(2026, 11, 31, hour);
    const { timeZone, since } = windowUsageScan(start);
    const local = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).format(start);
    assert.equal(local.replace(', ', ' '), `${since} 00:00`, `${hour}:00Z`);
  }
});

test('usage is a figure only when every session belongs to the row account', () => {
  const figure = (rows, extra) => windowUsageFigure(summarizeWindowPeriod(period(rows, extra), 'codex'), 'a');
  assert.deepEqual(figure([session('1', 10, 'a'), session('2', 5, 'a')]), { tokens: 15, costUsd: 3, unpricedTokens: 0 });
  assert.equal(figure([session('1', 10, 'a'), session('2', 5, 'b')]), null, 'two accounts');
  assert.equal(figure([session('1', 10, 'b')]), null, 'another account');
  assert.equal(figure([session('1', 10, 'a'), session('2', 5)]), null, 'an unknown account');
  assert.equal(figure([session('1', 10, 'a')], { totalTokens: 12 }), null, 'usage outside any session');
  assert.equal(figure([]), null, 'nothing used');
  assert.equal(windowUsageFigure(summarizeWindowPeriod(period([session('1', 10)]), 'codex'), ''), null);
});

test('unpriced tokens travel with the cost', () => {
  const usage = summarizeWindowPeriod(period([session('1', 10, 'a')], { unpricedTokens: 4 }), 'codex');
  assert.equal(windowUsageFigure(usage, 'a').unpricedTokens, 4);
});

test('finished windows are scanned once per hour of the day their ends fall on', () => {
  const at = (value) => Date.parse(value);
  const [first, second] = [
    { start: at('2026-05-01T09:00:00Z'), end: at('2026-05-03T09:00:00Z') },
    { start: at('2026-05-03T09:00:00Z'), end: at('2026-05-04T20:30:00Z') }
  ];
  const scans = windowRangeScans([first, second]);
  assert.deepEqual(scans.map(({ timeZone, windows }) => [timeZone, windows.map(({ since, until }) => `${since}:${until}`)]), [
    ['Etc/GMT+9', [':2026-04-30', ':2026-05-02', '2026-05-01:2026-05-01', '2026-05-02:2026-05-02', '2026-05-03:2026-05-03']],
    ['Etc/GMT-4', [':2026-05-04']]
  ]);
  assert.deepEqual(windowRangeScans([{ start: at('2026-05-01T09:10:00Z'), end: at('2026-05-01T09:50:00Z') }]), []);
});

test('a finished window keeps what each account used between its two ends', () => {
  const start = Date.parse('2026-05-01T09:00:00Z');
  const DAY = 86400_000;
  const session = (totalTokens, costUsd, accountKey) => ({ client: 'codex', totalTokens, costUsd, accountKey });
  const periods = {
    [`before${start}`]: { totalTokens: 100, sessions: { a: session(100, 1, 'use-a') } },
    [`before${start + 2 * DAY}`]: { totalTokens: 190, sessions: {
      a: session(150, 1.5, 'use-a'), b: session(20, 2, 'use-b'), c: session(15, 1)
    } },
    [`day${start}`]: { totalTokens: 90 },
    [`day${start + DAY}`]: { totalTokens: 0 }
  };
  const usage = summarizeRangePeriod(windowRangePeriod({ start, end: start + 2 * DAY }, periods), 'codex');
  assert.deepEqual(usage, {
    accounts: {
      'use-a': { tokens: 50, costUsd: 0.5, unpricedTokens: 0 },
      'use-b': { tokens: 20, costUsd: 2, unpricedTokens: 0 }
    },
    unattributedTokens: 20, days: 2, quietDays: 1
  });
  assert.equal(accountRangeUsage(usage, 'use-c').tokens, 0);
  const partial = { start: start - HOUR / 2, end: start - HOUR / 2 + 7 * DAY };
  const daySlices = windowRangeScans([partial]).flatMap(({ windows }) => windows).filter(({ name }) => name.startsWith('day'));
  assert.equal(daySlices.length, 7, 'a week that resets between hours still has seven days');
  assert.equal(windowRangePeriod({ start, end: start + 3 * DAY }, periods), null, 'a missing scan is unknown, not zero');
});
