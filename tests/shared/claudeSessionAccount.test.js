'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { sessionAccountKey, claudeAccountKey, claudeStableIdentity } = require('../../src/shared/providers/claude/accountIdentity');
const { fetchClaudeLimits } = require('../../src/shared/providers/claude/limits');
const { summarizeWindowPeriod, windowUsageFigure } = require('../../src/shared/limits/windowUsage');
const { mergePeriods, normalizePeriod } = require('../../src/shared/usage');
const { accountRowsForPeriod } = require('../../src/electron/renderer/accountRows');
const { applySessionIdentities, applySessionMetadata } = require('../../src/shared/sessionMetadata');

const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const ACCOUNT_B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const ORG = 'cccccccc-0000-4000-8000-00000000000c';
const keyFor = (account) => claudeAccountKey(claudeStableIdentity(account, ORG));
const KEY_A = keyFor(ACCOUNT_A);

const line = (entry) => `${JSON.stringify(entry)}\n`;
const owner = (accountUuid, organizationUuid = ORG) => line({ type: 'session-owner', sessionId: SESSION_ID, accountUuid, organizationUuid });
const bridge = (account) => line({ type: 'bridge-session', ownerAccountUuid: account, ownerOrganizationUuid: ORG });
const credential = (accountUuid) => line({ type: 'attachment', attachment: { type: 'credential_org', accountUuid, organizationUuid: ORG } });
const filler = (bytes) => line({ type: 'user', message: { role: 'user', content: 'x'.repeat(1000) } }).repeat(Math.ceil(bytes / 1050));

function transcript(t, contents) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-claude-account-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.claude', 'projects', 'fixture');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${SESSION_ID}.jsonl`);
  fs.writeFileSync(file, contents);
  return { home, file };
}

test('each account record proves the session, alone or with the others', (t) => {
  for (const text of [owner(ACCOUNT_A), bridge(ACCOUNT_A), credential(ACCOUNT_A),
    owner(ACCOUNT_A) + filler(2000) + credential(ACCOUNT_A) + bridge(ACCOUNT_A)]) {
    assert.equal(sessionAccountKey(transcript(t, text).file), KEY_A);
  }
});

test('the session key is the key of that account\'s Limits row', async (t) => {
  const row = await fetchClaudeLimits({}, {
    env: {}, platform: 'linux', claudeCredentialPath: '/fixture/credentials.json',
    stat: async () => ({ mtimeMs: 1 }),
    readFile: async () => JSON.stringify({ claudeAiOauth: { accessToken: 'fixture', expiresAt: Date.now() + 86_400_000 } }),
    fetch: async (url) => ({ ok: true, json: async () => url.endsWith('/api/oauth/profile')
      ? { account: { uuid: ACCOUNT_A, email: 'user@example.com' }, organization: { uuid: ORG } }
      : { five_hour: { utilization: 5 } } })
  });
  assert.equal(row.status, 'ok');
  assert.equal(sessionAccountKey(transcript(t, owner(ACCOUNT_A)).file), row.accountKey);
});

test('incomplete ids and quoted records prove nothing', (t) => {
  const quoted = owner(ACCOUNT_A).trim();
  for (const text of [
    owner(ACCOUNT_A, null),
    owner('user@example.com'),
    line({ type: 'user', message: { role: 'user', content: quoted } }),
    line({ type: 'user', accountUuid: ACCOUNT_A, organizationUuid: ORG }),
    line({ type: 'attachment', attachment: { type: 'file', accountUuid: ACCOUNT_A, organizationUuid: ORG } }),
    quoted.slice(0, -5),
    ''
  ]) assert.equal(sessionAccountKey(transcript(t, text).file), '', text.slice(0, 80));
  assert.equal(sessionAccountKey(path.join(os.tmpdir(), 'tm-no-such-file.jsonl')), '');
});

test('a huge transcript is read at both ends and an appended one only at its end', (t) => {
  const { file } = transcript(t, owner(ACCOUNT_A) + filler(6 * 1024 * 1024));
  let bytes = 0;
  const counting = { ...fs, readSync: (...args) => { const count = fs.readSync(...args); bytes += count; return count; } };
  assert.equal(sessionAccountKey(file, counting), KEY_A);
  assert.equal(bytes, 4 * 1024 * 1024);

  bytes = 0;
  assert.equal(sessionAccountKey(file, counting), KEY_A);
  assert.equal(bytes, 0, 'an unchanged file is not read again');

  // The record arrives in two writes, as a poll between them would see it.
  const record = owner(ACCOUNT_B);
  fs.appendFileSync(file, record.slice(0, 40));
  assert.equal(sessionAccountKey(file, counting), KEY_A);
  fs.appendFileSync(file, record.slice(40));
  assert.equal(sessionAccountKey(file, counting), 'mixed', 'a second account revokes the first');
  assert.ok(bytes < 16 * 1024, `${bytes} bytes read for two appends`);
});

test('two accounts are mixed, also across the Remote Control copy, and a saved key does not come back', (t) => {
  assert.equal(sessionAccountKey(transcript(t, owner(ACCOUNT_A) + credential(ACCOUNT_B)).file), 'mixed');
  const { home, file } = transcript(t, owner(ACCOUNT_A));
  const dir = path.join(path.dirname(file), SESSION_ID, 'remote-control');
  fs.mkdirSync(dir, { recursive: true });
  const copy = path.join(dir, path.basename(file));
  fs.writeFileSync(copy, credential(ACCOUNT_A));
  for (const either of [file, copy]) assert.equal(sessionAccountKey(either), KEY_A);
  fs.appendFileSync(copy, owner(ACCOUNT_B));
  for (const either of [file, copy]) assert.equal(sessionAccountKey(either), 'mixed');

  const row = (accountKey) => ({ client: 'claude', sessionId: SESSION_ID, totalTokens: 10, ...(accountKey && { accountKey }) });
  const periods = { period: { sessions: { [`claude:${SESSION_ID}`]: row() } } };
  applySessionIdentities(periods, home, { scopedHome: true, deferT3SessionParents: true });
  const make = (session) => normalizePeriod({ totalTokens: 10, clients: { claude: 10 }, sessions: { [`claude:${SESSION_ID}`]: session } });
  const fresh = make(periods.period.sessions[`claude:${SESSION_ID}`]);
  for (const order of [[make(row(KEY_A)), fresh], [fresh, make(row(KEY_A))]]) {
    assert.equal(mergePeriods(...order).sessions[`claude:${SESSION_ID}`].accountKey, 'mixed');
  }
  assert.equal(windowUsageFigure(summarizeWindowPeriod(fresh, 'claude'), KEY_A), null);
  const rows = accountRowsForPeriod(fresh, { unknownAccountLabel: 'Unknown account' });
  assert.deepEqual(rows.map((entry) => [entry.name, entry.value]), [['Unknown account', 10]]);
});

test('a rewritten transcript forgets the account it used to name', (t) => {
  const { file } = transcript(t, owner(ACCOUNT_A) + filler(5000));
  assert.equal(sessionAccountKey(file), KEY_A);
  fs.writeFileSync(file, owner(ACCOUNT_B));
  assert.equal(sessionAccountKey(file), keyFor(ACCOUNT_B));
});

test('session metadata and the one-time identity pass apply the key and no raw id', (t) => {
  const { home } = transcript(t, owner(ACCOUNT_A));
  const make = () => ({ allTime: { sessions: { [`claude:${SESSION_ID}`]: { client: 'claude', sessionId: SESSION_ID, totalTokens: 10 } } } });
  const deps = { scopedHome: true, readT3Meta: () => new Map(), deferT3SessionParents: true };
  for (const apply of [applySessionMetadata, applySessionIdentities]) {
    const periods = make();
    apply(periods, home, deps);
    assert.equal(periods.allTime.sessions[`claude:${SESSION_ID}`].accountKey, KEY_A, apply.name);
    assert.doesNotMatch(JSON.stringify(periods), new RegExp(`${ACCOUNT_A}|${ORG}`));
  }
});
