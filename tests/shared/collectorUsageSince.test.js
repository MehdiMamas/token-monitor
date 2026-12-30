'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { startCollector } = require('../../src/shared/collector');
const { codexUsageAccountKey } = require('../../src/shared/providers/codex/auth');

const ID = '01a128e7-84b0-7443-9d1d-af0368c81583';
const SESSION = `rollout-2026-05-10T10-00-00-${ID}`;
const REQUEST = { client: 'codex', timeZone: 'Etc/GMT+9', since: '2026-05-10' };

function harness(t, scan, runTokscaleWindows) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-usage-since-'));
  const dir = path.join(homeDir, '.codex', 'sessions', '2026', '05', '10');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${SESSION}.jsonl`),
    `${JSON.stringify({ type: 'session_meta', payload: { id: ID, creator_account_id: 'fixture-account' } })}\n`);
  const state = { calls: [], active: 0, maxActive: 0, updates: 0 };
  const collector = startCollector({
    clients: 'codex', allTimeSince: '2024-01-01', commandTimeoutMs: 5000, deviceId: 'usage-since-test',
    agentVersion: 'test', historyEnabled: false, dailyHistoryArchiveEnabled: false, projectsEnabled: false,
    wslScanEnabled: false, watchEnabled: false, anchorPersistenceEnabled: false, homeDir,
    sessionMetadataDeps: { scopedHome: true, env: {} },
    onUpdate: () => { state.updates += 1; },
    ...(runTokscaleWindows ? { runTokscaleWindows } : {}),
    runTokscale: async (input) => {
      state.calls.push(input);
      state.active += 1;
      state.maxActive = Math.max(state.maxActive, state.active);
      try { return await scan(input); } finally { state.active -= 1; }
    }
  });
  t.after(async () => {
    collector.stop();
    await collector.whenIdle();
    fs.rmSync(homeDir, { recursive: true, force: true });
  });
  return { collector, state };
}

const report = { entries: [
  { client: 'codex', sessionId: SESSION, model: 'gpt-5', input: 60, output: 40, cost: 2 }
] };
const pause = () => new Promise((resolve) => setTimeout(resolve, 5));

test('a window read counts one client from the asked day and names its accounts', async (t) => {
  const { collector, state } = harness(t, () => report);
  await collector.whenIdle();
  const updates = state.updates;
  const usage = await collector.readUsageSince(REQUEST);
  assert.deepEqual(usage, {
    tokens: 100, costUsd: 2, unpricedTokens: 0, unattributed: false,
    accountKeys: [codexUsageAccountKey('fixture-account')]
  });
  const call = state.calls.at(-1);
  assert.deepEqual([call.clients, call.flags, call.timeZone], ['codex', ['--since', '2026-05-10'], 'Etc/GMT+9']);
  assert.equal(state.updates, updates, 'the read publishes nothing');
  assert.equal(await collector.readUsageSince({ ...REQUEST, client: 'claude' }), null, 'untracked client');
});

test('window reads and ticks never scan at the same time', async (t) => {
  const { collector, state } = harness(t, async () => { await pause(); return report; });
  await Promise.all([
    collector.readUsageSince(REQUEST),
    collector.tick('manual'),
    collector.readUsageSince(REQUEST),
    collector.tick('manual')
  ]);
  await collector.whenIdle();
  assert.equal(state.maxActive, 1);
  assert.equal(state.calls.filter(({ timeZone }) => timeZone === 'Etc/GMT+9').length, 2);
});

test('a failed read releases the scan lane', async (t) => {
  const { collector } = harness(t, ({ timeZone }) => {
    if (timeZone === 'Etc/GMT+9') throw new Error('scan failed');
    return report;
  });
  await assert.rejects(collector.readUsageSince(REQUEST), /scan failed/);
  assert.equal(await collector.tick('manual'), true);
});

test('stopping aborts a window read and waits for it', async (t) => {
  const { collector, state } = harness(t, ({ timeZone, signal }) => timeZone !== 'Etc/GMT+9' ? report
    : new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })));
  await collector.whenIdle();
  const read = assert.rejects(collector.readUsageSince(REQUEST));
  await pause();
  assert.equal(state.active, 1);
  collector.stop();
  await collector.whenIdle();
  assert.equal(state.active, 0);
  await read;
  assert.equal(await collector.readUsageSince(REQUEST), null);
});

test('finished windows are read in one go and subtract what came before them', async (t) => {
  const scans = [];
  const { collector } = harness(t, () => report, async (input) => {
    scans.push(input);
    return Object.fromEntries(input.windows.map(({ name, until }) => [name, until < '2026-05-10' ? { entries: [] } : report]));
  });
  await collector.whenIdle();
  const start = Date.parse('2026-05-10T09:00:00Z');
  const usage = await collector.readUsageBetween({ client: 'codex', ranges: [{ start, end: start + 86400_000 }] });
  assert.deepEqual(usage, [{
    accounts: { [codexUsageAccountKey('fixture-account')]: { tokens: 100, costUsd: 2, unpricedTokens: 0 } },
    unattributedTokens: 0, days: 1, quietDays: 0
  }]);
  assert.deepEqual(scans.map(({ clients, timeZone }) => [clients, timeZone]).filter(([, zone]) => zone.startsWith('Etc/')),
    [['codex', 'Etc/GMT+9']]);
});

test('a scanner without several windows gives no past usage', async (t) => {
  const { collector } = harness(t, () => report);
  await collector.whenIdle();
  const start = Date.parse('2026-05-10T09:00:00Z');
  assert.equal(await collector.readUsageBetween({ client: 'codex', ranges: [{ start, end: start + 86400_000 }] }), null);
});
