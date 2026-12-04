import { randomUUID } from 'node:crypto';

/**
 * The write path for the event log (ADR 0001). Every mutation appends one
 * immutable event, and does it inside the same transaction as the projection
 * it changes: either both land or neither does.
 */

/**
 * Run `work` inside one write transaction. Either the event and the
 * projection land together, or neither does.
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
 * Append one event. Append-only: nothing here updates or deletes.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ at: string, day: string, type: string, payload: unknown }} event
 */
export function appendEvent(db, event) {
  db.prepare(
    `INSERT INTO events (id, at, day, type, payload)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(randomUUID(), event.at, event.day, event.type, JSON.stringify(event.payload));
}
