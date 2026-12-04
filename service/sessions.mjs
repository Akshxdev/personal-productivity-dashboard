import { randomUUID } from 'node:crypto';
import { findBlock } from './blocks.mjs';
import { dayOf } from './day.mjs';
import { appendEvent, transact } from './events.mjs';

/**
 * Sessions are a projection of the event log (ADR 0001): `session_started`
 * and `session_stopped` are the facts, and the `sessions` row is the span they
 * describe. Starting a block opens exactly one session; stopping it closes
 * that session and writes the duration.
 *
 * A session belongs to the day it began (ADR 0002). A session that runs across
 * 05:00 keeps the day of its start, so the day it belongs to still reports it,
 * while each event carries the day its own timestamp maps to.
 */

/** @typedef {{ ok: true, day: string, session: SessionRow } | { ok: false, error: string, detail: string }} SessionResult */

/** @typedef {{ id: string, blockId: string, day: string, startedAt: string, stoppedAt: string | null, minutes: number | null }} SessionRow */

/** @typedef {{ id: string, blockId: string, day: string, startedAt: string, title: string | null }} OpenSession */

/**
 * @param {string} error
 * @param {string} detail
 * @returns {{ ok: false, error: string, detail: string }}
 */
function invalid(error, detail) {
  return { ok: false, error, detail };
}

/**
 * Whole minutes between two absolute timestamps. Rounded, because minutes are
 * the unit the rest of the system counts in; the absolute timestamps stay in
 * the event, so the exact span is never lost. A clock that jumps backwards
 * yields zero rather than a negative session.
 *
 * @param {string} startedAt
 * @param {string} stoppedAt
 * @returns {number}
 */
export function sessionMinutes(startedAt, stoppedAt) {
  const started = Date.parse(startedAt);
  const stopped = Date.parse(stoppedAt);
  if (!Number.isFinite(started) || !Number.isFinite(stopped)) return 0;
  return Math.max(0, Math.round((stopped - started) / 60_000));
}

/**
 * @param {Record<string, unknown>} row
 * @returns {SessionRow}
 */
function toSession(row) {
  const startedAt = String(row.started_at);
  const stoppedAt =
    row.stopped_at === null || row.stopped_at === undefined ? null : String(row.stopped_at);
  return {
    id: String(row.id),
    blockId: String(row.block_id),
    day: String(row.day),
    startedAt,
    stoppedAt,
    minutes: stoppedAt === null ? null : sessionMinutes(startedAt, stoppedAt),
  };
}

/**
 * The one open session, if any. There is at most one current item (GLOSSARY),
 * so this is a single row across every day, not a per-day lookup.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {OpenSession | null}
 */
export function findOpenSession(db) {
  const row = db
    .prepare(
      `SELECT s.id, s.block_id, s.day, s.started_at, b.title
         FROM sessions s
         LEFT JOIN blocks b ON b.id = s.block_id
        WHERE s.stopped_at IS NULL
        ORDER BY s.started_at, s.id
        LIMIT 1`,
    )
    .get();
  if (!row) return null;

  return {
    id: String(row.id),
    blockId: String(row.block_id),
    day: String(row.day),
    startedAt: String(row.started_at),
    title: row.title === null || row.title === undefined ? null : String(row.title),
  };
}

/**
 * The day's sessions plus the one open session, wherever it belongs. A page
 * showing a different day still needs to know that something is running, or
 * the strip would lie about the current state.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 * @returns {{ sessions: SessionRow[], openSession: OpenSession | null }}
 */
export function readDaySessions(db, dayKey) {
  const rows = db
    .prepare(
      `SELECT id, block_id, day, started_at, stopped_at
         FROM sessions
        WHERE day = ?
        ORDER BY started_at, id`,
    )
    .all(dayKey);

  return {
    sessions: rows.map((row) => toSession(/** @type {Record<string, unknown>} */ (row))),
    openSession: findOpenSession(db),
  };
}

/**
 * Start a block. Refused while any session is open, because there is exactly
 * one current item; ticket 07 will offer the interruption choices instead of a
 * refusal. The event and the projection row land in one transaction.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} blockId
 * @param {Date} [now]
 * @returns {SessionResult | null} null when the block does not exist.
 */
export function startSession(db, blockId, now = new Date()) {
  const block = findBlock(db, blockId);
  if (!block) return null;

  const running = findOpenSession(db);
  if (running) {
    return invalid(
      'session_running',
      running.blockId === blockId
        ? 'That block is already running.'
        : `"${running.title ?? 'Another block'}" is already running.`,
    );
  }

  const at = now.toISOString();
  const day = dayOf(now);
  const sessionId = randomUUID();

  transact(db, () => {
    appendEvent(db, {
      at,
      day,
      type: 'session_started',
      payload: { sessionId, blockId, startedAt: at },
    });
    db.prepare(
      `INSERT INTO sessions (id, block_id, day, started_at, stopped_at)
       VALUES (?, ?, ?, ?, NULL)`,
    ).run(sessionId, blockId, day, at);
  });

  return {
    ok: true,
    day,
    session: { id: sessionId, blockId, day, startedAt: at, stoppedAt: null, minutes: null },
  };
}

/**
 * Stop a block's open session and write its duration. Stopping a block that is
 * not running is a refusal, not a silent no-op: the page must not claim it
 * stopped something it did not.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} blockId
 * @param {Date} [now]
 * @returns {SessionResult | null} null when the block does not exist.
 */
export function stopSession(db, blockId, now = new Date()) {
  const block = findBlock(db, blockId);
  if (!block) return null;

  const row = db
    .prepare(
      `SELECT id, day, started_at
         FROM sessions
        WHERE block_id = ? AND stopped_at IS NULL
        ORDER BY started_at, id
        LIMIT 1`,
    )
    .get(blockId);
  if (!row) {
    return invalid('not_running', 'That block has no running session.');
  }

  const at = now.toISOString();
  const sessionId = String(row.id);
  const sessionDay = String(row.day);
  const startedAt = String(row.started_at);
  const durationMinutes = sessionMinutes(startedAt, at);

  transact(db, () => {
    db.prepare('UPDATE sessions SET stopped_at = ? WHERE id = ?').run(at, sessionId);
    appendEvent(db, {
      at,
      // The event states when it happened, which may be the next day at 05:00;
      // the session itself stays on the day it began.
      day: dayOf(now),
      type: 'session_stopped',
      payload: { sessionId, blockId, startedAt, stoppedAt: at, durationMinutes },
    });
  });

  return {
    ok: true,
    day: sessionDay,
    session: {
      id: sessionId,
      blockId,
      day: sessionDay,
      startedAt,
      stoppedAt: at,
      minutes: durationMinutes,
    },
  };
}
