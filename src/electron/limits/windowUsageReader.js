// @ts-check
'use strict';

const { windowUsageFigure, windowUsageKey, windowUsageScan, windowUsageStart } = require('../../shared/limits/windowUsage');

// Every scan parses the client's whole history and holds the collector's scan
// lane. A result a few minutes old is still a true lower bound for its window.
const MIN_RESCAN_MS = 5 * 60_000;
const MAX_ROWS = 64;

/**
 * Answers "what did this computer use since each of these windows started" for
 * the limit rows the renderer is showing. Results stay in memory.
 *
 * @param {{
 *   context: () => null | {
 *     usageAccountKey: (provider: string, accountKey: string) => string | Promise<string>,
 *     hasUsage: (provider: string, usageAccountKey: string) => boolean,
 *     revision: (provider: string) => string
 *   },
 *   readUsage: (request: { client: string, timeZone: string, since: string }) => Promise<any>,
 *   now?: () => number,
 *   minRescanMs?: number
 * }} deps
 */
function createWindowUsageReader({ context, readUsage, now = Date.now, minRescanMs = MIN_RESCAN_MS }) {
  /** @type {Map<string, { revision: string, at: number, usage: any }>} */
  let cache = new Map();
  /** @type {Promise<any>} */
  let queue = Promise.resolve();

  /** @param {any} rows */
  async function readNow(rows) {
    const current = context();
    if (!current) return {};
    /** @type {Record<string, any>} */
    const figures = {};
    const kept = new Map();
    for (const row of Array.isArray(rows) ? rows.slice(0, MAX_ROWS) : []) {
      const provider = String(row?.provider || '');
      const accountKey = String(row?.accountKey || '');
      const start = windowUsageStart(row, now());
      if (!provider || !accountKey || start === null) continue;
      const usageKey = await current.usageAccountKey(provider, accountKey);
      if (!usageKey || !current.hasUsage(provider, usageKey)) continue;
      const cacheKey = `${provider}|${start}`;
      let entry = kept.get(cacheKey) || cache.get(cacheKey);
      const revision = current.revision(provider);
      if (!entry || (entry.revision !== revision && now() - entry.at >= minRescanMs)) {
        let usage = null;
        try {
          usage = await readUsage({ client: provider, ...windowUsageScan(start) }) || null;
        } catch (_) { /* Keep the last answer; the next revision retries. */ }
        entry = { revision, at: now(), usage: usage || entry?.usage || null };
      }
      kept.set(cacheKey, entry);
      const figure = windowUsageFigure(entry.usage, usageKey);
      if (figure) figures[windowUsageKey(provider, accountKey, start)] = figure;
    }
    // Windows nobody shows any more have reset or moved.
    cache = kept;
    return figures;
  }

  return {
    /** @param {any} rows @returns {Promise<Record<string, any>>} */
    read(rows) {
      const result = queue.then(() => readNow(rows));
      queue = result.catch(() => {});
      return result;
    }
  };
}

module.exports = { createWindowUsageReader };
