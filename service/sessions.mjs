import { randomUUID } from 'node:crypto';
import { findBlock } from './blocks.mjs';
import { dayOf, isDayKey } from './day.mjs';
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
 * Whole minutes between two absolute timestamps. Floored, because a minute
 * that has not finished has not been worked: a 40-second session records 0
 * minutes, never 1. The absolute timestamps stay in the event, so the exact
 * span is never lost. A clock that jumps backwards yields zero rather than a
 * negative session.
 *
 * @param {string} startedAt
 * @param {string} stoppedAt
 * @returns {number}
 */
export function sessionMinutes(startedAt, stoppedAt) {
  const started = Date.parse(startedAt);
  const stopped = Date.parse(stoppedAt);
  if (!Number.isFinite(started) || !Number.isFinite(stopped)) return 0;
  return Math.max(0, Math.floor((stopped - started) / 60_000));
}

/**
 * The database refusing a second open session. The partial unique index is the
 * last word on the one-current-item invariant; a violation is the same refusal
 * the write path would have given, not a 500.
 *
 * @param {unknown} error
 * @returns {boolean}
 */
function isOpenSessionConflict(error) {
  if (!(error instanceof Error)) return false;
  return /UNIQUE constraint failed.*one_open_session/.test(error.message);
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
 * refusal. A new session is also refused when its start falls inside a session
 * that is already recorded: a minute cannot be worked twice, which keeps the
 * day's worked minutes and every block's coverage additive. The check, the
 * event and the projection row all sit in one write transaction, so two racing
 * starts cannot both pass the check. The database's one_open_session index is
 * the backstop: its violation answers exactly like the check does.
 *
 * The session belongs to the block's day, not to today: a block on 2026-12-01
 * started today writes 2026-12-01 (ADR 0002).
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} blockId
 * @param {Date} [now]
 * @returns {SessionResult | null} null when the block does not exist.
 */
export function startSession(db, blockId, now = new Date()) {
  const block = findBlock(db, blockId);
  if (!block) return null;

  const at = now.toISOString();
  const day = block.day;
  const sessionId = randomUUID();

  try {
    return transact(db, () => {
      const running = findOpenSession(db);
      if (running) {
        return invalid(
          'session_running',
          running.blockId === blockId
            ? 'That block is already running.'
            : `"${running.title ?? 'Another block'}" is already running.`,
        );
      }

      // A clock that moved backwards can ask to start inside a session that
      // already ended later than now. That minute is recorded once; the second
      // session would count it twice and make the day's minutes disagree with
      // the blocks' coverage.
      const covered = db
        .prepare(
          `SELECT stopped_at
             FROM sessions
            WHERE stopped_at IS NOT NULL AND stopped_at > ?
            ORDER BY stopped_at DESC
            LIMIT 1`,
        )
        .get(at);
      if (covered) {
        return invalid('session_overlap', 'That moment is already inside a recorded session.');
      }

      appendEvent(db, {
        at,
        // The started event states the session's day, so a rebuild can restore
        // the row's day from the log alone.
        day,
        type: 'session_started',
        payload: { sessionId, blockId, startedAt: at },
      });
      db.prepare(
        `INSERT INTO sessions (id, block_id, day, started_at, stopped_at)
         VALUES (?, ?, ?, ?, NULL)`,
      ).run(sessionId, blockId, day, at);

      return {
        ok: /** @type {true} */ (true),
        day,
        session: { id: sessionId, blockId, day, startedAt: at, stoppedAt: null, minutes: null },
      };
    });
  } catch (error) {
    if (isOpenSessionConflict(error)) {
      return invalid('session_running', 'Another block is already running.');
    }
    throw error;
  }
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

/**
 * Rebuild the whole sessions projection from the event log alone. The
 * projection is a cache (ADR 0001): emptying it and calling this must produce
 * the same rows — the stopped ones and the open one — so a corrupted view is a
 * rebuild rather than a loss.
 *
 * `session_started` opens a row with the day the event states, which is the day
 * the session belongs to. `session_stopped` closes the row with its own
 * timestamp. An event that names no session, or names one that was never
 * started, cannot be replayed and is skipped; the rest of the log still can.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {{ ok: true, value: number }}
 */
export function rebuildSessions(db) {
  return transact(db, () => {
    db.prepare('DELETE FROM sessions').run();

    const events = db
      .prepare(
        `SELECT day, type, payload
           FROM events
          WHERE type IN ('session_started', 'session_stopped')
          ORDER BY at, rowid`,
      )
      .all();

    const open = db.prepare(
      `INSERT OR REPLACE INTO sessions (id, block_id, day, started_at, stopped_at)
       VALUES (?, ?, ?, ?, NULL)`,
    );
    const close = db.prepare(
      'UPDATE sessions SET stopped_at = ? WHERE id = ? AND stopped_at IS NULL',
    );

    let replayed = 0;

    for (const event of events) {
      const type = String(event.type);
      const eventDay = String(event.day);
      /** @type {Record<string, unknown>} */
      let payload;
      try {
        payload = JSON.parse(String(event.payload));
      } catch {
        // A malformed event cannot be replayed; the rest of the log still can.
        continue;
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) continue;

      const sessionId = payload.sessionId;
      const blockId = payload.blockId;
      if (typeof sessionId !== 'string' || typeof blockId !== 'string') continue;
      // The row's day comes from the event row, never from the payload.
      if (!isDayKey(eventDay)) continue;

      if (type === 'session_started') {
        const startedAt = payload.startedAt;
        if (typeof startedAt !== 'string') continue;
        // The log orders by `at`, but the row states the moment itself.
        if (!Number.isFinite(Date.parse(startedAt))) continue;
        open.run(sessionId, blockId, eventDay, startedAt);
        replayed += 1;
        continue;
      }

      const stoppedAt = payload.stoppedAt;
      if (typeof stoppedAt !== 'string' || !Number.isFinite(Date.parse(stoppedAt))) continue;
      const result = close.run(stoppedAt, sessionId);
      if (Number(result.changes) > 0) replayed += 1;
    }

    return { ok: /** @type {true} */ (true), value: replayed };
  });
}
