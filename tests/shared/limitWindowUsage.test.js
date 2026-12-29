'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  summarizeWindowPeriod, windowUsageFigure, windowUsageScan, windowUsageStart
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
