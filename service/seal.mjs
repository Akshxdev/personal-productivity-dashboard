import { dayBounds, dayOf, isDayKey } from './day.mjs';
import { appendEvent, transact } from './events.mjs';

/**
 * Sealing a day is the fact that the day is over (ADR 0002). It is recorded as
 * one immutable `day_sealed` event and is derived from the log, not from a
 * mutable flag: a day is sealed when its event exists.
 *
 * Sealing is idempotent. The second call for the same day writes nothing and
 * answers `alreadySealed: true`, so a retry, a restart or two requests landing
 * together cannot produce a second seal. There is no unsealing.
 */

const SEAL_EVENT = 'day_sealed';
const INSTALL_KEY = 'installed_on';

/**
 * @param {string} error
 * @param {string} detail
 * @param {number} [status]
 * @returns {{ ok: false, error: string, detail: string, status?: number }}
 */
function invalid(error, detail, status) {
  return status === undefined
    ? { ok: false, error, detail }
    : { ok: false, error, detail, status };
}

/**
 * The one refusal every write path uses for a day that is sealed. A sealed day
 * is immutable: no block is created, moved, resized, renamed or started on it.
 *
 * @param {string} day
 * @returns {{ ok: false, error: string, detail: string, status: number }}
 */
export function sealedDayFailure(day) {
  return {
    ok: false,
    error: 'day_sealed',
    detail: `${day} is sealed. A sealed day cannot be changed.`,
    status: 409,
  };
}

/**
 * True when the log already holds a seal for this day.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} day
 * @returns {boolean}
 */
export function isDaySealed(db, day) {
  if (!isDayKey(day)) return false;
  const row = db
    .prepare(`SELECT 1 AS found FROM events WHERE day = ? AND type = ? LIMIT 1`)
    .get(day, SEAL_EVENT);
  return row !== undefined;
}

/**
 * The day after `dayKey`, computed with the same 05:00 boundary as everything
 * else: the instant a day ends is the instant the next day begins.
 *
 * @param {string} dayKey
 * @returns {string}
 */
function nextDayKey(dayKey) {
  return dayOf(dayBounds(dayKey).end);
}

/**
 * The day the service first ran on. It is written once and never replaced, so
 * catch-up knows how far back the system existed. A database created before
 * sealing has no marker; it is stamped with the day of the first boot that
 * carries this code, and older days that left events are still sealed.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Date} now
 * @returns {string}
 */
export function recordInstallDay(db, now = new Date()) {
  const day = dayOf(now);
  db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run(INSTALL_KEY, day);
  return readInstallDay(db) ?? day;
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {string | null}
 */
function readInstallDay(db) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(INSTALL_KEY);
  if (!row) return null;
  const value = String(row.value);
  return isDayKey(value) ? value : null;
}

/**
 * Seal one day. Only a day that has already ended can be sealed: sealing the
 * running day would lock the person out of it, and unsealing is not a feature.
 * The check and the event sit in one write transaction, so two calls cannot
 * both decide the day is unsealed.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 * @param {Date} [now]
 * @returns {{ ok: true, day: string, alreadySealed: boolean } | { ok: false, error: string, detail: string, status?: number }}
 */
export function sealDay(db, dayKey, now = new Date()) {
  if (!isDayKey(dayKey)) {
    return invalid('invalid_day', 'day must be a day key such as 2026-12-04.');
  }

  const day = /** @type {string} */ (dayKey);
  if (day >= dayOf(now)) {
    return invalid('day_not_ended', 'Only a day that has ended can be sealed.', 409);
  }

  return transact(db, () => {
    if (isDaySealed(db, day)) {
      return { ok: /** @type {true} */ (true), day, alreadySealed: true };
    }

    appendEvent(db, {
      at: now.toISOString(),
      // The event belongs to the day it seals, so one reading of the log
      // answers both "what happened on this day" and "is it sealed".
      day,
      type: SEAL_EVENT,
      payload: { day },
    });

    return { ok: /** @type {true} */ (true), day, alreadySealed: false };
  });
}

/**
 * Seal every day that has ended and is not sealed yet. This is the catch-up
 * path: the service may have been down at 05:00, so booting after a day has
 * passed seals it then. It also runs when a request crosses 05:00 while the
 * service stays up.
 *
 * Days the system existed for are taken from the install marker, so an empty
 * day still seals. Older days that left an event or a block seal too, which
 * covers databases written before the marker existed. The current day is never
 * sealed.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Date} [now]
 * @returns {{ currentDay: string, sealedDays: string[] }}
 */
export function sealDueDays(db, now = new Date()) {
  const currentDay = dayOf(now);
  /** @type {Set<string>} */
  const due = new Set();
  /** @type {Set<string>} */
  const sealed = new Set(
    db
      .prepare("SELECT day FROM events WHERE type = 'day_sealed'")
      .all()
      .map((row) => String(row.day)),
  );

  const installed = readInstallDay(db);
  if (installed !== null && installed < currentDay) {
    // Every day from the install date up to (not including) the current one.
    let day = installed;
    while (day < currentDay) {
      due.add(day);
      day = nextDayKey(day);
    }
  }

  for (const row of db.prepare('SELECT DISTINCT day FROM events WHERE day < ?').all(currentDay)) {
    const day = String(row.day);
    if (isDayKey(day)) due.add(day);
  }
  for (const row of db.prepare('SELECT DISTINCT day FROM blocks WHERE day < ?').all(currentDay)) {
    const day = String(row.day);
    if (isDayKey(day)) due.add(day);
  }

  const sealedDays = [];
  for (const day of [...due].sort()) {
    if (sealed.has(day)) continue;
    const result = sealDay(db, day, now);
    if (result.ok && !result.alreadySealed) sealedDays.push(day);
  }

  return { currentDay, sealedDays };
}
