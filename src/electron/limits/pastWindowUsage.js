// @ts-check
'use strict';

const { accountRangeUsage } = require('../../shared/limits/windowUsage');

// Finished windows do not change, but a transcript can still arrive late.
const MAX_AGE_MS = 60 * 60_000;
const RETRY_MS = 5 * 60_000;

/**
 * What this computer used inside finished limit windows. The answer comes from
 * memory at once; missing windows are scanned in the background, and `onChange`
 * says when to ask again. Nothing is stored or published.
 *
 * @param {{
 *   context: () => null | { usageAccountKey: (provider: string, accountKey: string) => string | Promise<string> },
 *   readUsage: (request: { client: string, ranges: { start: number, end: number }[] }) => Promise<any>,
 *   onChange: () => void,
 *   now?: () => number
 * }} deps
 */
function createPastWindowUsage({ context, readUsage, onChange, now = Date.now }) {
  /** @type {Map<string, { at: number, usage: any }>} */
  const cache = new Map();
  /** @type {Set<string>} */
  const pending = new Set();

  /** @param {string} client @param {{ start: number, end: number }} range */
  const keyOf = (client, { start, end }) => `${client}|${start}|${end}`;

  /** @param {string} client @param {{ start: number, end: number }[]} ranges */
  async function scan(client, ranges) {
    for (const range of ranges) pending.add(keyOf(client, range));
    let usages = null;
    try { usages = await readUsage({ client, ranges: ranges.map(({ start, end }) => ({ start, end })) }); }
    catch (_) { /* Keep the last answer and retry later. */ }
    const at = now();
    ranges.forEach((range, index) => {
      const key = keyOf(client, range);
      pending.delete(key);
      const usage = usages?.[index] || cache.get(key)?.usage || null;
      cache.set(key, { at, usage });
    });
    for (const [key, entry] of cache) if (at - entry.at > 24 * MAX_AGE_MS) cache.delete(key);
    onChange();
  }

  return {
    /**
     * @param {string} provider @param {string} accountKey
     * @param {{ start: number, end: number }[]} windows
     * @returns {Promise<any[]>} per window: `{ state: 'pending' | 'unknown' }`, or `known` with its figures
     */
    async read(provider, accountKey, windows) {
      const current = context();
      const usageKey = current && accountKey ? await current.usageAccountKey(provider, accountKey) : '';
      if (!usageKey) return windows.map(() => ({ state: current ? 'unknown' : 'pending' }));
      const due = windows.filter((window) => {
        const key = keyOf(provider, window);
        const entry = cache.get(key);
        return !pending.has(key) && (!entry || now() - entry.at >= (entry.usage ? MAX_AGE_MS : RETRY_MS));
      });
      if (due.length) scan(provider, due);
      return windows.map((window) => {
        const entry = cache.get(keyOf(provider, window));
        if (entry?.usage) return { state: 'known', ...accountRangeUsage(entry.usage, usageKey) };
        return { state: pending.has(keyOf(provider, window)) ? 'pending' : 'unknown' };
      });
    }
  };
}

module.exports = { createPastWindowUsage };
