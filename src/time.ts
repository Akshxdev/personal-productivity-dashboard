import { DAY_START_HOUR, isDayKey } from '../service/day.mjs';

/**
 * One clock rule for every surface. Minutes are counted from the start of the
 * day, which begins at midnight: offset 0 is 00:00 and offset 1440 is the next
 * midnight. Nothing wraps the offset, because it places a block down the grid.
 */

const MINUTES_PER_DAY = 24 * 60;
const DAY_OFFSET = DAY_START_HOUR * 60;
const GRID_MINUTES = 15;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * Wall-clock label for a minute offset from the start of the day. Offset 1440
 * is the next midnight and reads 00:00; placement is never wrapped, because
 * the offset is the distance down the grid.
 */
export function formatDayMinutes(minutesSinceDayStart: number): string {
  const absolute = DAY_OFFSET + Math.floor(minutesSinceDayStart);
  const hours = Math.floor(absolute / 60) % 24;
  const minutes = absolute % 60;
  return `${pad2(hours)}:${pad2(minutes)}`;
}

/** `13:00–14:00`: the window a slot or a block occupies. */
export function formatWindow(startMin: number, endMin: number): string {
  return `${formatDayMinutes(startMin)} – ${formatDayMinutes(endMin)}`;
}

/**
 * Read a `HH:MM` control value as a minute offset from the start of the day.
 * Returns null for anything that is not a whole clock time; an offset that is
 * not on the grid is still a real time, and the caller decides what to say
 * about it.
 */
export function minutesFromClock(value: string): number | null {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return (hours * 60 + minutes - DAY_OFFSET + MINUTES_PER_DAY) % MINUTES_PER_DAY;
}

/** `hh:mm:ss`, the header's local clock. */
export function clockLabel(date: Date): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

/** True for a minute offset the grid can hold. */
export function isGridMinute(minutes: number): boolean {
  return Number.isInteger(minutes) && minutes % GRID_MINUTES === 0;
}

const LONG_DAY = new Intl.DateTimeFormat('en-GB', {
  weekday: 'long',
  day: 'numeric',
  month: 'long',
});

const LONG_DAY_WITH_YEAR = new Intl.DateTimeFormat('en-GB', {
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  year: 'numeric',
});

/**
 * A day key (`YYYY-MM-DD`) read as the calendar date it names. The date is
 * built from its own parts, not parsed from the string, so a day key never
 * shifts with the machine's timezone. Anything that is not a real day key —
 * including one no calendar has, such as `2026-02-31` — is returned unchanged
 * rather than turned into an invented date.
 */
export function formatDayKey(day: string, options: { year?: boolean } = {}): string {
  if (!isDayKey(day)) return day;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return day;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return (options.year === true ? LONG_DAY_WITH_YEAR : LONG_DAY).format(date);
}
