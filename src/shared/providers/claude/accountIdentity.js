'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { hashKey } = require('../../hashKey');
const { MIXED_ACCOUNTS } = require('../../usage');

// Evidence sits at the start of a transcript and is repeated as it grows, so a
// huge file is read at both ends only. That keeps the first scan of a long
// history bounded without parsing every message.
const EDGE_BYTES = 2 * 1024 * 1024;
const MAX_RECORD_BYTES = 64 * 1024;
const RECORD_OVERLAP_BYTES = 4 * 1024;
const MARKER = Buffer.from('ccountUuid"');
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// Only hashed keys are kept per path; raw ids never leave this reader.
const accountCache = new Map();
/** @type {ReadonlySet<string>} */
const NO_KEYS = new Set();

function claudeStableIdentity(accountId, organizationId, accountEmail) {
  if (accountId && organizationId) return `account:${accountId}:organization:${organizationId}`;
  if (accountId) return `account:${accountId}`;
  if (organizationId) return `organization:${organizationId}`;
  return accountEmail;
}

function claudeAccountKey(stableIdentity) {
  return hashKey('claude-account', stableIdentity);
}

// The account and organization a transcript record proves, or null. Records are
// matched by their own type, so the same words inside a message prove nothing.
function recordAccount(entry) {
  if (entry?.type === 'session-owner') return [entry.accountUuid, entry.organizationUuid];
  if (entry?.type === 'bridge-session') return [entry.ownerAccountUuid, entry.ownerOrganizationUuid];
  if (entry?.type === 'attachment' && entry.attachment?.type === 'credential_org') {
    return [entry.attachment.accountUuid, entry.attachment.organizationUuid];
  }
  return null;
}

function collectAccountKeys(bytes, startsRecord, keys) {
  let from = 0;
  let at;
  while ((at = bytes.indexOf(MARKER, from)) !== -1) {
    const previous = bytes.lastIndexOf(0x0a, at);
    const newline = bytes.indexOf(0x0a, at);
    const end = newline === -1 ? bytes.length : newline;
    from = end;
    // A record cut by the start of the range cannot be parsed.
    if ((previous === -1 && !startsRecord) || end - previous > MAX_RECORD_BYTES) continue;
    try {
      const ids = recordAccount(JSON.parse(bytes.toString('utf8', previous + 1, end)));
      // Limits rows hash both ids. One alone would look like a second account.
      if (ids?.every((id) => typeof id === 'string' && UUID.test(id))) {
        keys.add(claudeAccountKey(claudeStableIdentity(...ids)));
      }
    } catch (_) { /* A record still being written, or not a record. */ }
  }
}

function readRange(fd, start, end, keys, fsApi) {
  const buffer = Buffer.allocUnsafe(end - start);
  let length = 0;
  while (length < buffer.length) {
    const count = fsApi.readSync(fd, buffer, length, buffer.length - length, start + length);
    if (count <= 0) break;
    length += count;
  }
  collectAccountKeys(buffer.subarray(0, length), start === 0, keys);
}

function statIdentity(stat) {
  return `${String(stat.dev ?? '')}:${String(stat.ino ?? '')}`;
}

function fileState(stat) {
  return { identity: statIdentity(stat), size: stat.size, mtimeMs: stat.mtimeMs };
}

/**
 * The limits account keys of every account a transcript names. An appended file
 * is read only from where the last read ended. `known` is the file's state from a
 * reader that just checked it, to save a second stat.
 *
 * @param {string} file
 * @param {typeof fs} [fsApi]
 * @param {{ identity: string, size: number, mtimeMs: number }} [known]
 */
function accountKeysForFile(file, fsApi = fs, known) {
  let fd;
  try {
    const stat = known || fileState(fsApi.statSync(file));
    const cached = accountCache.get(file);
    const same = cached?.identity === stat.identity;
    if (!same || cached.size !== stat.size || cached.mtimeMs !== stat.mtimeMs) {
      const appended = same && stat.size > cached.size;
      const keys = new Set(appended ? cached.keys : []);
      const tail = Math.max(0, stat.size - EDGE_BYTES);
      fd = fsApi.openSync(file, 'r');
      if (appended) {
        readRange(fd, Math.max(tail, cached.size - RECORD_OVERLAP_BYTES, 0), stat.size, keys, fsApi);
      } else if (stat.size <= 2 * EDGE_BYTES) {
        readRange(fd, 0, stat.size, keys, fsApi);
      } else {
        readRange(fd, 0, EDGE_BYTES, keys, fsApi);
        readRange(fd, tail, stat.size, keys, fsApi);
      }
      accountCache.set(file, { identity: stat.identity, size: stat.size, mtimeMs: stat.mtimeMs, keys });
    }
    return accountCache.get(file).keys;
  } catch (_) {
    return NO_KEYS;
  } finally {
    if (fd !== undefined) fsApi.closeSync(fd);
  }
}

// Remote Control keeps a second transcript of a session, with the same name, in
// `<session>/remote-control/`. Usage in both counts for the session.
function twinTranscript(file) {
  const dir = path.dirname(file);
  const name = path.basename(file);
  return path.basename(dir) === 'remote-control'
    ? path.join(dir, '..', '..', name)
    : path.join(dir, path.basename(name, '.jsonl'), 'remote-control', name);
}

/**
 * The account key of a session from either transcript: '' without evidence, and
 * `mixed` when they name more than one account.
 *
 * @param {string} file
 * @param {typeof fs} [fsApi]
 * @param {{ identity: string, size: number, mtimeMs: number }} [known]
 */
function sessionAccountKey(file, fsApi = fs, known) {
  const keys = new Set([...accountKeysForFile(file, fsApi, known), ...accountKeysForFile(twinTranscript(file), fsApi)]);
  return keys.size > 1 ? MIXED_ACCOUNTS : [...keys][0] || '';
}

module.exports = { sessionAccountKey, claudeAccountKey, claudeStableIdentity, statIdentity };
