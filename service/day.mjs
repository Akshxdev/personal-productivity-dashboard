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

/**
 * The label date at local noon. Noon is far from both midnight and the 05:00
 * boundary, so calendar arithmetic on it never rolls into another day key.
 *
 * @param {string} dayKey
 * @returns {Date}
 */
function labelDate(dayKey) {
  if (!isDayKey(dayKey)) {
    throw new TypeError(`Invalid day key: ${String(dayKey)}`);
  }
  const match = DAY_KEY_PATTERN.exec(dayKey);
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12, 0, 0, 0);
}

/**
 * Move a day key by whole calendar days. The result is another day key, so the
 * 05:00 boundary still decides which instant belongs to which day.
 *
 * @param {string} dayKey
 * @param {number} delta
 * @returns {string}
 */
export function addDays(dayKey, delta) {
  if (!Number.isInteger(delta)) {
    throw new TypeError('addDays expects a whole number of days');
  }
  const date = labelDate(dayKey);
  date.setDate(date.getDate() + delta);
  return dayOf(date);
}

/**
 * The Monday that starts the week containing a day key. Weeks are Monday to
 * Sunday; the label date decides membership, exactly as it decides the day key.
 * At 04:59 on a Monday the day key is still Sunday, so the week is the previous
 * one until 05:00.
 *
 * @param {string} dayKey
 * @returns {string}
 */
export function weekStart(dayKey) {
  const date = labelDate(dayKey);
  // getDay(): Sunday is 0. Shift it so Monday is the first day of the week.
  const offset = (date.getDay() + 6) % 7;
  date.setDate(date.getDate() - offset);
  return dayOf(date);
}

/**
 * The seven day keys of the week containing a day key, Monday first. Each is a
 * 05:00-to-05:00 day, computed by the same `dayOf` rule as every other day.
 *
 * @param {string} dayKey
 * @returns {string[]}
 */
export function weekDays(dayKey) {
  const start = weekStart(dayKey);
  return Array.from({ length: 7 }, (_, index) => addDays(start, index));
}

