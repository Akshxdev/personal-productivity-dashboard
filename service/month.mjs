import { isDayKey, weekStart } from './day.mjs';
import { readDayProjection } from './blocks.mjs';
import { isDaySealed } from './seal.mjs';
import { isDayMarkedOff } from './off-day-state.mjs';
import { firstRecordedDay } from './habits.mjs';

/**
 * The month grid is a read over day projections, never a second store. A cell
 * is a day key from `day.mjs`, so the month inherits the midnight boundary
 * and the day read's derived planned and worked minutes. There is no
 * `months` table and no stored total: the twin bar is recomputed from the same
 * blocks and sessions the day view and the week board draw.
 *
 * This module adds three facts a month needs and a week does not: whether the
 * day is sealed, whether it has a note, and how many of its blocks slipped. All
 * three are read, never authored, and none of them is a new rule: the slips are
 * the day projection's own outcomes, and `firstRecordedDay` is the same function
 * the streak uses, so "the weeks before the first recorded day" means one thing
 * in this codebase.
 */

const MONTH_KEY_PATTERN = /^(\d{4})-(\d{2})$/;

/** Seven columns, Monday first: the grid is whole weeks, like the week board. */
export const MONTH_WEEK_LENGTH = 7;

/** The outcomes a month counts as a slip: the block ran short or not at all. */
const SLIP_OUTCOMES = new Set(['slip', 'missed']);

/**
 * @param {unknown} value
 * @returns {value is string}
 */
export function isMonthKey(value) {
  if (typeof value !== 'string') return false;
  const match = MONTH_KEY_PATTERN.exec(value);
  if (!match) return false;
  const month = Number(match[2]);
  return Number.isInteger(month) && month >= 1 && month <= 12;
}

/**
 * @param {number} value
 * @returns {string}
 */
function pad2(value) {
  return String(value).padStart(2, '0');
}

/**
 * The day key of the first of a month. Built from local components so nothing
 * shifts the date, exactly as `day.mjs` builds its labels.
 *
 * @param {string} monthKey
 * @returns {string}
 */
function firstOfMonth(monthKey) {
  return `${monthKey}-01`;
}

/**
 * The whole Monday-to-Sunday weeks around a month, as day keys. The walk is
 * calendar arithmetic on the label date at noon, which never rolls into another
 * day key, and `weekStart` is the same Monday the week board uses.
 *
 * @param {string} monthKey
 * @returns {string[]}
 */
export function monthCells(monthKey) {
  if (!isMonthKey(monthKey)) return [];

  const year = Number(monthKey.slice(0, 4));
  const month = Number(monthKey.slice(5, 7));
  const start = weekStart(firstOfMonth(monthKey));

  /** @type {string[]} */
  const cells = [];
  const date = new Date(
    Number(start.slice(0, 4)),
    Number(start.slice(5, 7)) - 1,
    Number(start.slice(8, 10)),
    12,
    0,
    0,
    0,
  );

  // Whole weeks until the calendar has passed the month's last day.
  for (;;) {
    cells.push(
      `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`,
    );
    date.setDate(date.getDate() + 1);
    if (cells.length % MONTH_WEEK_LENGTH === 0) {
      const nextMonth = date.getMonth() + 1;
      const nextYear = date.getFullYear();
      if (nextYear > year || (nextYear === year && nextMonth > month)) break;
    }
  }

  return cells;
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} fromDay
 * @param {string} toDay
 * @returns {Set<string>}
 */
function notedDays(db, fromDay, toDay) {
  /** @type {Set<string>} */
  const days = new Set();
  for (const row of db
    .prepare('SELECT day FROM notes WHERE day >= ? AND day <= ?')
    .all(fromDay, toDay)) {
    const day = String(row.day);
    if (isDayKey(day)) days.add(day);
  }
  return days;
}

/**
 * Read one month. `dayKey` may be any day in it; the answer is always the whole
 * Monday-to-Sunday weeks around that month. Each cell is the same day projection
 * `GET /api/day/:date` returns, so the grid cannot disagree with the day view.
 *
 * A day is `slipped` when at least one of its blocks ended `slip` or `missed`.
 * Both are the day read's own derived outcomes, so nothing is re-derived here.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {unknown} monthKey
 * @param {Date} [now]
 * @returns {
 *   | { ok: true, value: {
 *       month: string,
 *       days: Array<{
 *         day: string,
 *         sealed: boolean,
 *         markedOff: boolean,
 *         hasNote: boolean,
 *         slips: number,
 *         stats: { plannedMinutes: number, workedMinutes: number },
 *       }>,
 *       stats: { plannedMinutes: number, workedMinutes: number, slips: number, plannedDays: number },
 *       firstRecordedDay: string | null,
 *       generatedAt: string,
 *     } }
 *   | { ok: false, error: string, detail: string, status?: number }
 * }
 */
export function readMonthProjection(db, monthKey, now = new Date()) {
  // A month is named by its own key or by any day in it, exactly as a week is.
  const named = monthKeyFrom(monthKey);
  if (named === null) {
    return {
      ok: /** @type {false} */ (false),
      error: 'invalid_month',
      detail: 'month must be a month key such as 2026-12.',
      status: 400,
    };
  }

  const month = named;
  const cells = monthCells(month);
  if (cells.length === 0) {
    return {
      ok: /** @type {false} */ (false),
      error: 'invalid_month',
      detail: 'month must be a month key such as 2026-12.',
      status: 400,
    };
  }

  const first = cells[0];
  const last = cells[cells.length - 1];
  const notes = notedDays(db, first, last);

  const days = cells.map((day) => {
    const projection = readDayProjection(db, day, now);
    const slips = projection.blocks.filter(
      (block) => !block.interrupted && block.outcome !== null && SLIP_OUTCOMES.has(block.outcome),
    ).length;
    return {
      day,
      sealed: isDaySealed(db, day),
      markedOff: isDayMarkedOff(db, day),
      hasNote: notes.has(day),
      slips,
      stats: {
        plannedMinutes: projection.plannedMinutes,
        workedMinutes: projection.workedMinutes,
      },
    };
  });

  const stats = days.reduce(
    (total, day) => ({
      plannedMinutes: total.plannedMinutes + day.stats.plannedMinutes,
      workedMinutes: total.workedMinutes + day.stats.workedMinutes,
      slips: total.slips + day.slips,
      // A day that planned anything is a planned day, even if it worked none.
      plannedDays: total.plannedDays + (day.stats.plannedMinutes > 0 ? 1 : 0),
    }),
    { plannedMinutes: 0, workedMinutes: 0, slips: 0, plannedDays: 0 },
  );

  return {
    ok: /** @type {true} */ (true),
    value: {
      month,
      days,
      stats,
      // The first day the system has any fact about, so the grid can draw the
      // weeks before it as empty cells instead of a false zero.
      firstRecordedDay: firstRecordedDay(db),
      generatedAt: now.toISOString(),
    },
  };
}

/**
 * The `YYYY-MM` a service path segment names, either as `2026-12` or as a full
 * day key `2026-12-04`. Both are accepted because a month is named by any day
 * in it, exactly as a week is.
 *
 * @param {unknown} value
 * @returns {string | null}
 */
export function monthKeyFrom(value) {
  if (typeof value !== 'string') return null;
  if (isMonthKey(value)) return value;
  if (isDayKey(value)) return value.slice(0, 7);
  return null;
}
