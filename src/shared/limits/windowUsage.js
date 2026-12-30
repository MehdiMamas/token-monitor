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
  const DAY_MS = 24 * HOUR_MS;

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

  // The whole UTC hours inside a finished window, or null when it has none.
  /** @param {{ start: number, end: number }} range */
  function wholeHours({ start, end }) {
    const from = Math.ceil(start / HOUR_MS) * HOUR_MS;
    const to = Math.floor(end / HOUR_MS) * HOUR_MS;
    return from < to ? { from, to } : null;
  }

  // Full 24-hour stretches from the window's start, to find the ones without
  // logs. Rounding to whole hours can cost the last one an hour; it still counts.
  /** @param {{ from: number, to: number }} hours */
  function wholeDays({ from, to }) {
    return Array.from({ length: Math.floor((to - from + HOUR_MS) / DAY_MS) }, (_, index) => from + index * DAY_MS);
  }

  // The scans that cover finished windows, one per hour of the day their ends
  // fall on. Each end becomes "everything before it": the past no longer
  // changes, so counts from different scans can be subtracted.
  /** @param {{ start: number, end: number }[]} ranges */
  function windowRangeScans(ranges) {
    /** @type {Map<string, Map<string, { name: string, since: string, until: string }>>} */
    const zones = new Map();
    /** @param {string} name @param {number} at @param {boolean} day */
    const add = (name, at, day) => {
      const { timeZone, since } = windowUsageScan(at);
      const before = new Date(Date.parse(since) - DAY_MS).toISOString().slice(0, 10);
      if (!zones.has(timeZone)) zones.set(timeZone, new Map());
      zones.get(timeZone)?.set(name, day ? { name, since, until: since } : { name, since: '', until: before });
    };
    for (const range of ranges) {
      const hours = wholeHours(range);
      if (!hours) continue;
      add(`before${hours.from}`, hours.from, false);
      add(`before${hours.to}`, hours.to, false);
      for (const day of wholeDays(hours)) add(`day${day}`, day, true);
    }
    return [...zones].map(([timeZone, windows]) => ({ timeZone, windows: [...windows.values()] }));
  }

  // One finished window's sessions, holding only what they used inside it, and
  // how many of its whole days have no logs. `periods` is keyed by scan window.
  /** @param {{ start: number, end: number }} range @param {Record<string, any>} periods */
  function windowRangePeriod(range, periods) {
    const hours = wholeHours(range);
    const before = hours && periods[`before${hours.from}`];
    const until = hours && periods[`before${hours.to}`];
    if (!hours || !before || !until) return null;
    /** @type {Record<string, any>} */
    const sessions = {};
    for (const [key, session] of Object.entries(until.sessions || {})) {
      const earlier = before.sessions?.[key];
      /** @param {string} field */
      const inside = (field) => Math.max(0, (Number(session[field]) || 0) - (Number(earlier?.[field]) || 0));
      const totalTokens = inside('totalTokens');
      if (totalTokens > 0) sessions[key] = { ...session, totalTokens, costUsd: inside('costUsd'), unpricedTokens: inside('unpricedTokens') };
    }
    const days = wholeDays(hours);
    return {
      sessions,
      totalTokens: Math.max(0, (Number(until.totalTokens) || 0) - (Number(before.totalTokens) || 0)),
      days: days.length,
      quietDays: days.filter((day) => !(Number(periods[`day${day}`]?.totalTokens) > 0)).length
    };
  }

  // The same, reduced to numbers per proven account. Tokens without one stay
  // apart, because they can be anybody's.
  /** @param {any} period @param {string} client */
  function summarizeRangePeriod(period, client) {
    if (!period) return null;
    /** @type {Record<string, { tokens: number, costUsd: number, unpricedTokens: number }>} */
    const accounts = {};
    let proven = 0;
    for (const session of Object.values(period.sessions)) {
      if (session.client !== client || !session.accountKey || session.accountKey === 'mixed') continue;
      const account = accounts[session.accountKey] ||= { tokens: 0, costUsd: 0, unpricedTokens: 0 };
      account.tokens += session.totalTokens;
      account.costUsd += session.costUsd;
      account.unpricedTokens += session.unpricedTokens;
      proven += session.totalTokens;
    }
    return { accounts, unattributedTokens: Math.max(0, period.totalTokens - proven), days: period.days, quietDays: period.quietDays };
  }

  /** @param {any} usage @param {string} usageAccountKey */
  function accountRangeUsage({ accounts, ...usage }, usageAccountKey) {
    return { tokens: 0, costUsd: 0, unpricedTokens: 0, ...accounts[usageAccountKey], ...usage };
  }

  return { accountRangeUsage, summarizeRangePeriod, windowRangePeriod, windowRangeScans, summarizeWindowPeriod, windowUsageFigure, windowUsageKey, windowUsageScan, windowUsageStart };
});
