/**
 * The day boundary is 05:00 local time (ADR 0002). A day is labelled with the
 * calendar date on which it began, and nothing else in the system uses a
 * different boundary.
 */

export const DAY_START_HOUR = 5;
export const MINUTES_PER_DAY = 24 * 60;

const DAY_KEY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function pad2(value) {
  return String(value).padStart(2, '0');
}

function assertValidDate(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new TypeError('dayOf expects a valid Date');
  }
}

/**
 * The day key (YYYY-MM-DD) a timestamp belongs to, using the 05:00 boundary.
 *
 * @param {Date} date
 * @returns {string}
 */
export function dayOf(date) {
  assertValidDate(date);

  // Build the label from local components; toISOString would shift the date.
  const label = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  if (date.getHours() < DAY_START_HOUR) {
    label.setDate(label.getDate() - 1);
  }

  return `${label.getFullYear()}-${pad2(label.getMonth() + 1)}-${pad2(label.getDate())}`;
}

/**
 * Minutes elapsed since the displayed day began. Negative wall-clock hours
 * (00:00–04:59) belong to yesterday's day, so they continue past 24:00.
 * Fractional seconds keep the now line smooth.
 *
 * @param {Date} date
 * @returns {number}
 */
export function minutesSinceDayStart(date) {
  assertValidDate(date);

  const sinceMidnight =
    date.getHours() * 60 +
    date.getMinutes() +
    date.getSeconds() / 60 +
    date.getMilliseconds() / 60000;

  const elapsed = sinceMidnight - DAY_START_HOUR * 60;
  return elapsed < 0 ? elapsed + MINUTES_PER_DAY : elapsed;
}

/**
 * True for a well-formed, real calendar date key.
 *
 * @param {string} value
 * @returns {boolean}
 */
export function isDayKey(value) {
  if (typeof value !== 'string') return false;
  const match = DAY_KEY_PATTERN.exec(value);
  if (!match) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(year, month - 1, day);
  return (
    parsed.getFullYear() === year &&
    parsed.getMonth() === month - 1 &&
    parsed.getDate() === day
  );
}

/**
 * The absolute instants that bound a day key: 05:00 local on the label date to
 * 05:00 local on the following date.
 *
 * @param {string} dayKey
 * @returns {{ start: Date, end: Date }}
 */
export function dayBounds(dayKey) {
  if (!isDayKey(dayKey)) {
    throw new TypeError(`Invalid day key: ${String(dayKey)}`);
  }

  const match = DAY_KEY_PATTERN.exec(dayKey);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  const start = new Date(year, month - 1, day, DAY_START_HOUR, 0, 0, 0);
  const end = new Date(year, month - 1, day + 1, DAY_START_HOUR, 0, 0, 0);
  return { start, end };
}
