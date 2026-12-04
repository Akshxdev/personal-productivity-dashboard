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
 * Append one immutable event. Nothing in the system updates or deletes it.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ at: string, day: string, type: string, payload: unknown }} event
 * @returns {string} the event id
 */
export function appendEvent(db, event) {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO events (id, at, day, type, payload)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(id, event.at, event.day, event.type, JSON.stringify(event.payload));
  return id;
}
