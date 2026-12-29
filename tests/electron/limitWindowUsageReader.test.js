'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createWindowUsageReader } = require('../../src/electron/limits/windowUsageReader');
const { createCodexAccountService } = require('../../src/electron/providers/codex/accountService');
const { codexAccountKey, codexUsageAccountKey } = require('../../src/shared/providers/codex/auth');

const MINUTE = 60_000;
const row = (accountKey, resetsAt = '2026-05-10T14:00:00Z', windowMinutes = 300) => ({
  provider: 'codex', accountKey, resetsAt, windowMinutes
});

function harness(overrides = {}) {
  const state = {
    now: Date.parse('2026-05-10T12:00:00Z'),
    revision: '1',
    ready: true,
    seen: new Set(['use-a', 'use-b']),
    usage: { tokens: 10, costUsd: 1, unpricedTokens: 0, accountKeys: ['use-a'], unattributed: false },
    reads: [],
    ...overrides
  };
  const reader = createWindowUsageReader({
    now: () => state.now,
    context: () => state.ready ? {
      usageAccountKey: async (_provider, key) => ({ a: 'use-a', b: 'use-b' })[key] || '',
      hasUsage: (_provider, key) => state.seen.has(key),
      revision: () => state.revision
    } : null,
    readUsage: async (request) => {
      state.reads.push(request);
      if (state.usage instanceof Error) throw state.usage;
      return state.usage;
    }
  });
  return { state, read: (...rows) => reader.read(rows) };
}

test('one scan answers every account that shares a window start', async () => {
  const { state, read } = harness();
  const figures = await read(row('a'), row('b'));
  assert.deepEqual(Object.values(figures), [{ tokens: 10, costUsd: 1, unpricedTokens: 0 }]);
  assert.match(Object.keys(figures)[0], /^codex\|a\|/);
  assert.deepEqual(state.reads, [{ client: 'codex', timeZone: 'Etc/GMT+9', since: '2026-05-10' }]);
});

test('a result is reused until usage changes, and then for a few minutes more', async () => {
  const { state, read } = harness();
  await read(row('a'));
  state.now += 60 * MINUTE;
  await read(row('a'));
  assert.equal(state.reads.length, 1, 'no new usage, no scan');
  state.now = Date.parse('2026-05-10T12:00:00Z') + MINUTE;
  state.revision = '2';
  await read(row('a'));
  assert.equal(state.reads.length, 1, 'watch ticks do not each scan');
  state.now += 5 * MINUTE;
  await read(row('a'));
  assert.equal(state.reads.length, 2);
});

test('a manual reset reads the new window at once', async () => {
  const { state, read } = harness();
  await read(row('a'));
  await read(row('a', '2026-05-10T16:00:00Z'));
  assert.deepEqual(state.reads.map(({ timeZone }) => timeZone), ['Etc/GMT+9', 'Etc/GMT+11']);
});

test('rows that cannot have a figure never scan', async () => {
  const { state, read } = harness({ seen: new Set(['use-b']) });
  assert.deepEqual(await read(
    row('a'), row('unknown'), row(''), row('b', '2026-05-10T14:00:00Z', null), row('b', '2026-05-09T14:00:00Z'), null
  ), {});
  state.ready = false;
  assert.deepEqual(await read(row('b')), {});
  assert.equal(state.reads.length, 0);
});

test('a failed scan keeps the last figure and waits before trying again', async () => {
  const { state, read } = harness();
  const first = await read(row('a'));
  state.usage = new Error('scan failed');
  state.revision = '2';
  state.now += 6 * MINUTE;
  assert.deepEqual(await read(row('a')), first);
  await read(row('a'));
  assert.equal(state.reads.length, 2);
});

test('overlapping requests never scan side by side', async () => {
  const { state, read } = harness();
  await Promise.all([read(row('a')), read(row('a'))]);
  assert.equal(state.reads.length, 1);
});

test('a limits row joins usage through a saved or signed-in workspace, never by guess', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-window-usage-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const saved = 'aaaaaaaa-0000-4000-8000-00000000000a';
  const live = 'bbbbbbbb-0000-4000-8000-00000000000b';
  const claims = Buffer.from(JSON.stringify({ email: 'live@example.com' })).toString('base64url');
  fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ tokens: { id_token: `x.${claims}.x`, account_id: live } }));
  const service = createCodexAccountService({
    env: { CODEX_HOME: home },
    getUserDataPath: () => home,
    getCodexManagedAccounts: () => [{
      id: 'saved', email: 'saved@example.com', workspaceAccountId: saved, homePath: path.join(home, 'saved'),
      accountKey: codexAccountKey('saved@example.com', saved)
    }]
  });
  const key = (accountKey) => service.codexUsageAccountKeyForLimits(accountKey);
  assert.equal(await key(codexAccountKey('saved@example.com', saved)), codexUsageAccountKey(saved));
  assert.equal(await key(codexAccountKey('live@example.com', live)), codexUsageAccountKey(live));
  assert.equal(await key(codexAccountKey('other@example.com', live)), '', 'another member of the workspace');
  assert.equal(await key(''), '');
  fs.rmSync(path.join(home, 'auth.json'));
  assert.equal(await key(codexAccountKey('live@example.com', live)), '');
});
