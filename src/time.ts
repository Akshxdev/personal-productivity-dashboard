import { DAY_START_HOUR } from '../service/day.mjs';

/**
 * One clock rule for every surface. Minutes are counted from the start of the
 * day (ADR 0002), never from midnight: offset 0 is 05:00, and offsets past
 * 24:00 are the small hours of the next calendar date. Nothing wraps the
 * offset, because it places a block down the grid.
 */

const MINUTES_PER_DAY = 24 * 60;
const DAY_OFFSET = DAY_START_HOUR * 60;
const GRID_MINUTES = 15;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * Wall-clock label for a minute offset from the start of the day. Offsets past
 * 24:00 belong to the small hours of the next calendar date and wrap to 00:xx.
 * Placement is never wrapped: the offset is the distance down the grid.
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

/** True for a minute offset the grid can hold. */
export function isGridMinute(minutes: number): boolean {
  return Number.isInteger(minutes) && minutes % GRID_MINUTES === 0;
}
