// @ts-check
'use strict';

// What this computer used since a limit window started: the pure rules. The
// collector runs the scan, main joins accounts, and the renderer only formats.
//
// The scanner's per-session report counts by calendar day, so a window start is
// turned into a midnight: some fixed-offset zone has its midnight at every UTC
// hour. Fixed offsets have no DST, and UTC hours are real elapsed time.
/** @param {any} root @param {any} factory */
(function exposeLimitWindowUsage(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TokenMonitorLimitWindowUsage = api;
})(/** @type {any} */ (typeof window !== 'undefined' ? window : globalThis), function createLimitWindowUsageApi() {
  const MINUTE_MS = 60_000;
  const HOUR_MS = 60 * MINUTE_MS;

  // First whole UTC hour inside the window, or null when there is no figure to
  // show. The part of an hour before it is left out, so the figure can only be
  // too low. A window that has not reached its first whole hour has none yet.
  /** @param {any} window @param {number} nowMs @returns {number | null} */
  function windowUsageStart(window, nowMs) {
    const resetsAt = Date.parse(window?.resetsAt || '');
    const minutes = Number(window?.windowMinutes);
    if (!Number.isFinite(resetsAt) || resetsAt <= nowMs || !(minutes > 0) || !Number.isFinite(minutes)) return null;
    const start = Math.ceil((resetsAt - minutes * MINUTE_MS) / HOUR_MS) * HOUR_MS;
    return start < nowMs ? start : null;
  }

  // The zone and day whose local midnight is `startMs`, a whole UTC hour.
  /** @param {number} startMs @returns {{ timeZone: string, since: string }} */
  function windowUsageScan(startMs) {
    const hour = new Date(startMs).getUTCHours();
    const offset = hour <= 12 ? -hour : 24 - hour;
    // POSIX names carry the opposite sign: Etc/GMT+5 is UTC-5.
    const suffix = offset === 0 ? '' : offset < 0 ? `+${-offset}` : `-${offset}`;
    return {
      timeZone: `Etc/GMT${suffix}`,
      since: new Date(startMs + offset * HOUR_MS).toISOString().slice(0, 10)
    };
  }

  /** @param {string} provider @param {string} accountKey @param {number} startMs */
  function windowUsageKey(provider, accountKey, startMs) {
    return `${provider}|${accountKey}|${startMs}`;
  }

  // One client's scanned period, reduced to numbers and the accounts behind
  // them. `unattributed` covers sessions without a proven account and any usage
  // the report did not tie to a session.
  /** @param {any} period @param {string} client */
  function summarizeWindowPeriod(period, client) {
    const accountKeys = new Set();
    let sessionTokens = 0;
    let unattributed = false;
    for (const session of Object.values(period?.sessions || {})) {
      if (session?.client !== client) {
        unattributed = true;
        continue;
      }
      sessionTokens += Number(session.totalTokens) || 0;
      if (session.accountKey && session.accountKey !== 'mixed') accountKeys.add(session.accountKey);
      else unattributed = true;
    }
    const tokens = Number(period?.totalTokens) || 0;
    return {
      tokens,
      costUsd: Number(period?.costUsd) || 0,
      unpricedTokens: Number(period?.unpricedTokens) || 0,
      accountKeys: [...accountKeys],
      unattributed: unattributed || sessionTokens !== tokens
    };
  }

  // The limit counts one account, so usage is only its usage when every session
  // in the window is proven to be that account's. Anything else shows nothing.
  /** @param {any} usage @param {string} usageAccountKey */
  function windowUsageFigure(usage, usageAccountKey) {
    if (!usage || !usageAccountKey || usage.unattributed || !(usage.tokens > 0)) return null;
    if (usage.accountKeys.length !== 1 || usage.accountKeys[0] !== usageAccountKey) return null;
    return { tokens: usage.tokens, costUsd: usage.costUsd, unpricedTokens: usage.unpricedTokens };
  }

  return { summarizeWindowPeriod, windowUsageFigure, windowUsageKey, windowUsageScan, windowUsageStart };
});
