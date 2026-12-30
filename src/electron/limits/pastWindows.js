// @ts-check
'use strict';

const MINUTE_MS = 60_000;
// Providers round deadlines, and one deadline can wobble between readings.
const DEADLINE_TOLERANCE_MS = MINUTE_MS;
// An unused Codex window reports a reset of "now plus its length". Once a
// deadline has stood still this long, the window has really started.
const STARTED_AFTER_MS = 15 * MINUTE_MS;
// With readings further apart than this, a reset between them has no exact time.
const EXACT_WITHIN_MS = 60 * MINUTE_MS;

/**
 * @typedef {{ at: number, until: number, value: number, reset: number | null }} Run
 * @typedef {{
 *   start: number, end: number, usedPercent: number, seenUntil: number,
 *   early: boolean, approximate: boolean
 * }} PastWindow
 */

/**
 * The finished windows of one percentage quota, newest first, from its stored
 * readings. A window ends at whichever reset came first: its own deadline, or
 * an earlier reset, which starts the next window before that deadline.
 *
 * @param {Run[]} runs in time order
 * @param {number} durationMs
 * @param {number} now
 * @param {number} [limit]
 * @returns {PastWindow[]}
 */
function pastWindows(runs, durationMs, now, limit = 6) {
  /** @type {PastWindow[]} */
  const past = [];
  /** @type {null | { start: number, reset: number, peak: number, last: number, seenUntil: number }} */
  let current = null;

  /** @param {Run} run @param {number} reset @param {number} [floor] */
  const open = (run, reset, floor = -Infinity) => ({
    start: Math.max(reset - durationMs, floor), reset, peak: run.value, last: run.value, seenUntil: run.until
  });
  /** @param {NonNullable<typeof current>} window */
  const started = (window) => window.peak > 0
    || window.seenUntil - (window.reset - durationMs) > STARTED_AFTER_MS;
  /** @param {NonNullable<typeof current>} window @param {number} end @param {boolean} approximate */
  function close(window, end, approximate) {
    if (!started(window) || end <= window.start || end > now) return;
    past.push({
      start: window.start, end, usedPercent: window.peak, seenUntil: window.seenUntil,
      early: window.reset - end > DEADLINE_TOLERANCE_MS, approximate
    });
  }

  for (const run of runs) {
    if (run.reset === null) continue;
    if (!current) { current = open(run, run.reset); continue; }
    const start = run.reset - durationMs;
    const moved = run.reset - current.reset;
    // A deadline that moves while nothing was used is the same idle window.
    if (moved > DEADLINE_TOLERANCE_MS && !started(current)) {
      current = open(run, run.reset, past.at(-1)?.end);
      continue;
    }
    // Added allowance also lowers the percentage, or moves the deadline, without
    // a reset. Only a new start or a fall to half or less ends the window.
    const restarted = Math.abs(moved) > DEADLINE_TOLERANCE_MS && start >= current.seenUntil - DEADLINE_TOLERANCE_MS;
    const expired = moved > DEADLINE_TOLERANCE_MS && run.at >= current.reset;
    const fell = current.last - run.value >= 5 && run.value <= current.last / 2;
    if (restarted || expired || fell) {
      const end = Math.min(current.reset, Math.max(start, current.seenUntil));
      const early = current.reset - end > DEADLINE_TOLERANCE_MS;
      close(current, end, early && run.at - current.seenUntil > EXACT_WITHIN_MS);
      current = open(run, run.reset, end);
      continue;
    }
    current.reset = run.reset;
    current.peak = Math.max(current.peak, run.value);
    current.last = run.value;
    current.seenUntil = Math.max(current.seenUntil, run.until);
  }
  if (current && current.reset <= now) close(current, current.reset, false);
  return past.reverse().slice(0, limit);
}

module.exports = { pastWindows };
