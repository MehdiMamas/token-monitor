'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { accountRowsForPeriod, accountTag } = require('../../src/electron/renderer/accountRows');
const accountIdentityApi = require('../../src/electron/renderer/accountIdentity');
const { codexUsageAccountKey } = require('../../src/shared/providers/codex/auth');
const { attachLocalPresentationNativeViews } = require('../../src/electron/syncDisplayStats');
const { supportsBreakdown } = require('../../src/electron/renderer/fixedPeriodRanges');
const { createCodexAccountService } = require('../../src/electron/providers/codex/accountService');

const ID_A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const ID_B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const KEY_A = codexUsageAccountKey(ID_A);
const KEY_B = codexUsageAccountKey(ID_B);

const session = (client, totalTokens, costUsd, accountKey, extra = {}) => ({
  client, totalTokens, costUsd, models: { 'model-a': totalTokens }, ...(accountKey && { accountKey }), ...extra
});
const period = {
  totalTokens: 1000,
  costUsd: 10,
  unpricedTokens: 60,
  clients: { codex: 700, claude: 250 },
  sessions: {
    'codex:1': session('codex', 300, 3, KEY_A),
    'codex:2': session('codex', 100, 1, KEY_A, { unpricedTokens: 20 }),
    'codex:3': session('codex', 150, 2, KEY_B),
    'codex:4': session('codex', 50, 0.5),
    'claude:1': session('claude', 200, 2)
  }
};
const sum = (rows, field) => rows.reduce((total, row) => total + (row[field] || 0), 0);

test('proven accounts and one unknown row add up to the period and to each tool', () => {
  const rows = accountRowsForPeriod(period, { accountLabel: (key) => (key === KEY_A ? 'A' : 'B'), clientLabels: { codex: 'Codex' } });
  assert.deepEqual(rows.map(({ name, value, cost }) => [name, value, cost]), [
    ['A', 400, 4], ['B', 150, 2], ['Unknown account', 450, 4]
  ]);
  assert.equal(sum(rows, 'value'), period.totalTokens);
  assert.equal(sum(rows, 'cost'), period.costUsd);
  assert.equal(sum(rows, 'unpricedTokens'), period.unpricedTokens);
  // 50 has a session without a key and 100 never had a session row at all.
  assert.deepEqual(rows[2].accordionRows.map(({ key, name, value }) => [key, name, value]), [
    ['claude', 'claude', 250], ['codex', 'Codex', 150], ['', 'Unknown', 50]
  ]);
  const provenCodex = rows.filter((row) => row.client === 'codex').reduce((total, row) => total + row.value, 0);
  assert.equal(provenCodex + rows[2].accordionRows[1].value, period.clients.codex);
  for (const row of rows) assert.equal(sum(row.accordionRows, 'value'), row.value);
});

test('a fully proven period has no unknown row and an empty one has no rows', () => {
  const proven = { totalTokens: 300, costUsd: 0.3, clients: { codex: 300 }, sessions: {
    a: session('codex', 100, 0.1, KEY_A), b: session('codex', 200, 0.2, KEY_A)
  } };
  assert.deepEqual(accountRowsForPeriod(proven).map((row) => row.key), [KEY_A]);
  assert.deepEqual(accountRowsForPeriod({ totalTokens: 0, sessions: {} }), []);
  assert.deepEqual(accountRowsForPeriod(undefined), []);
  const unlisted = accountRowsForPeriod({ totalTokens: 5, costUsd: 1, clients: { codex: 5 } });
  assert.deepEqual(unlisted.map(({ key, value, cost }) => [key, value, cost]), [['unknown', 5, 1]]);
});

test('accounts that share a name are told apart by a short tag', () => {
  const rows = accountRowsForPeriod(period, { accountLabel: () => 'Acme' });
  assert.deepEqual(rows.slice(0, 2).map((row) => row.name), [`Acme · ${accountTag(KEY_A)}`, `Acme · ${accountTag(KEY_B)}`]);
});

function appFunction(name) {
  const source = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8').replace(/\r\n/g, '\n');
  const start = source.indexOf(`function ${name}(`);
  return source.slice(start, source.indexOf('\n}\n', start) + 3);
}

test('labels name a personal account, only the workspace of a shared one, and guess nothing else', () => {
  const personal = { accountKey: 'sha256:one', email: 'person@example.com', workspaceKind: 'personal', usageAccountKey: KEY_A };
  const member = { accountKey: 'sha256:two', email: 'member@example.com', workspaceKind: 'business', workspaceLabel: 'Acme', usageAccountKey: KEY_B };
  const label = (settings, key) => vm.runInNewContext(`${appFunction('usageAccountLabel')}; usageAccountLabel(key, 'codex');`, {
    key, state: { settings }, t: () => 'Personal', clientLabels: { codex: 'Codex' }, accountIdentityApi, accountRowsApi: { accountTag }
  });
  const settings = { codexManagedAccounts: [personal, member] };
  assert.equal(label(settings, KEY_A), 'person@example.com');
  assert.doesNotMatch(label({ ...settings, maskLimitAccountEmails: true }, KEY_A), /person@/);
  assert.equal(label({ ...settings, limitAccountPresentation: { codex: { labels: { 'sha256:one': 'Main' } } } }, KEY_A), 'Main');
  assert.equal(label(settings, KEY_B), 'Acme', 'the log does not prove which member ran it');
  assert.equal(label({ codexManagedAccounts: [] }, KEY_A), `Codex · ${accountTag(KEY_A)}`);
  assert.equal(label({ codexManagedAccounts: [personal, { ...personal, email: 'other@example.com' }] }, KEY_A), `Codex · ${accountTag(KEY_A)}`);
});

test('a Claude session takes the name of the Limits row with the same key', () => {
  const rows = [{ provider: 'claude', accountKey: KEY_A, accountEmail: 'person@example.com' },
    { provider: 'codex', accountKey: KEY_B, accountEmail: 'other@example.com' }];
  const label = (settings, key) => vm.runInNewContext(`${appFunction('usageAccountLabel')}; usageAccountLabel(key, 'claude');`, {
    key, state: { settings }, t: () => '', clientLabels: { claude: 'Claude' }, accountIdentityApi, accountRowsApi: { accountTag },
    limitProvidersForSubscriptions: () => rows
  });
  assert.equal(label({}, KEY_A), 'person@example.com');
  assert.doesNotMatch(label({ maskLimitAccountEmails: true }, KEY_A), /person@/);
  assert.equal(label({ limitAccountPresentation: { claude: { labels: { [KEY_A]: 'Main' } } } }, KEY_A), 'Main');
  assert.equal(label({}, KEY_B), `Claude \u00b7 ${accountTag(KEY_B)}`, 'another provider never names it');
});

test('the view is offered only once this device has a proven session', () => {
  const available = (stats, breakdown = 'home') => vm.runInNewContext(`${appFunction('accountViewAvailable')}; accountViewAvailable();`, {
    state: { stats, breakdown }
  });
  const local = (accountKey) => ({ deviceId: 'local', allTime: { sessions: { 'codex:1': session('codex', 10, 1, accountKey) } } });
  const attach = (lastCollectedDevice) => attachLocalPresentationNativeViews({ usageAccountsAvailable: true }, { lastCollectedDevice });
  assert.equal(available(attach(local(KEY_A))), true);
  assert.equal(available(attach(local(''))), false);
  assert.equal(available(attach(null)), false, 'a hub cannot claim it');
  assert.equal(available(null), false);
  assert.equal(available(null, 'account'), true, 'a restored view waits for the first stats');
  assert.equal(supportsBreakdown('last7', 'account', {}), false);
  assert.equal(supportsBreakdown('last7', 'account', { native: true }), true);
});

test('the renderer joins a saved Codex account to its sessions by workspace id', () => {
  const service = createCodexAccountService({ getCodexManagedAccounts: () => [
    { id: 'one', homePath: '/fixture', accountKey: 'sha256:one', email: 'person@example.com', workspaceAccountId: ID_A, workspaceKind: 'personal' }
  ] });
  const [account] = service.codexAccountsForRenderer();
  assert.equal(account.usageAccountKey, KEY_A);
  assert.notEqual(account.accountKey, KEY_A);
});
