import type { DayStats, MonthDay, MonthPayload } from './api';
import { addDays, isDayKey } from '../service/day.mjs';

/**
 * The month grid's arithmetic. It never decides what a day is: every day key
 * comes from `addDays` in the day module (midnight boundary), and every
 * minute figure comes from the service's month projection, which sums the same
 * per-day planned and worked derivation the week board draws. This file only
 * turns those facts into a calendar, a label and bar ratios.
 *
 * A month cell is therefore a midnight-to-midnight day: the cell labelled `2026-12-01`
 * covers midnight on 1 December to midnight on 2 December, so a cell at a month edge
 * still holds exactly the day it names and no part of its neighbour.
 */

/** Seven columns, Monday first, matching the week board. */
export const MONTH_WEEK_LENGTH = 7;

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

const MONTH_PATTERN = /^(\d{4})-(\d{2})$/;

/** True for a well-formed `YYYY-MM` month, including a real month number. */
export function isMonthKey(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = MONTH_PATTERN.exec(value);
  if (!match) return false;
  const month = Number(match[2]);
  return Number.isInteger(month) && month >= 1 && month <= 12;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** The `YYYY-MM` a day key belongs to. */
export function monthKeyOf(dayKey: string): string {
  return dayKey.slice(0, 7);
}

/** The `YYYY-MM` a month key's neighbour is, `delta` months away. */
export function shiftMonth(monthKey: string, delta: number): string {
  const match = MONTH_PATTERN.exec(monthKey);
  if (!match || !isMonthKey(monthKey)) return monthKey;
  const year = Number(match[1]);
  const month = Number(match[2]) - 1 + delta;
  const date = new Date(year, month, 1, 12, 0, 0, 0);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}`;
}

/** `December 2026`, or the key itself when it is not a month. */
export function monthLabel(monthKey: string): string {
  const match = MONTH_PATTERN.exec(monthKey);
  if (!match || !isMonthKey(monthKey)) return monthKey;
  const month = MONTHS[Number(match[2]) - 1];
  return month === undefined ? monthKey : `${month} ${match[1]}`;
}

/**
 * `December 2026 · 1–31` for the month on screen. The grid reaches into its
 * neighbours to keep whole weeks, but the header names the month, not the
 * padding: the cells outside the month are drawn as neighbours, not as days of
 * this one.
 */
export function monthRangeLabel(monthKey: string): string {
  const days = daysInMonth(monthKey);
  if (days === 0) return monthKey;
  return `${monthLabel(monthKey)} · 1–${days}`;
}

/** The 1st of a month key, as a day key. */
export function firstOfMonth(monthKey: string): string {
  return `${monthKey}-01`;
}

/**
 * The anchor a Previous/Next press moves to. The anchor is a day key (today,
 * or the 1st after a press), while `shiftMonth` takes a `YYYY-MM` key:
 * feeding the day key straight to it never matches its pattern and silently
 * returns the anchor unchanged — the arrows looked dead. Normalizing through
 * the month key and back to the 1st keeps the anchor a day key in the new
 * month, so the label and the grid follow the press at once.
 */
export function shiftMonthAnchor(anchor: string, delta: number): string {
  const key = monthKeyOf(anchor);
  if (!isMonthKey(key)) return anchor;
  return firstOfMonth(shiftMonth(key, delta));
}

/**
 * The read the board may draw for `monthKey`: the live read, else the cache,
 * and only ever a payload that says it is this month. A payload for another
 * month is never drawn under this header — when the read for the anchor
 * month has not answered or has failed, the caller draws
 * `emptyMonth(monthKey)` (every cell unknown) instead of the last month.
 */
export function readMonthFor(
  monthKey: string,
  live: MonthPayload | null,
  cached: MonthPayload | null,
): MonthPayload | null {
  if (live && live.month === monthKey) return live;
  if (cached && cached.month === monthKey) return cached;
  return null;
}

/** How many days a month has, by the calendar rather than a table. */
export function daysInMonth(monthKey: string): number {
  const match = MONTH_PATTERN.exec(monthKey);
  if (!match || !isMonthKey(monthKey)) return 0;
  // Day 0 of the next month is the last day of this one.
  const date = new Date(Number(match[1]), Number(match[2]), 0, 12, 0, 0, 0);
  return date.getDate();
}

/**
 * The day keys the grid draws for a month: whole Monday-to-Sunday weeks, from
 * the Monday on or before the 1st to the Sunday on or after the last day. The
 * first and last cells of a month are therefore always that month's own days,
 * because a grid starts at most six days before the 1st.
 *
 * The grid walks with `addDays`, so each cell is a midnight day and a
 * cell at either edge covers only its own day.
 */
export function monthCells(monthKey: string): string[] {
  if (!isMonthKey(monthKey)) return [];
  const first = firstOfMonth(monthKey);
  const date = new Date(
    Number(monthKey.slice(0, 4)),
    Number(monthKey.slice(5, 7)) - 1,
    Number(first.slice(8, 10)),
    12,
    0,
    0,
    0,
  );
  // getDay(): Sunday is 0. Shift it so Monday is the first column.
  const offset = (date.getDay() + 6) % 7;
  const start = addDays(first, -offset);

  const cells: string[] = [];
  let day = start;
  // Whole weeks only: a month fits in 4 to 6 rows of seven.
  for (;;) {
    for (let index = 0; index < MONTH_WEEK_LENGTH; index += 1) {
      cells.push(day);
      day = addDays(day, 1);
    }
    if (monthKeyOf(day) !== monthKey) break;
  }
  return cells;
}

/** The rows of the grid: each one a Monday-to-Sunday week of day keys. */
export function monthWeeks(monthKey: string): string[][] {
  const cells = monthCells(monthKey);
  const weeks: string[][] = [];
  for (let index = 0; index < cells.length; index += MONTH_WEEK_LENGTH) {
    weeks.push(cells.slice(index, index + MONTH_WEEK_LENGTH));
  }
  return weeks;
}

/** True when a cell belongs to the month on screen; the rest are neighbours. */
export function isInMonth(dayKey: string, monthKey: string): boolean {
  return isDayKey(dayKey) && monthKeyOf(dayKey) === monthKey;
}

/**
 * A day the month read did not answer for. It is not a day with nothing
 * planned: `known: false` is "the page does not know yet", which is a different
 * fact and draws differently.
 */
export function unknownMonthDay(dayKey: string): MonthDay {
  return {
    day: dayKey,
    known: false,
    sealed: false,
    hasNote: false,
    slips: 0,
    stats: { plannedMinutes: 0, workedMinutes: 0 },
  };
}

/** The cells a month should draw before the read answers, all unknown. */
export function emptyMonth(monthKey: string): MonthPayload {
  return {
    month: monthKey,
    days: monthCells(monthKey).map(unknownMonthDay),
    stats: { plannedMinutes: 0, workedMinutes: 0, slips: 0, plannedDays: 0 },
    firstRecordedDay: null,
    generatedAt: new Date().toISOString(),
    known: false,
  };
}

/**
 * Mark the days a read did not answer for as unknown rather than empty. A month
 * read that answered for only part of the grid cannot claim the rest was quiet.
 */
export function withUnknownCells(payload: MonthPayload): MonthPayload {
  const known = new Map(payload.days.map((day) => [day.day, day]));
  return {
    ...payload,
    days: monthCells(payload.month).map((day) => known.get(day) ?? unknownMonthDay(day)),
  };
}

/** The day a cell should draw, whether or not the read named it. */
export function monthDayOf(payload: MonthPayload, dayKey: string): MonthDay {
  return payload.days.find((day) => day.day === dayKey) ?? unknownMonthDay(dayKey);
}

/**
 * The largest planned or worked figure in the month. Both bars in every cell
 * share one scale, so a day that worked more than it planned reads longer
 * instead of being capped at full. Zero bars still need a scale, hence 1.
 */
export function monthBarScale(days: readonly MonthDay[]): number {
  let scale = 0;
  for (const day of days) {
    if (!day.known) continue;
    scale = Math.max(scale, day.stats.plannedMinutes, day.stats.workedMinutes);
  }
  return Math.max(1, scale);
}

export interface CellBars {
  /** Planned outline width, 0..100. */
  plannedPct: number;
  /** Worked fill width, 0..100. */
  workedPct: number;
  /** Worked over planned, 0..1; null when nothing was planned or unknown. */
  ratio: number | null;
}

/**
 * The twin bar's geometry for one cell. A day with no plan and no work is two
 * empty bars, not a division by zero, and an unknown day draws nothing at all:
 * an empty bar would claim it planned nothing.
 */
export function cellBarFractions(stats: DayStats, scale: number, known = true): CellBars {
  if (!known) return { plannedPct: 0, workedPct: 0, ratio: null };
  const safeScale = Math.max(1, scale);
  const plannedPct = Math.min(100, Math.max(0, (stats.plannedMinutes / safeScale) * 100));
  const workedPct = Math.min(100, Math.max(0, (stats.workedMinutes / safeScale) * 100));
  const ratio =
    stats.plannedMinutes > 0
      ? Math.min(1, Math.max(0, stats.workedMinutes / stats.plannedMinutes))
      : null;
  return { plannedPct, workedPct, ratio };
}

/**
 * True when the month has no cell with a block. A day that planned but did not
 * work is not empty, and an unknown month is not empty either: it is unread.
 */
export function isMonthEmpty(payload: MonthPayload): boolean {
  return payload.known && payload.days.every((day) => day.stats.plannedMinutes === 0);
}

/**
 * The `YYYY-MM` a month payload says it is. Payloads for another month are
 * never drawn under this header; the caller drops them exactly as the week
 * board drops a week for another range.
 */
export function monthOfPayload(payload: MonthPayload): string {
  return payload.month;
}

/**
 * Which cell the arrow keys land on from the focused one, or null when the move
 * would leave the grid. Rows are whole weeks, so a move is a fixed step.
 *
 * `Home` and `End` go to the month's own edges — the 1st and the last day — not
 * to the padding cells of a neighbouring month, because the month on screen is
 * the subject. Without a month key they fall back to the grid's own edges, which
 * is what a caller that only knows the cells can promise.
 */
export function moveCell(
  cells: readonly string[],
  from: string,
  key: 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown' | 'Home' | 'End',
  monthKey?: string,
): string | null {
  const index = cells.indexOf(from);
  if (index === -1) return null;

  if (key === 'Home' || key === 'End') {
    const inMonth = monthKey
      ? cells.filter((cell) => monthKeyOf(cell) === monthKey)
      : cells;
    const range = inMonth.length > 0 ? inMonth : cells;
    if (key === 'Home') return range[0] ?? null;
    return range[range.length - 1] ?? null;
  }

  const step =
    key === 'ArrowRight' ? 1 : key === 'ArrowLeft' ? -1 : key === 'ArrowDown' ? 7 : -7;
  const next = index + step;
  if (next < 0 || next >= cells.length) return null;
  return cells[next] ?? null;
}
