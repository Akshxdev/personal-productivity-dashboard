import type { EventRow } from '../core/events'
import type { Database } from 'sql.js'

/**
 * A Projector turns one Event into columns of the view. The engine writes the
 * event row itself into `events`; a projector adds the domain projection
 * (a block row, a session row, a habit tick) inside the same SQLite transaction,
 * so a replayed view is all-or-nothing per event.
 *
 * `validate` runs under the write lock against freshly replayed state, before
 * the event is committed to the journal. A rejection aborts the write: the
 * journal never holds an event the projection could not accept.
 *
 * The list is empty in ticket #18. The projection tickets (#19 onward) add
 * projectors here; the engine, the checkpoint and the write path need no
 * change to pick them up.
 */
export interface Projector {
  /** Event kinds this projector handles. */
  readonly handles: readonly string[]
  validate?(db: Database, row: EventRow): void
  apply(db: Database, row: EventRow): void
}

export const PROJECTORS: readonly Projector[] = []

export function projectorsFor(kind: string): Projector[] {
  return PROJECTORS.filter((projector) => projector.handles.includes(kind))
}

export function validateProjectors(db: Database, row: EventRow): void {
  for (const projector of projectorsFor(row.kind)) {
    projector.validate?.(db, row)
  }
}

export function applyProjectors(db: Database, row: EventRow): void {
  for (const projector of projectorsFor(row.kind)) {
    projector.apply(db, row)
  }
}
