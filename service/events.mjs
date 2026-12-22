import { randomUUID } from 'node:crypto';

/**
 * The append-only write path for the event log (ADR 0001). Every mutation
 * appends its immutable event and updates the projection it changes inside the
 * same transaction: either both land, or neither does. Nothing here updates or
 * deletes an event.
 */

/**
 * Run `work` inside one write transaction. Either every event and every
 * projection row lands, or none does.
 *
 * @template T
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {() => T} work
 * @returns {T}
 */
export function transact(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The transaction was already closed; the original error is the useful one.
    }
    throw error;
  }
}

/**
 * The actor whose write is executing on this worker/service turn. The router
 * serialises requests, so one module-level actor is enough: `withEventActor`
 * sets it around `route()` and restores the previous value afterwards.
 *
 * @type {'agent' | null}
 */
let activeActor = null;

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Run `work` with every event written inside it tagged `actor: 'agent'`.
 * Works for both synchronous and promise-returning work: the previous actor is
 * restored when the work returns, throws, or settles.
 *
 * @template T
 * @param {'agent' | null | undefined} actor
 * @param {() => T} work
 * @returns {T}
 */
export function withEventActor(actor, work) {
  const previous = activeActor;
  activeActor = actor === 'agent' ? 'agent' : null;
  try {
    const result = work();
    if (
      result !== null &&
      typeof result === 'object' &&
      typeof (/** @type {{ then?: unknown }} */ (result).then) === 'function'
    ) {
      return /** @type {T} */ (
        Promise.resolve(result).finally(() => {
          activeActor = previous;
        })
      );
    }
    activeActor = previous;
    return result;
  } catch (error) {
    activeActor = previous;
    throw error;
  }
}

const HLC_SUFFIX_PATTERN = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)-(\d{6})-/;

/**
 * Assign a monotonic canonical HLC string for `event.at` so sequential writes
 * sharing a frozen timestamp still replay in write order under
 * `ORDER BY COALESCE(hlc, at), id` (ADR 0010), without shifting deliberately
 * backdated timestamps.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} at
 * @returns {string | null}
 */
function nextServiceHlc(db, at) {
  if (typeof at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(at)) {
    return null;
  }
  const existing = db
    .prepare('SELECT hlc FROM events WHERE at = ? AND hlc IS NOT NULL ORDER BY hlc DESC LIMIT 1')
    .get(at);
  let counter = 0;
  if (existing && typeof existing.hlc === 'string') {
    const match = HLC_SUFFIX_PATTERN.exec(existing.hlc);
    if (match && match[1] === at) {
      counter = Number(match[2]) + 1;
    }
  }
  return `${at}-${String(counter).padStart(6, '0')}-service`;
}

/**
 * Append one immutable event. Nothing in the system updates or deletes it.
 * A write made through the WebMCP router carries `actor: 'agent'` in its
 * payload; human and system writes stay untagged, which reads as `'user'`.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ at: string, day: string, type: string, payload: unknown, hlc?: string | null }} event
 * @returns {string} the event id
 */
export function appendEvent(db, event) {
  const id = randomUUID();
  const payload =
    activeActor === 'agent' && isRecord(event.payload)
      ? { ...event.payload, actor: 'agent' }
      : event.payload;
  const hlc =
    typeof event.hlc === 'string' && event.hlc.length > 0
      ? event.hlc
      : nextServiceHlc(db, event.at);
  db.prepare(
    `INSERT INTO events (id, at, day, type, payload, hlc)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, event.at, event.day, event.type, JSON.stringify(payload), hlc);
  return id;
}
