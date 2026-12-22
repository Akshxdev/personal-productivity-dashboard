import { randomUUID } from 'node:crypto';
import { findBlock } from './blocks.mjs';
import { dayOf, isDayKey } from './day.mjs';
import { appendEvent, transact } from './events.mjs';
import { isDaySealed, sealedDayFailure } from './seal.mjs';
import { isDayMarkedOff, markedOffDayFailure } from './off-day-state.mjs';
import {
  markQueuedConsumedInTransaction,
  readPendingQueue,
} from './urgent-queue.mjs';

/**
 * Sessions are a projection of the event log (ADR 0001): `session_started`
 * and `session_stopped` are the facts, and the `sessions` row is the span they
 * describe. Starting a block opens exactly one session; stopping it closes
 * that session and writes the duration.
 *
 * A session belongs to the day it began. A session that runs across midnight
 * keeps the day of its start, so the day it belongs to still reports it,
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
 * Open a session inside the caller's transaction: append `session_started` and
 * insert the open row. This is the write, not the rule. The caller owns the
 * one-current-item check and the seal, so the interruption path can stop one
 * session and start another in a single transaction.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ blockId: string, day: string, at: string, sessionId?: string }} start
 * @returns {SessionRow}
 */
export function openSessionInTransaction(db, start) {
  const sessionId = start.sessionId ?? randomUUID();
  appendEvent(db, {
    at: start.at,
    // The started event states the session's day, so a rebuild can restore
    // the row's day from the log alone.
    day: start.day,
    type: 'session_started',
    payload: { sessionId, blockId: start.blockId, startedAt: start.at },
  });
  db.prepare(
    `INSERT INTO sessions (id, block_id, day, started_at, stopped_at)
     VALUES (?, ?, ?, ?, NULL)`,
  ).run(sessionId, start.blockId, start.day, start.at);

  return {
    id: sessionId,
    blockId: start.blockId,
    day: start.day,
    startedAt: start.at,
    stoppedAt: null,
    minutes: null,
  };
}

/**
 * Close a block's open session inside the caller's transaction. The minutes
 * belong to the session's own block and are floored from the absolute span, so
 * an interruption keeps exactly the work done before it and moves none of it
 * to the block that took over.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} blockId
 * @param {string} at
 * @param {string} eventDay the day the stopping instant maps to
 * @returns {SessionRow | null} null when the block has no open session
 */
export function closeSessionInTransaction(db, blockId, at, eventDay) {
  const row = db
    .prepare(
      `SELECT id, day, started_at
         FROM sessions
        WHERE block_id = ? AND stopped_at IS NULL
        ORDER BY started_at, id
        LIMIT 1`,
    )
    .get(blockId);
  if (!row) return null;

  const sessionId = String(row.id);
  const sessionDay = String(row.day);
  const startedAt = String(row.started_at);
  const durationMinutes = sessionMinutes(startedAt, at);

  db.prepare('UPDATE sessions SET stopped_at = ? WHERE id = ?').run(at, sessionId);
  appendEvent(db, {
    at,
    // The event states when it happened, which may be the next day at 00:00;
    // the session itself stays on the day it began.
    day: eventDay,
    type: 'session_stopped',
    payload: { sessionId, blockId, startedAt, stoppedAt: at, durationMinutes },
  });

  return {
    id: sessionId,
    blockId,
    day: sessionDay,
    startedAt,
    stoppedAt: at,
    minutes: durationMinutes,
  };
}

/**
 * Consume every urgent item that was queued behind a session that just
 * stopped, inside the caller's transaction (ticket 08, restored "keep
 * running"). The promise was "starts when this session ends", so the oldest
 * item starts here; the rest are consumed without starting, because exactly
 * one session may be open and the day must not show two current items.
 *
 * An item whose block was removed, or whose day sealed while it waited, is
 * still consumed — the moment it waited for has passed — and its outcome says
 * it did not start.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} sessionId the session that ended
 * @param {string} at
 * @param {string} eventDay the day the stopping instant maps to
 * @returns {{
 *   queueId: string,
 *   blockId: string,
 *   title: string,
 *   started: boolean,
 *   reason: string | null,
 *   session: SessionRow | null,
 *   consumed: number,
 *   waiting: number,
 * } | null}
 */
export function consumeQueueInTransaction(db, sessionId, at, eventDay) {
  const pending = readPendingQueue(db, sessionId);
  if (pending.length === 0) return null;

  /** @type {Array<{ queueId: string, blockId: string, title: string, started: boolean, reason: string | null, session: SessionRow | null }>} */
  const outcomes = [];
  let startedAny = false;

  for (const row of pending) {
    const block = findBlock(db, row.blockId);
    /** @type {string | null} */
    let reason = null;
    if (!block) reason = 'block_missing';
    else if (isDaySealed(db, block.day)) reason = 'day_sealed';
    else if (startedAny) reason = 'behind';

    const start = reason === null;
    markQueuedConsumedInTransaction(db, row, {
      at,
      eventDay,
      started: start,
      reason,
    });

    /** @type {SessionRow | null} */
    let session = null;
    if (start && block) {
      session = openSessionInTransaction(db, {
        blockId: block.id,
        day: block.day,
        at,
      });
      startedAny = true;
    }

    outcomes.push({
      queueId: row.id,
      blockId: row.blockId,
      title: row.title,
      started: start,
      reason,
      session,
    });
  }

  // The answer names the item that started, so the page can say what is now
  // current; with none, it names the oldest one and why it did not start.
  const chosen = outcomes.find((outcome) => outcome.started) ?? outcomes[0];
  return {
    ...chosen,
    consumed: outcomes.length,
    waiting: outcomes.filter((outcome) => !outcome.started).length,
  };
}

/**
 * Start a block. Refused while any session is open, because there is exactly
 * one current item; the quick-start path (ticket 08) offers the interruption
 * choices instead of a refusal. The check, the event and the projection row
 * all sit in one write transaction, so two racing starts cannot both pass the
 * check. The database's one_open_session index is the backstop: its violation
 * answers exactly like the check does.
 *
 * The session belongs to the block's day, not to today: a block on 2026-12-01
 * started today writes 2026-12-01.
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
      // A sealed day is over: nothing new starts on it. Stopping is still
      // allowed, or a session open at midnight could never be closed.
      if (isDaySealed(db, day)) return sealedDayFailure(day);
      if (isDayMarkedOff(db, day)) return markedOffDayFailure(day);

      const running = findOpenSession(db);
      if (running) {
        return invalid(
          'session_running',
          running.blockId === blockId
            ? 'That block is already running.'
            : `"${running.title ?? 'Another block'}" is already running.`,
        );
      }

      // One open session at a time is the whole overlap rule. The unique index
      // below is the database's word on it; a clock that moves backwards can
      // still record a corrected session, which is the point of the event log.
      const session = openSessionInTransaction(db, { blockId, day, at, sessionId });

      return { ok: /** @type {true} */ (true), day, session };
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

  const at = now.toISOString();
  const eventDay = dayOf(now);
  const result = transact(db, () => {
    const closed = closeSessionInTransaction(db, blockId, at, eventDay);
    if (!closed) return null;
    // "It starts when this session ends": the queue is consumed in the same
    // transaction as the stop, so no retry or crash can separate the two.
    return {
      closed,
      queuedStart: consumeQueueInTransaction(db, closed.id, at, eventDay),
    };
  });

  if (result === null) {
    return invalid('not_running', 'That block has no running session.');
  }

  return {
    ok: true,
    day: result.closed.day,
    session: result.closed,
    queuedStart: result.queuedStart,
  };
}

/**
 * Pair `session_started` and `session_stopped` events in memory so overlapping
 * completed sessions from offline devices never erase each other through the
 * `one_open_session` unique index (ADR 0010).
 *
 * When two or more sessions remain genuinely open (no matching
 * `session_stopped`), the most recently started session stays open and each
 * earlier open session is auto-closed at the winning session's `started_at`.
 *
 * @param {Array<{ id?: unknown, at?: unknown, hlc?: unknown, day: unknown, type: unknown, payload: unknown }>} events
 * @returns {{
 *   sessions: Array<{ id: string, blockId: string, day: string, startedAt: string, stoppedAt: string | null }>,
 *   autoClosed: Array<{
 *     sessionId: string,
 *     blockId: string,
 *     day: string,
 *     startedAt: string,
 *     closedAt: string,
 *     supersededBySessionId: string,
 *     supersededByBlockId: string,
 *   }>,
 * }}
 */
function pairSessions(events) {
  /** @type {Map<string, { id: string, blockId: string, day: string, startedAt: string, stoppedAt: string | null, startMs: number, eventOrder: string, eventId: string }>} */
  const byId = new Map();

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
      const startMs = Date.parse(startedAt);
      if (!Number.isFinite(startMs)) continue;
      if (byId.has(sessionId)) continue;
      byId.set(sessionId, {
        id: sessionId,
        blockId,
        day: eventDay,
        startedAt,
        stoppedAt: null,
        startMs,
        eventOrder: typeof event.hlc === 'string' && event.hlc.length > 0
          ? event.hlc
          : String(event.at ?? startedAt),
        eventId: String(event.id ?? sessionId),
      });
      continue;
    }

    const stoppedAt = payload.stoppedAt;
    if (typeof stoppedAt !== 'string' || !Number.isFinite(Date.parse(stoppedAt))) continue;
    const existing = byId.get(sessionId);
    if (!existing || existing.stoppedAt !== null) continue;
    existing.stoppedAt = stoppedAt;
  }

  const openSessions = [...byId.values()]
    .filter((session) => session.stoppedAt === null)
    .sort((left, right) => {
      if (left.startMs !== right.startMs) return left.startMs - right.startMs;
      if (left.eventOrder !== right.eventOrder) {
        return left.eventOrder < right.eventOrder ? -1 : 1;
      }
      if (left.id === right.id) return 0;
      return left.id < right.id ? -1 : 1;
    });

  /** @type {Array<{ sessionId: string, blockId: string, day: string, startedAt: string, closedAt: string, supersededBySessionId: string, supersededByBlockId: string }>} */
  const autoClosed = [];
  if (openSessions.length > 1) {
    const winner = openSessions[openSessions.length - 1];
    for (let index = 0; index < openSessions.length - 1; index += 1) {
      const earlier = openSessions[index];
      if (!earlier || !winner) continue;
      earlier.stoppedAt = winner.startedAt;
      autoClosed.push({
        sessionId: earlier.id,
        blockId: earlier.blockId,
        day: earlier.day,
        startedAt: earlier.startedAt,
        closedAt: winner.startedAt,
        supersededBySessionId: winner.id,
        supersededByBlockId: winner.blockId,
      });
    }
  }

  const sessions = [...byId.values()].map((session) => ({
    id: session.id,
    blockId: session.blockId,
    day: session.day,
    startedAt: session.startedAt,
    stoppedAt: session.stoppedAt,
  }));

  return { sessions, autoClosed };
}

/**
 * Inspect the event log for genuinely concurrent open sessions that
 * `rebuildSessions` auto-closes to satisfy `one_open_session` (ADR 0010).
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} [dayKey]
 */
export function findAutoClosedSessions(db, dayKey) {
  const events = db
    .prepare(
      `SELECT id, at, hlc, day, type, payload
         FROM events
        WHERE type IN ('session_started', 'session_stopped')
        ORDER BY COALESCE(hlc, at), id`,
    )
    .all();
  const { autoClosed } = pairSessions(events);
  if (typeof dayKey === 'string') {
    return autoClosed.filter((entry) => entry.day === dayKey);
  }
  return autoClosed;
}

/**
 * Rebuild the whole sessions projection from the event log alone. The
 * projection is a cache (ADR 0001): emptying it and calling this must produce
 * the same rows — the stopped ones and the open one — so a corrupted view is a
 * rebuild rather than a loss.
 *
 * Pairs `session_started` and `session_stopped` in memory before writing so
 * overlapping completed sessions preserve all worked minutes, and when two
 * sessions are genuinely open concurrently keeps the most recently started
 * active while closing the earlier one at that instant.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {{ ok: true, value: number, autoClosed: ReturnType<typeof findAutoClosedSessions> }}
 */
export function rebuildSessions(db) {
  return transact(db, () => {
    db.prepare('DELETE FROM sessions').run();

    const events = db
      .prepare(
        `SELECT id, at, hlc, day, type, payload
           FROM events
          WHERE type IN ('session_started', 'session_stopped')
          ORDER BY COALESCE(hlc, at), id`,
      )
      .all();

    const { sessions, autoClosed } = pairSessions(events);

    const insert = db.prepare(
      `INSERT INTO sessions (id, block_id, day, started_at, stopped_at)
       VALUES (?, ?, ?, ?, ?)`,
    );

    let replayed = 0;
    for (const session of sessions) {
      insert.run(session.id, session.blockId, session.day, session.startedAt, session.stoppedAt);
      replayed += 1;
      if (session.stoppedAt !== null) replayed += 1;
    }

    return { ok: /** @type {true} */ (true), value: replayed, autoClosed };
  });
}
