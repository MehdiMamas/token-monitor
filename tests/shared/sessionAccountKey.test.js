'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const zlib = require('node:zlib');

const { codexAccountKey, codexUsageAccountKey } = require('../../src/shared/providers/codex/auth');
const { headerIdentityForFile } = require('../../src/shared/providers/codex/sessionIdentity');
const { applySessionIdentities, applySessionMetadata } = require('../../src/shared/sessionMetadata');
const { captureSessionUsageArchive, applySessionDayArchive, applySessionUsageArchive } = require('../../src/shared/usage/sessionUsageArchive');
const { emptyPeriod, mergePeriods, normalizeDeviceRecord, normalizePeriod, stripSessionTextFromDeviceRecord } = require('../../src/shared/usage');
const { syncPayload } = require('../../src/shared/syncPayload');
const { decodeFixedRangePeriod, encodeFixedRangeSnapshot } = require('../../src/shared/fixedRangeSync');
const { renderExportJson } = require('../../src/shared/exporter');

const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const ACCOUNT_B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const KEY_A = codexUsageAccountKey(ACCOUNT_A);
const KEY_B = codexUsageAccountKey(ACCOUNT_B);

const header = (payload) => `${JSON.stringify({ type: 'session_meta', payload: { id: SESSION_ID, ...payload } })}\n`;
const session = (accountKey, extra = {}) => ({ client: 'codex', sessionId: 's1', totalTokens: 10, costUsd: 1, ...(accountKey && { accountKey }), ...extra });
const period = (row) => normalizePeriod({ totalTokens: 10, costUsd: 1, clients: { codex: 10 }, sessions: { 'codex:s1': row } });
const keyOf = (value) => value.sessions['codex:s1'].accountKey;

function rollout(t, contents, name = `rollout-2026-01-01T10-00-00-${SESSION_ID}.jsonl`) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-account-key-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.codex', 'sessions', '2026', '01', '01');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, contents);
  return { home, file, sessionId: name.split('.')[0] };
}

test('the usage key hashes the whole account id and is not the limits key', () => {
  assert.match(KEY_A, /^sha256:[0-9a-f]{64}$/);
  assert.notEqual(KEY_A, KEY_B);
  assert.equal(codexUsageAccountKey(ACCOUNT_A.toUpperCase()), KEY_A);
  assert.notEqual(codexUsageAccountKey(`${ACCOUNT_A}0`), KEY_A, 'ids are never cut to a common length');
  assert.notEqual(codexAccountKey('user@example.com', ACCOUNT_A), KEY_A, 'limits rows hash the address too');
  for (const value of [undefined, null, '', '  ', 7, {}, [ACCOUNT_A]]) assert.equal(codexUsageAccountKey(value), '');
});

test('plain and compressed headers prove the account once and never expose its id', (t) => {
  const text = header({ creator_account_id: ACCOUNT_A }) + header({ creator_account_id: ACCOUNT_B });
  for (const [contents, suffix] of [[text, ''], [zlib.zstdCompressSync(Buffer.from(text)), '.zst']]) {
    const { file } = rollout(t, contents, `rollout-2026-01-01T10-00-00-${SESSION_ID}.jsonl${suffix}`);
    const identity = headerIdentityForFile(file);
    assert.deepEqual(identity, { id: SESSION_ID, accountKey: KEY_A }, 'only the first line is evidence');
    const opened = t.mock.method(fs, 'openSync');
    assert.equal(headerIdentityForFile(file), identity);
    assert.equal(opened.mock.callCount(), 0, 'an unchanged header is not read again');
    opened.mock.restore();
  }
});

test('a header without a usable account id leaves the session unattributed', (t) => {
  for (const payload of [{}, { creator_account_id: null }, { creator_account_id: '' }, { creator_account_id: 12 }]) {
    assert.deepEqual(headerIdentityForFile(rollout(t, header(payload)).file), { id: SESSION_ID, accountKey: '' });
  }
  const other = JSON.stringify({ type: 'event_msg', payload: { creator_account_id: ACCOUNT_A } });
  assert.equal(headerIdentityForFile(rollout(t, `${other}\n`).file).accountKey, '');
});

test('session metadata and the one-time identity pass both apply the key', (t) => {
  const { home, sessionId } = rollout(t, header({ creator_account_id: ACCOUNT_A }));
  const make = (extra) => ({ allTime: { sessions: { [`codex:${sessionId}`]: { client: 'codex', sessionId, totalTokens: 10, ...extra } } } });
  const deps = { scopedHome: true, readCodexMeta: () => new Map(), readT3Meta: () => new Map(), deferT3SessionParents: true };
  const collected = make();
  applySessionMetadata(collected, home, deps);
  assert.equal(collected.allTime.sessions[`codex:${sessionId}`].accountKey, KEY_A);
  // Saved before the key existed: the conversation id is known, the account is not.
  const upgraded = make({ nativeSessionId: SESSION_ID });
  applySessionIdentities(upgraded, home, deps);
  assert.equal(upgraded.allTime.sessions[`codex:${sessionId}`].accountKey, KEY_A);
  assert.doesNotMatch(JSON.stringify([collected, upgraded]), new RegExp(ACCOUNT_A));
});

test('merging keeps a proven account and never picks between two', () => {
  const [a, b, none] = [KEY_A, KEY_B, ''].map((key) => period(session(key)));
  assert.equal(keyOf(mergePeriods(none, a)), KEY_A);
  assert.equal(keyOf(mergePeriods(a, none, a)), KEY_A);
  for (const order of [[a, b], [b, a], [a, b, a]]) {
    const merged = mergePeriods(...order);
    assert.equal(keyOf(merged), 'mixed');
    assert.equal(keyOf(mergePeriods(period(session(KEY_A)), normalizePeriod(JSON.parse(JSON.stringify(merged))))), 'mixed', 'saving it does not lose that');
    assert.equal(merged.totalTokens, order.length * 10);
  }
  for (const value of [ACCOUNT_A, 'user@example.com', 'sha256:short', KEY_A.toUpperCase(), 5]) {
    assert.equal(keyOf(period(session(value))), undefined);
  }
});

test('archived sessions keep their account in periods and fixed ranges', () => {
  const now = new Date('2026-10-11T12:00:00Z');
  const row = period(session(KEY_A));
  const archive = JSON.parse(JSON.stringify(
    captureSessionUsageArchive(null, { periods: { today: row, month: row, allTime: row } }, now)));
  const restored = applySessionUsageArchive({ today: emptyPeriod(), month: emptyPeriod(), allTime: emptyPeriod() }, archive, { now });
  for (const name of ['today', 'month', 'allTime']) assert.equal(keyOf(restored[name]), KEY_A);

  const day = require('../../src/shared/archiveHelpers').localDay(now);
  const ranged = applySessionDayArchive({
    nativeRanges: { last7: normalizePeriod({ sessions: {} }) },
    nativeRangeWindows: { last7: { start: day, end: day } }
  }, archive, { now });
  assert.equal(keyOf(ranged.nativeRanges.last7), KEY_A);
});

test('the account key never leaves the device that read the log', () => {
  const row = { totalTokens: 10, costUsd: 1, clients: { codex: 10 }, sessions: { 'codex:s1': session(KEY_A) } };
  const record = {
    deviceId: 'device', updatedAt: '2026-11-25T01:00:00.000Z', projectsEnabled: true,
    today: row, month: row, allTime: row,
    nativeRanges: { last7: row }, nativeRangeWindows: { last7: { start: '2026-11-19', end: '2026-11-25' } }
  };
  assert.equal(keyOf(normalizeDeviceRecord(record).periods.month), KEY_A, 'the local record does hold it');
  const { ranges, pages } = encodeFixedRangeSnapshot(record, { preserveSessionTitles: true });
  assert.equal(decodeFixedRangePeriod(ranges, pages, 'last7').totalTokens, 10);
  const outputs = {
    upload: syncPayload(record, { preserveSessionTitles: true }),
    pages: [ranges, pages],
    ingress: stripSessionTextFromDeviceRecord({ ...record, nativeRanges: undefined }, { preserveSessionTitles: true }),
    export: renderExportJson({ periods: { today: row, month: row, allTime: row }, history: {} })
  };
  for (const [name, output] of Object.entries(outputs)) {
    const text = typeof output === 'string' ? output : JSON.stringify(output);
    assert.match(text, /s1/, `${name} still carries the session`);
    assert.doesNotMatch(text, /accountKey|sha256:/, name);
  }
  assert.equal(record.today.sessions['codex:s1'].accountKey, KEY_A, 'stripping does not touch the local record');
});

for (const kind of ['Node', 'Worker']) test(`${kind} hub neither stores nor serves an account key an untrusted sender adds`, async (t) => {
  const row = { totalTokens: 10, clients: { codex: 10 }, sessions: { 'codex:s1': session(KEY_A) } };
  const now = new Date().toISOString();
  const body = JSON.stringify({ deviceId: 'device', updatedAt: now, today: row, month: row, allTime: row, nativeRanges: { last7: row } });
  const headers = { 'content-type': 'application/json', authorization: 'Bearer fixture' };
  const routes = ['/api/stats'];
  const stored = new Map();
  let base = 'https://hub.invalid';
  let send;
  if (kind === 'Worker') {
    const worker = await import(pathToFileURL(path.resolve(__dirname, '../../worker/src/index.js')).href);
    const hub = new worker.HubDO({ storage: {
      async get(key) { return stored.get(key); },
      async put(key, value) { stored.set(key, value); },
      async delete(key) { stored.delete(key); },
      async list({ prefix } = {}) { return new Map([...stored].filter(([key]) => !prefix || key.startsWith(prefix))); }
    } }, { TOKEN_MONITOR_SECRET: 'fixture', PUBLIC_STATS_ENABLED: '1' });
    send = (url, options) => hub.fetch(new Request(url, options));
    routes.push('/api/public/stats');
    assert.doesNotMatch(JSON.stringify(worker.publicPeriods({ today: row })), /accountKey|sha256:/,
      'the public route drops it even from a record stored with one');
  } else {
    const { createHub } = require('../../src/hub/server');
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-account-hub-'));
    const hub = createHub({ port: 0, host: '127.0.0.1', secret: 'fixture', dataFile: path.join(directory, 'hub.sqlite') });
    await hub.start();
    t.after(async () => {
      await hub.stop();
      fs.rmSync(directory, { recursive: true, force: true });
    });
    base = `http://127.0.0.1:${hub.server.address().port}`;
    send = fetch;
  }
  assert.equal((await send(`${base}/api/ingest`, { method: 'POST', headers, body })).status, 200);
  for (const route of routes) {
    const response = await send(base + route, { headers });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /"codex:s1"/);
    assert.doesNotMatch(text, /accountKey|sha256:[0-9a-f]{64}/, route);
  }
  if (kind === 'Worker') assert.doesNotMatch(JSON.stringify([...stored]), new RegExp(KEY_A));
});
