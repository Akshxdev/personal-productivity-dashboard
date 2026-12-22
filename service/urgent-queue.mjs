import { randomUUID } from 'node:crypto';
import { isDayKey } from './day.mjs';
import { appendEvent, transact } from './events.mjs';

/**
 * The urgent queue is a projection of the event log (ADR 0001), like the day,
 * the sessions and the backlog. A queued urgent block waits behind the session
 * that was running when the person answered "keep running".
 *
 * Two facts:
 *
 * - `urgent_queued` — `{ queueId, sessionId, blockId, day, title, at }`. The
 *   event row's `day` is the queued block's day, so the day rebuild sees it.
 * - `urgent_started` — `{ queueId, blockId, title, started, reason }`. Written
 *   when the session it waited for ends. `started` is false when the block was
 *   gone or its day had sealed; the item is still consumed, because the moment
 *   it waited for has passed.
 *
 * Consuming never deletes a row: it stamps `consumed_at`, so the record of the
 * wait stays. `urgent_queue` may be emptied and replayed from the log.
 */

const QUEUED_EVENT = 'urgent_queued';
const STARTED_EVENT = 'urgent_started';

const SELECT_ROW = `SELECT id, session_id, block_id, day, title, created_at, consumed_at
                       FROM urgent_queue`;

/**
 * @typedef {{
 *   id: string,
 *   sessionId: string,
 *   blockId: string,
 *   day: string,
 *   title: string,
 *   createdAt: string,
 *   consumedAt: string | null,
 * }} QueueRow
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @param {Record<string, unknown>} row
 * @returns {QueueRow}
 */
function toRow(row) {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    blockId: String(row.block_id),
    day: String(row.day),
    title: String(row.title),
    createdAt: String(row.created_at),
    consumedAt:
      row.consumed_at === null || row.consumed_at === undefined
        ? null
        : String(row.consumed_at),
  };
}

/**
 * Everything still waiting behind one session, oldest first. More than one
 * item may wait: the page queues behind without asking a second time.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} sessionId
 * @returns {QueueRow[]}
 */
export function readPendingQueue(db, sessionId) {
  return db
    .prepare(
      `${SELECT_ROW}
        WHERE session_id = ? AND consumed_at IS NULL
        ORDER BY created_at, id`,
    )
    .all(sessionId)
    .map((row) => toRow(/** @type {Record<string, unknown>} */ (row)));
}

/**
 * The oldest item waiting behind a session, or null. The day read uses this to
 * tell the strip that something is queued.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} sessionId
 * @returns {QueueRow | null}
 */
export function readQueuedUrgent(db, sessionId) {
  return readPendingQueue(db, sessionId)[0] ?? null;
}

/**
 * The queue row for one queued block, so a repeated request can answer with
 * what it already wrote.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} blockId
 * @returns {QueueRow | null}
 */
export function readQueueByBlock(db, blockId) {
  const row = db.prepare(`${SELECT_ROW} WHERE block_id = ?`).get(blockId);
  if (!row) return null;
  return toRow(/** @type {Record<string, unknown>} */ (row));
}

/**
 * Queue an urgent block behind a running session, inside the caller's
 * transaction. The block itself is already created in that transaction; this
 * records the wait.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   sessionId: string,
 *   block: { id: string, day: string, title: string },
 *   at: string,
 *   queueId?: string,
 * }} input
 * @returns {QueueRow}
 */
export function queueUrgentInTransaction(db, input) {
  const queueId = input.queueId ?? randomUUID();
  appendEvent(db, {
    at: input.at,
    // The queued block's day, so the day rebuild and the log see it there.
    day: input.block.day,
    type: QUEUED_EVENT,
    payload: {
      queueId,
      sessionId: input.sessionId,
      blockId: input.block.id,
      day: input.block.day,
      title: input.block.title,
      at: input.at,
    },
  });
  db.prepare(
    `INSERT INTO urgent_queue (id, session_id, block_id, day, title, created_at, consumed_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL)`,
  ).run(queueId, input.sessionId, input.block.id, input.block.day, input.block.title, input.at);

  const row = db.prepare(`${SELECT_ROW} WHERE id = ?`).get(queueId);
  if (!row) throw new Error('The queued urgent block was written but cannot be read.');
  return toRow(/** @type {Record<string, unknown>} */ (row));
}

/**
 * Consume one queued item, inside the caller's transaction. It is consumed
 * whether or not its session could be opened: `started` and `reason` say what
 * happened, and the row keeps its `consumed_at`.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {QueueRow} row
 * @param {{ at: string, eventDay: string, started: boolean, reason: string | null }} outcome
 * @returns {QueueRow}
 */
export function markQueuedConsumedInTransaction(db, row, outcome) {
  appendEvent(db, {
    at: outcome.at,
    day: outcome.eventDay,
    type: STARTED_EVENT,
    payload: {
      queueId: row.id,
      blockId: row.blockId,
      title: row.title,
      started: outcome.started,
      reason: outcome.reason,
    },
  });
  db.prepare(
    'UPDATE urgent_queue SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL',
  ).run(outcome.at, row.id);

  return { ...row, consumedAt: outcome.at };
}

/**
 * Rebuild the whole queue projection from the log. The projection is a cache
 * (ADR 0001): emptying it and replaying must restore every wait — the pending
 * ones and the consumed ones, with the moment they were consumed.
 *
 * A malformed event cannot be replayed; the rest of the log still can.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {{ ok: true, value: number }}
 */
export function rebuildUrgentQueue(db) {
  return transact(db, () => {
    db.prepare('DELETE FROM urgent_queue').run();

    const events = db
      .prepare(
        `SELECT at, day, type, payload
           FROM events
          WHERE type IN ('urgent_queued', 'urgent_started')
          ORDER BY COALESCE(hlc, at), id`,
      )
      .all();

    const findByBlock = db.prepare('SELECT id FROM urgent_queue WHERE block_id = ?');
    const findById = db.prepare('SELECT id FROM urgent_queue WHERE id = ?');
    const insert = db.prepare(
      `INSERT INTO urgent_queue
         (id, session_id, block_id, day, title, created_at, consumed_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL)`,
    );
    const consume = db.prepare(
      'UPDATE urgent_queue SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL',
    );

    let replayed = 0;
    /** @type {Map<string, string>} */
    const aliasQueueId = new Map();

    for (const event of events) {
      const type = String(event.type);
      const at = String(event.at);
      const eventDay = String(event.day);

      /** @type {Record<string, unknown>} */
      let payload;
      try {
        payload = JSON.parse(String(event.payload));
      } catch {
        continue;
      }
      if (!isRecord(payload)) continue;
      if (typeof payload.queueId !== 'string') continue;
      if (!Number.isFinite(Date.parse(at))) continue;

      if (type === QUEUED_EVENT) {
        if (typeof payload.sessionId !== 'string') continue;
        if (typeof payload.blockId !== 'string') continue;
        if (typeof payload.title !== 'string') continue;
        // The row's day comes from the event row, never from the payload.
        if (!isDayKey(eventDay)) continue;

        const existingByBlock = findByBlock.get(payload.blockId);
        if (existingByBlock) {
          aliasQueueId.set(payload.queueId, String(existingByBlock.id));
          continue;
        }
        if (findById.get(payload.queueId)) continue;

        insert.run(
          payload.queueId,
          payload.sessionId,
          payload.blockId,
          eventDay,
          payload.title,
          at,
        );
        replayed += 1;
        continue;
      }

      const resolvedQueueId = aliasQueueId.get(payload.queueId) ?? payload.queueId;
      const result = consume.run(at, resolvedQueueId);
      if (Number(result.changes) > 0) replayed += 1;
    }

    return { ok: /** @type {true} */ (true), value: replayed };
  });
}
