import { isDayKey } from './day.mjs';

/**
 * The read side of explicit Off days. An Off day is a fact in the event log,
 * never a mutable flag: `day_marked_off` marks it and `day_unmarked_off`
 * resumes it. The newest event by `(hlc/at, id)` wins, exactly as every other
 * derived fact in the system reads the log.
 *
 * This small module holds only the event reads and the refusal sentence every
 * write path shares, so blocks, ideas, sessions, the week board and the
 * backlog can guard an Off day without importing the writer that moves blocks
 * to the queue.
 */

export const DAY_MARKED_OFF = 'day_marked_off';
export const DAY_UNMARKED_OFF = 'day_unmarked_off';
export const DAY_OFF_EVENTS = /** @type {const} */ ([DAY_MARKED_OFF, DAY_UNMARKED_OFF]);

/** The one sentence every write path uses for an Off day. */
export const DAY_MARKED_OFF_DETAIL = 'Resume the day before scheduling blocks on it.';

/**
 * The refusal every write path uses for a block destined for an Off day.
 *
 * @param {string} _day
 * @returns {{ ok: false, error: string, detail: string, status: number }}
 */
export function markedOffDayFailure(_day) {
  return {
    ok: false,
    error: 'day_marked_off',
    detail: DAY_MARKED_OFF_DETAIL,
    status: 409,
  };
}

/**
 * True when the log's latest Off-day fact for `dayKey` is `day_marked_off`.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 * @returns {boolean}
 */
export function isDayMarkedOff(db, dayKey) {
  if (!isDayKey(dayKey)) return false;
  const rows = db
    .prepare(
      `SELECT type
         FROM events
        WHERE day = ? AND type IN (?, ?)
        ORDER BY COALESCE(hlc, at), id`,
    )
    .all(dayKey, DAY_MARKED_OFF, DAY_UNMARKED_OFF);

  let marked = false;
  for (const row of rows) {
    marked = String(row.type) === DAY_MARKED_OFF;
  }
  return marked;
}

/**
 * Every day in `[fromDay, toDay]` whose latest Off-day fact marks it Off.
 * Ordered replay by `(hlc/at, id)` gives the same answer on every SQLite
 * driver, and a later resume removes the day from the set.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} fromDay
 * @param {string} toDay
 * @returns {Set<string>}
 */
export function markedOffDays(db, fromDay, toDay) {
  /** @type {Map<string, boolean>} */
  const state = new Map();
  if (!isDayKey(fromDay) || !isDayKey(toDay) || fromDay > toDay) return new Set();

  const rows = db
    .prepare(
      `SELECT day, type
         FROM events
        WHERE day >= ? AND day <= ? AND type IN (?, ?)
        ORDER BY COALESCE(hlc, at), id`,
    )
    .all(fromDay, toDay, DAY_MARKED_OFF, DAY_UNMARKED_OFF);

  for (const row of rows) {
    const day = String(row.day);
    if (!isDayKey(day)) continue;
    state.set(day, String(row.type) === DAY_MARKED_OFF);
  }

  /** @type {Set<string>} */
  const days = new Set();
  for (const day of [...state.keys()].sort()) {
    if (state.get(day) === true) days.add(day);
  }
  return days;
}
