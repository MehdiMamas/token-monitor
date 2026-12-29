// @ts-check
'use strict';

(function exposeAccountRows(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) /** @type {any} */ (root).TokenMonitorAccountRows = api;
})(typeof window !== 'undefined' ? window : null, function createAccountRowsApi() {
  const UNKNOWN_KEY = 'unknown';

  // Enough of the hash to tell two rows apart, for display only.
  /** @param {string} key */
  function accountTag(key) {
    return `#${key.slice(7, 13)}`;
  }

  /** @param {unknown} value */
  function count(value) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(0, number) : 0;
  }

  /** @param {Record<string, number>} counts @param {string} key @param {number} value */
  function add(counts, key, value) {
    if (key && value > 0) counts[key] = (counts[key] || 0) + value;
  }

  /**
   * @param {Record<string, number>} counts
   * @param {number} total
   * @param {string} restLabel
   * @param {(key: string) => string} labelFor
   * @param {(key: string) => string} colorFor
   */
  function shareRows(counts, total, restLabel, labelFor, colorFor) {
    const rows = Object.entries(counts).map(([key, value]) => ({ key, name: labelFor(key), value, color: colorFor(key) }));
    const rest = total - rows.reduce((sum, row) => sum + row.value, 0);
    if (rest > 0) rows.push({ key: '', name: restLabel, value: rest, color: 'var(--muted)' });
    return rows
      .map((row) => ({ ...row, percent: total > 0 ? row.value / total * 100 : 0 }))
      .sort((a, b) => b.value - a.value || a.name.localeCompare(b.name));
  }

  /**
   * One row per account the logs prove, and one for everything else. The last row
   * is the period total less the proven sessions, not a sum of keyless sessions,
   * so usage that never had a session row is counted there too.
   *
   * @param {any} period
   * @param {{
   *   accountLabel?: (key: string, client: string) => string,
   *   accountColor?: (key: string) => string,
   *   modelColor?: (model: string) => string,
   *   clientColors?: Record<string, string>,
   *   clientLabels?: Record<string, string>,
   *   unknownAccountLabel?: string,
   *   unknownClientLabel?: string,
   *   unknownModelLabel?: string
   * }} [options]
   */
  function accountRowsForPeriod(period, options = {}) {
    /** @type {Map<string, { client: string, value: number, cost: number, unpricedTokens: number, models: Record<string, number> }>} */
    const accounts = new Map();
    /** @type {Record<string, number>} */
    const provenClients = Object.create(null);
    const proven = { value: 0, cost: 0, unpricedTokens: 0 };
    for (const session of /** @type {any[]} */ (Object.values(period?.sessions || {}))) {
      const key = session?.accountKey;
      const value = count(session?.totalTokens);
      if (!key || key === 'mixed' || value <= 0) continue;
      const client = String(session.client || '');
      let account = accounts.get(key);
      if (!account) {
        account = { client, value: 0, cost: 0, unpricedTokens: 0, models: Object.create(null) };
        accounts.set(key, account);
      }
      const cost = count(session.costUsd);
      const unpricedTokens = Math.min(value, count(session.unpricedTokens));
      for (const target of [account, proven]) {
        target.value += value;
        target.cost += cost;
        target.unpricedTokens += unpricedTokens;
      }
      add(provenClients, client, value);
      for (const [model, tokens] of Object.entries(session.models || {})) add(account.models, model, count(tokens));
    }

    const rows = [...accounts].map(([key, { client, models, ...totals }]) => {
      const color = options.accountColor?.(key) || '#73bdf5';
      return {
        key,
        client,
        name: options.accountLabel?.(key, client) || client,
        ...totals,
        color,
        accordionRows: shareRows(models, totals.value, options.unknownModelLabel || 'Unknown model',
          (model) => model, (model) => options.modelColor?.(model) || color),
        stale: false
      };
    }).sort((a, b) => b.value - a.value || b.cost - a.cost || a.name.localeCompare(b.name));
    const names = rows.map((row) => row.name);
    for (const row of rows) {
      if (names.filter((name) => name === row.name).length > 1) row.name += ` · ${accountTag(row.key)}`;
    }

    const unknown = Math.max(0, count(period?.totalTokens) - proven.value);
    if (unknown > 0) {
      /** @type {Record<string, number>} */
      const clients = Object.create(null);
      for (const [client, tokens] of Object.entries(period.clients || {})) {
        add(clients, client, count(tokens) - (provenClients[client] || 0));
      }
      const cost = count(period.costUsd) - proven.cost;
      rows.push({
        key: UNKNOWN_KEY,
        client: '',
        name: options.unknownAccountLabel || 'Unknown account',
        value: unknown,
        // Subtracting summed floats can leave a residue around zero.
        cost: cost > 1e-9 ? cost : 0,
        unpricedTokens: Math.min(unknown, Math.max(0, count(period.unpricedTokens) - proven.unpricedTokens)),
        color: 'var(--muted)',
        accordionRows: shareRows(clients, unknown, options.unknownClientLabel || 'Unknown',
          (client) => options.clientLabels?.[client] || client, (client) => options.clientColors?.[client] || 'var(--muted)'),
        stale: false
      });
    }
    return rows;
  }

  return { accountRowsForPeriod, accountTag };
});
