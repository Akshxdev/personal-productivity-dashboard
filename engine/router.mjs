import schemaSql from '../service/schema.sql?raw'
import { loadSqlJs } from './sql.ts'
import { View } from './view.ts'
import {
  assertEventInput,
  assertEventRow,
  parseEventsJsonl,
} from '../core/events.ts'
import { VIEW_SCHEMA_VERSION } from '../core/schema.ts'
import { dayBounds, dayOf, isDayKey } from '../service/day.mjs'
import {
  createBlock,
  duplicateBlock,
  findBlock,
  readDayBlock,
  readDayProjection,
  rebuildDay,
  removeBlock,
  restoreBlock,
  updateBlock,
} from '../service/blocks.mjs'
import {
  readDaySessions,
  rebuildSessions,
  startSession,
  stopSession,
} from '../service/sessions.mjs'
import { isDaySealed, recordInstallDay, sealDay, sealDueDays } from '../service/seal.mjs'
import {
  isDayMarkedOff,
  markDayOff,
  unmarkDayOff,
} from '../service/off-days.mjs'
import {
  IDEA_STATUSES,
  createIdea,
  findIdea,
  pickIdea,
  readIdeas,
  rebuildIdeas,
  reorderIdeas,
  updateIdea,
} from '../service/ideas.mjs'
import {
  createNote,
  deleteNote,
  listNotes,
  readNote,
  readNoteById,
  updateNote,
  writeCheck,
  writeCheckById,
  writeNote,
} from '../service/notes.mjs'
import {
  completeBacklogItemLate,
  dropBacklogItem,
  enterInterruptedBlock,
  findBacklogItem,
  readBacklogPayload,
  rebuildBacklog,
  rescheduleBacklogItem,
  sweepMissedBacklog,
  writeBacklogNote,
} from '../service/backlog.mjs'
import { annotateEvent, readDayLog } from '../service/log.mjs'
import {
  createHabit,
  findHabit,
  readHabitsSurface,
  rebuildHabits,
  updateHabit,
  writeHabitTick,
} from '../service/habits.mjs'
import { startUrgent } from '../service/interrupt.mjs'
import { readQueuedUrgent, rebuildUrgentQueue } from '../service/urgent-queue.mjs'
import { copyDayPlan, moveBlockToDay, readWeekProjection } from '../service/week.mjs'
import { monthKeyFrom, readMonthProjection } from '../service/month.mjs'
import { SqlJsStatements } from '../service/sqljs-statements.mjs'
import { withEventActor } from '../service/events.mjs'

/**
 * The router: the v1 request surface, answered from the engine's view.
 *
 * The engine owns the record (Events in IndexedDB) and the replay. The service
 * modules own every domain rule and expect the v1 SQLite shape: an `events`
 * table with `at`, `day`, `type` and `payload`, plus one projection table per
 * module. This file bridges the two without touching either:
 *
 * - a service-shaped database (`domain`) is replayed from the engine's view,
 *   translating each v2 Event (`seq`, `ts`, `kind`, `payload.dayKey`) into the
 *   v1 row the modules read;
 * - a request is routed exactly as `service/server.mjs` routes it, calling the
 *   same module functions and answering the same JSON;
 * - a command appends its v1 Events to the `domain` table in the module's own
 *   transaction; this file then translates the new rows back into Events and
 *   `engine.appendMany` writes them to the journal before the answer is sent.
 *   Only after the commit does a projection get rebuilt, reading the `domain`
 *   log, so a cached projection can never describe an unwritten fact.
 *
 * The translation is lossless: `kind = type` with the first `_` turned into
 * `.` (`block_created` <-> `block.created`), `ts = at`, `dayKey = day`, and the
 * v1 event id is carried in the Event payload as `v1Id` so a replayed row keeps
 * the id the Log and the annotations already name.
 */

export const SERVICE_VERSION = '0.1.0'

/** Same ceiling as the HTTP service. A worker body is structured, not streamed. */
const MAX_BODY_BYTES = 64 * 1024

const DAY_PATH = /^\/api\/day\/([^/]+)$/
const WEEK_PATH = /^\/api\/week\/([^/]+)$/
const MONTH_PATH = /^\/api\/month\/([^/]+)$/
const COPY_DAY_PATH = /^\/api\/day\/([^/]+)\/copy$/
const LOG_PATH = /^\/api\/day\/([^/]+)\/log$/
const SEAL_PATH = /^\/api\/day\/([^/]+)\/seal$/
const DAY_OFF_PATH = /^\/(?:api\/)?day\/([^/]+)\/off$/
const EVENT_ANNOTATION_PATH = /^\/api\/events\/([^/]+)\/annotation$/
const EVENT_PATH = /^\/api\/events\/([^/]+)$/
const REBUILD_PATH = /^\/api\/day\/([^/]+)\/rebuild$/
const BACKLOG_SWEEP_PATH = /^\/api\/day\/([^/]+)\/backlog$/
const SESSIONS_REBUILD_PATH = '/api/sessions/rebuild'
const URGENT_PATH = '/api/urgent'
const URGENT_QUEUE_REBUILD_PATH = '/api/urgent/queue/rebuild'
const BLOCK_PATH = /^\/api\/blocks\/([^/]+)$/
const BLOCK_MOVE_PATH = /^\/api\/blocks\/([^/]+)\/move$/
const SESSION_PATH = /^\/api\/blocks\/([^/]+)\/(start|stop)$/
const BLOCK_INTERRUPT_PATH = /^\/api\/blocks\/([^/]+)\/interrupt$/
const BLOCK_RESTORE_PATH = /^\/api\/blocks\/([^/]+)\/restore$/
const BLOCK_DUPLICATE_PATH = /^\/api\/blocks\/([^/]+)\/duplicate$/
const IDEA_PATH = /^\/api\/ideas\/([^/]+)$/
const IDEA_PICK_PATH = /^\/api\/ideas\/([^/]+)\/pick$/
const IDEAS_REBUILD_PATH = '/api/ideas/rebuild'
const IDEAS_REORDER_PATH = '/api/ideas/reorder'
const NOTE_PATH = /^\/api\/notes\/([^/]+)$/
const NOTE_CHECKS_PATH = /^\/api\/notes\/([^/]+)\/checks$/
const NOTE_ITEM_CHECKS_PATH = /^\/api\/notes\/items?\/([^/]+)\/checks$/
const NOTE_ITEM_PATH = /^\/api\/notes\/items?\/([^/]+)$/
const BACKLOG_PATH = '/api/backlog'
const BACKLOG_REBUILD_PATH = '/api/backlog/rebuild'
const BACKLOG_ITEM_PATH = /^\/api\/backlog\/([^/]+)$/
const HABITS_PATH = '/api/habits'
const HABITS_REBUILD_PATH = '/api/habits/rebuild'
const HABIT_TICKS_PATH = '/api/habits/ticks'
const HABIT_PATH = /^\/api\/habits\/([^/]+)$/
const BACKLOG_VERB_PATH = /^\/api\/backlog\/([^/]+)\/(reschedule|done|drop)$/
const EXPORT_PATH = '/api/export'
const SNAPSHOT_PATH = '/api/snapshot'
const IMPORT_PATH = '/api/import'
// The archive's two missing halves. `/api/export` answers the checkpoint as
// bytes, which is a copy but not the record in a form another tool can read;
// `/api/events` answers the same log as rows, in seq order. `/api/import`
// replaces the record; `/api/wipe` empties it, which is a different sentence
// ("there is nothing") and must not be spelled as an import of nothing.
const EVENTS_PATH = '/api/events'
const WIPE_PATH = '/api/wipe'

/**
 * The v1 schema, straight from the file the service applies, plus one column
 * the service never needed: the Event's `seq` on the translated row. It is how
 * this file knows which view events have already been replayed and which rows
 * are still waiting to be written to the journal (`seq IS NULL`).
 *
 * The domain database is created once per worker boot, never migrated, so the
 * `ALTER TABLE` is safe.
 */
const DOMAIN_SCHEMA_SQL = `${schemaSql}
ALTER TABLE events ADD COLUMN seq INTEGER;
CREATE UNIQUE INDEX IF NOT EXISTS events_seq ON events (seq);
-- service/db.mjs adds this after migrating an older file; the domain database
-- is created fresh, so the schema file's table already has the columns.
CREATE INDEX IF NOT EXISTS ideas_queue ON ideas (q_order, id);
`

/* ------------------------------------------------------------------ */
/* Translation: a v2 Event <-> a v1 event row                          */
/* ------------------------------------------------------------------ */

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parsePayload(text) {
  try {
    const parsed = JSON.parse(String(text))
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** `block_created` -> `block.created`; the one rule both vocabularies share. */
export function kindOf(type) {
  return String(type).replace('_', '.')
}

/** `block.created` -> `block_created`. */
export function typeOf(kind) {
  return String(kind).replace('.', '_')
}

/**
 * The v1 row a v2 Event replays into. The payload is the Event's payload
 * without the two keys this layer adds (`dayKey` duplicates the row's day,
 * `v1Id` is the v1 id); a v2-native event keeps its own id.
 */
export function toServiceRow(event) {
  const payload = parsePayload(event.payload) ?? {}
  const day =
    typeof payload.dayKey === 'string'
      ? payload.dayKey
      : typeof payload.day === 'string'
        ? payload.day
        : String(event.ts).slice(0, 10)
  const hlc =
    typeof event.hlc === 'string' && event.hlc.length > 0
      ? event.hlc
      : typeof payload.hlc === 'string' && payload.hlc.length > 0
        ? payload.hlc
        : null
  const body = { ...payload }
  delete body.dayKey
  delete body.v1Id
  delete body.hlc
  delete body.deviceId
  delete body.originSeq
  const id = typeof payload.v1Id === 'string' ? payload.v1Id : event.id
  return {
    seq: Number(event.seq),
    id,
    at: String(event.ts),
    hlc,
    day,
    type: typeOf(event.kind),
    payload: JSON.stringify(body),
  }
}

/**
 * The Event a new v1 row becomes. `id`, `seq` and `schema` are left to the
 * engine; `ts` is the row's own `at`, so a replay keeps the module's clock.
 */
export function toEngineInput(row) {
  const payload = parsePayload(row.payload) ?? {}
  return {
    ts: String(row.at),
    kind: kindOf(row.type),
    payload: { ...payload, dayKey: String(row.day), v1Id: String(row.id) },
  }
}

/** Every day an event row can touch, for a per-day projection rebuild. */
function daysOf(rows) {
  const days = new Set()
  for (const row of rows) {
    if (isDayKey(row.day)) days.add(row.day)
    const payload = parsePayload(row.payload)
    if (!payload) continue
    for (const key of ['day', 'from', 'to']) {
      const value = payload[key]
      if (isRecord(value) && isDayKey(value.day)) days.add(String(value.day))
      else if (typeof value === 'string' && isDayKey(value)) days.add(value)
    }
  }
  return [...days].sort()
}

/* ------------------------------------------------------------------ */
/* The service-shaped database                                         */
/* ------------------------------------------------------------------ */

/*
 * The domain database is driven through `service/sqljs-statements.mjs` — the
 * same statement layer the service's sql.js driver builds — handed the sql.js
 * instance the engine already loaded, which is the one whose wasm URL the
 * worker bundle resolves. Sharing it rather than keeping a private copy is what
 * keeps this file from leaking a WASM statement per `prepare()`: a page that
 * answers every request with a fresh statement never frees one, and the leak is
 * invisible until the tab has been open for a while.
 */

/**
 * The notes projection, which v1 has no rebuild for: the text is in the log.
 * v8 events (`note_written` without a note id) rebuild as note id = day, title
 * '', created_at = first write, matching the service migration. v9 events
 * carry noteId, title, createdAt and updated_at is the event's `at`; deletion
 * is a `note_deleted` event that drops the row on replay.
 */
function rebuildNotes(db) {
  db.prepare('DELETE FROM notes').run()
  const events = db
    .prepare(
      `SELECT id, at, hlc, day, type, payload
         FROM events
        WHERE type IN ('note_created', 'note_written', 'note_deleted')
        ORDER BY COALESCE(hlc, at), id`,
    )
    .all()
  const upsert = db.prepare(
    `INSERT INTO notes (id, day, title, markdown, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE
       SET day = excluded.day,
           title = excluded.title,
           markdown = excluded.markdown,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at`,
  )
  const remove = db.prepare('DELETE FROM notes WHERE id = ?')
  /** @type {Map<string, { day: string, title: string, markdown: string, createdAt: string, updatedAt: string, lastEventId: string, knownVersions: Set<string> }>} */
  const state = new Map()
  for (const event of events) {
    const payload = parsePayload(event.payload)
    if (!payload) continue
    if (event.type === 'note_deleted') {
      const noteId =
        typeof payload.noteId === 'string'
          ? payload.noteId
          : typeof payload.id === 'string'
            ? payload.id
            : String(event.day)
      remove.run(noteId)
      state.delete(noteId)
      continue
    }
    if (typeof payload.markdown !== 'string') continue
    const day = typeof payload.day === 'string' ? payload.day : String(event.day)
    if (!isDayKey(day)) continue
    const noteId =
      typeof payload.noteId === 'string' && payload.noteId.length > 0
        ? payload.noteId
        : typeof payload.id === 'string' && payload.id.length > 0
          ? payload.id
          : day
    const title = typeof payload.title === 'string' ? payload.title : ''
    const existing = state.get(noteId)
    const createdAt =
      typeof payload.createdAt === 'string'
        ? payload.createdAt
        : existing
          ? existing.createdAt
          : String(event.at)
    const updatedAt = String(event.at)
    const baseUpdatedAt =
      typeof payload.baseUpdatedAt === 'string' ? payload.baseUpdatedAt : null

    // Concurrent offline edits diverging from the same base version: keep the
    // winning version (later in COALESCE(hlc, at), id order) on the original
    // note and materialize the losing text as a Sync conflict copy (ADR 0010).
    if (
      event.type === 'note_written' &&
      existing &&
      baseUpdatedAt !== null &&
      baseUpdatedAt !== existing.updatedAt &&
      existing.knownVersions.has(baseUpdatedAt) &&
      (payload.markdown !== existing.markdown || title !== existing.title)
    ) {
      const conflictId = `conflict:${existing.lastEventId}`
      const conflictTitle =
        existing.title.trim().length > 0
          ? `${existing.title} (sync conflict)`
          : 'Note (sync conflict)'
      upsert.run(
        conflictId,
        existing.day,
        conflictTitle,
        existing.markdown,
        existing.updatedAt,
        existing.updatedAt,
      )
    }

    upsert.run(noteId, day, title, payload.markdown, createdAt, updatedAt)
    const knownVersions = existing ? existing.knownVersions : new Set()
    knownVersions.add(updatedAt)
    state.set(noteId, {
      day,
      title,
      markdown: payload.markdown,
      createdAt,
      updatedAt,
      lastEventId: String(event.id),
      knownVersions,
    })
  }
  // Checks are not events and cannot be rebuilt; a note deleted on another
  // tab leaves no orphan tick rows behind after the mirror catches up.
  db.prepare('DELETE FROM note_checks WHERE note_id NOT IN (SELECT id FROM notes)').run()
}

/** One write transaction for a rebuild run: all of it, or none. */
function rebuildAll(db, days) {
  for (const day of days) {
    if (isDayKey(day)) rebuildDay(db, day)
  }
  rebuildBacklog(db)
  rebuildIdeas(db)
  rebuildHabits(db)
  rebuildSessions(db)
  rebuildUrgentQueue(db)
  rebuildNotes(db)
}

/* ------------------------------------------------------------------ */
/* Failure answers, matching service/server.mjs                        */
/* ------------------------------------------------------------------ */

function answer(status, body) {
  return { status, body }
}

/**
 * A success answer whose body is a read of the mirror, plus the way to read it
 * again. `handle` uses `render` only when `settle()` had to rebuild the mirror:
 * a payload computed before that rebuild can only describe the history this tab
 * had replayed, which is not the record any more.
 */
function projected(status, body, render) {
  return { status, body, render }
}

function failure(result) {
  return answer(typeof result.status === 'number' ? result.status : 400, {
    error: result.error,
    detail: result.detail,
  })
}

function notFound(detail) {
  return answer(404, { error: 'not_found', detail })
}

function methodNotAllowed() {
  return answer(405, { error: 'method_not_allowed' })
}

function decode(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ */
/* The router                                                          */
/* ------------------------------------------------------------------ */

/**
 * Run `work` after every earlier piece of work, one at a time.
 *
 * A command appends its rows to the shared mirror with `seq = NULL` and then
 * suspends on `settle()` while the journal commits. A second request that
 * entered `route()` in that window would read a row the record has not agreed
 * to yet, and `settle()` in the second request would find the first request's
 * still-unsettled rows and commit a second copy of them. Serialising the
 * requests is what makes "one request at a time" true of the mirror as well as
 * of the call.
 *
 * A failed request does not break the queue: the next one still runs, and still
 * sees whatever state the failure left behind.
 */
export function serialQueue() {
  /** @type {Promise<unknown>} */
  let tail = Promise.resolve()
  return /** @type {<T>(work: () => Promise<T>) => Promise<T>} */ (
    (work) => {
      // `then(work, work)` so a rejected predecessor does not skip this one.
      const run = tail.then(work, work)
      tail = run.then(
        () => undefined,
        () => undefined,
      )
      return run
    }
  )
}

/**
 * @param {{
 *   engine: import('./engine').Engine,
 *   now?: () => Date,
 * }} options
 */
export async function createRouter(options) {
  const engine = options.engine
  const clock = typeof options.now === 'function' ? options.now : () => new Date()
  const SQL = await loadSqlJs()

  /** @type {{ db: any, seq: number, generation: number } | null} */
  let state = null
  /** @type {{ day: string, seq: number } | null} */
  let lastSwept = null

  /**
   * The log generation this mirror was built from. The engine bumps it
   * whenever its view is rebuilt from seq 0 or swapped wholesale, so a
   * cross-tab wipe-plus-write or import — even one landing on the same seq, or
   * a higher one — reads here as a different history instead of passing a
   * seq comparison and being spliced onto this mirror's prefix. `undefined`
   * only for an engine-like double that predates the counter; then the seq
   * comparison is all there is.
   */
  function engineGeneration() {
    return typeof engine.logGeneration === 'number' ? engine.logGeneration : undefined
  }

  function db() {
    if (!state) throw new Error('the router is not open')
    return state.db
  }

  async function openDomain() {
    if (state) {
      try {
        // Through the handle, so the cached statements are freed before the
        // database behind them goes away.
        state.db.close()
      } catch {
        // A database that cannot close is gone anyway.
      }
    }
    const handle = new SqlJsStatements(new SQL.Database())
    handle.exec('PRAGMA foreign_keys = ON;')
    handle.exec(DOMAIN_SCHEMA_SQL)
    state = { db: handle, seq: 0, generation: engineGeneration() }
    lastSwept = null
    return state
  }

  /**
   * Put every view event this database has not seen into its log.
   *
   * A log whose generation differs from this mirror's was wiped or replaced:
   * replaying nothing (or only the tail) would leave the mirror serving a
   * history that no longer exists, or splicing a new tail onto a deleted
   * prefix. `ensureOpen` is what rebuilds in that case, and it runs before
   * every request and across every `settle()`, so this functions as a
   * backstop: if a generation does slip past, replaying into such a mirror
   * would invent facts, so it refuses rather than splices.
   */
  function replayView() {
    const last = engine.lastSeq
    if (!state || last <= state.seq) return
    if (
      state.generation !== undefined &&
      engineGeneration() !== undefined &&
      state.generation !== engineGeneration()
    ) {
      throw new Error('the log was replaced under this mirror; refusing to splice it')
    }

    const missing = engine.viewEvents(state.seq)
    if (missing.length === 0) {
      state.seq = last
      return
    }

    const insert = state.db.prepare(
      `INSERT OR IGNORE INTO events (seq, id, at, hlc, day, type, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    const rows = []
    for (const event of missing) {
      const row = toServiceRow(event)
      insert.run(row.seq, row.id, row.at, row.hlc, row.day, row.type, row.payload)
      rows.push(row)
    }
    state.seq = missing[missing.length - 1].seq
    rebuildAll(state.db, daysOf(rows))
  }

  /**
   * Throw the service database away and replay the whole log into a new one.
   * Used when the log was replaced under this tab (an import, or another tab's
   * interleaved write), where splicing two histories would invent projections.
   * The note checks are the one v1 fact the log cannot rebuild, so they are
   * carried over.
   */
  async function resetDomain({ keepChecks = true } = {}) {
    const checks = keepChecks && state
      ? db().prepare('SELECT note_id, check_key, checked FROM note_checks').all()
      : []
    await openDomain()
    for (const check of checks) {
      db()
        .prepare(
          'INSERT OR REPLACE INTO note_checks (note_id, check_key, checked) VALUES (?, ?, ?)',
        )
        .run(check.note_id, check.check_key, check.checked)
    }
    replayView()
  }

  /** The Event id this tab's service-shaped mirror holds at one seq. */
  function domainIdAt(seq) {
    const row = db().prepare('SELECT id FROM events WHERE seq = ?').get(seq)
    return row ? String(row.id) : null
  }

  async function ensureOpen() {
    if (!state) {
      await openDomain()
    } else if (
      engine.lastSeq < state.seq ||
      (state.generation !== undefined &&
        engineGeneration() !== undefined &&
        state.generation !== engineGeneration()) ||
      // A view without a generation counter still has identities: if the
      // Event at this mirror's last seq is no longer the one this tab holds,
      // the log was replaced under it and splicing would invent projections.
      (state.seq > 0 &&
        typeof engine.idAt === 'function' &&
        engine.idAt(state.seq) !== domainIdAt(state.seq))
    ) {
      // The record was wiped (here or in another tab), replaced by a shorter
      // one, or replaced by one of the same or greater length under a new
      // generation or with a different Event at the same seq. This mirror is a
      // projection of a history that no longer exists — or only of its prefix —
      // so serving it would answer with facts the record has thrown away or
      // never held. The note checks go with the log they were ticked against.
      await resetDomain({ keepChecks: false })
    }
    replayView()
    recordInstallDay(db(), clock())
  }

  /**
   * Write the rows a command appended to the journal, before the answer is
   * sent. The seqs the engine assigns are stamped back onto the rows, so the
   * next replay knows what it has already seen.
   *
   * Returns true when the mirror had to be rebuilt from the whole log because
   * another tab committed between this tab's replay and this commit. The answer
   * computed before that rebuild describes a history that is no longer the
   * whole one, so `handle` reads its body again.
   *
   * `commit` is the engine's commit for the critical section this request is
   * in: under the lock for a command running in `Engine.transact`, the plain
   * append for a request that replaces the record (which owns the lock
   * itself). A caller outside a section gets the plain append by default.
   */
  async function settle(commit = (inputs) => engine.appendMany(inputs)) {
    if (!state) return false
    const pending = db()
      .prepare(
        `SELECT rowid AS rid, id, at, day, type, payload
           FROM events
          WHERE seq IS NULL
          ORDER BY rowid`,
      )
      .all()
    if (pending.length === 0) return false

    const inputs = pending.map((row) => toEngineInput(row))
    const generationBefore = engineGeneration()
    let result
    try {
      result = await commit(inputs)
    } catch (error) {
      // Nothing was persisted, so nothing may stay projected: the in-memory
      // database is thrown away and rebuilt from the journal.
      await resetDomain()
      throw error
    }

    if (
      result.lastSeq !== state.seq + inputs.length ||
      (generationBefore !== undefined &&
        engineGeneration() !== undefined &&
        generationBefore !== engineGeneration())
    ) {
      // Another tab wrote between this tab's replay and its commit — possibly
      // wiping or replacing the whole log and landing back on the very seq
      // this commit would have produced, or writing outside this section. The
      // log now holds interleaved or spliced histories; rebuild rather than
      // stamp this seq onto a mirror of a different generation.
      await resetDomain()
      return true
    }

    const update = db().prepare('UPDATE events SET seq = ? WHERE rowid = ?')
    for (let index = 0; index < pending.length; index += 1) {
      update.run(result.seqs[index], pending[index].rid)
    }
    state.seq = result.lastSeq
    rebuildAll(db(), daysOf(pending))
    return false
  }

  /**
   * Whether the mirror holds rows no commit has claimed yet. `route()` writes
   * new rows with `seq = NULL` and `settle()` stamps them; a row still NULL
   * after `route()` returns is one whose command failed before its commit.
   */
  function hasPendingRows() {
    if (!state) return false
    const row = db()
      .prepare('SELECT 1 AS one FROM events WHERE seq IS NULL LIMIT 1')
      .get()
    return row !== null && row !== undefined
  }

  /**
   * The service seals on every request, before it reads the body: a page that
   * opens at 00:01 seals the day that ended while the browser was shut. The
   * sealing events are Events like any other, so they are committed here.
   */
  async function sweep(now, commit) {
    const currentDay = dayOf(now)
    if (
      state &&
      lastSwept !== null &&
      lastSwept.day === currentDay &&
      lastSwept.seq === state.seq &&
      !hasPendingRows()
    ) {
      return
    }
    recordInstallDay(db(), now)
    sealDueDays(db(), now)
    await settle(commit)
    replayView()
    if (state) {
      lastSwept = { day: currentDay, seq: state.seq }
    }
  }

  /* ------------------------------ reads ------------------------------ */

  function dayPayload(dayKey, now) {
    const { start, end } = dayBounds(dayKey)
    const { blocks, plannedMinutes, workedMinutes } = readDayProjection(db(), dayKey, now)
    const { sessions, openSession } = readDaySessions(db(), dayKey)
    const queued = openSession ? readQueuedUrgent(db(), openSession.id) : null

    return {
      date: dayKey,
      dayStart: start.toISOString(),
      dayEnd: end.toISOString(),
      blocks,
      sessions,
      openSession,
      queuedUrgent: queued
        ? {
            queueId: queued.id,
            sessionId: queued.sessionId,
            blockId: queued.blockId,
            day: queued.day,
            title: queued.title,
          }
        : null,
      sealed: isDaySealed(db(), dayKey),
      markedOff: isDayMarkedOff(db(), dayKey),
      stats: { plannedMinutes, workedMinutes },
      generatedAt: now.toISOString(),
    }
  }

  function sendDay(dayKey, now) {
    if (!isDayKey(dayKey)) {
      return answer(400, {
        error: 'invalid_date',
        message: 'Expected a YYYY-MM-DD date.',
      })
    }
    return answer(200, dayPayload(dayKey, now))
  }

  function sendWeek(dayKey, now) {
    const week = readWeekProjection(db(), dayKey, now)
    if (!week.ok) {
      return answer(week.status ?? 400, { error: week.error, detail: week.detail })
    }
    return answer(200, week.value)
  }

  function sendMonth(requested, now) {
    const month = monthKeyFrom(requested)
    if (month === null) {
      return answer(400, {
        error: 'invalid_month',
        detail: 'month must be a month key such as 2026-12.',
      })
    }
    const projection = readMonthProjection(db(), month, now)
    if (!projection.ok) {
      return answer(projection.status ?? 400, {
        error: projection.error,
        detail: projection.detail,
      })
    }
    return answer(200, projection.value)
  }

  function sendDayLog(dayKey, now) {
    if (!isDayKey(dayKey)) {
      return answer(400, {
        error: 'invalid_date',
        message: 'Expected a YYYY-MM-DD date.',
      })
    }
    return answer(200, readDayLog(db(), dayKey, now))
  }

  function sendNotes(requestedDay = null) {
    if (requestedDay !== null && !isDayKey(requestedDay)) {
      return answer(400, {
        error: 'invalid_date',
        message: 'Expected a YYYY-MM-DD date.',
      })
    }
    return answer(
      200,
      { notes: requestedDay === null ? listNotes(db()) : listNotes(db(), { day: requestedDay }) },
    )
  }

  function sendNote(dayKey) {
    if (!isDayKey(dayKey)) {
      return answer(400, {
        error: 'invalid_date',
        message: 'Expected a YYYY-MM-DD date.',
      })
    }
    return answer(200, readNote(db(), dayKey))
  }

  function sendNoteById(id) {
    const note = readNoteById(db(), id)
    if (!note) return notFound('No note with that id.')
    return answer(200, note)
  }

  function sendIdeas(requested) {
    let status = null
    if (requested !== null && requested !== 'all') {
      if (!IDEA_STATUSES.includes(requested)) {
        return answer(400, {
          error: 'invalid_status',
          detail: 'status must be open, done, dropped or all.',
        })
      }
      status = requested
    }
    return answer(200, {
      ideas: readIdeas(db(), { status }),
      generatedAt: clock().toISOString(),
    })
  }

  function sendBacklog(now) {
    return answer(200, readBacklogPayload(db(), now))
  }

  function sendHabits(requested, now) {
    const today = requested ?? dayOf(now)
    if (!isDayKey(today)) {
      return answer(400, {
        error: 'invalid_date',
        message: 'Expected a YYYY-MM-DD date.',
      })
    }
    return answer(200, readHabitsSurface(db(), today, now))
  }

  /* ---------------------------- commands ----------------------------- */

  function handleCreateBlock(body, now) {
    const created = createBlock(db(), body, now)
    if (!created.ok) return failure(created)
    const day = created.block.day
    const id = created.block.id
    const written = readDayBlock(db(), day, id, now)
    if (!written) return answer(500, { error: 'internal_error' })
    return projected(201, written, () => readDayBlock(db(), day, id, now) ?? written)
  }

  function handleUpdateBlock(id, body, now) {
    if (!findBlock(db(), id)) return notFound('No block with that id.')
    const updated = updateBlock(db(), id, body, now)
    if (updated === null) return notFound('No block with that id.')
    if (!updated.ok) return failure(updated)
    const day = updated.block.day
    const blockId = updated.block.id
    const written = readDayBlock(db(), day, blockId, now)
    if (!written) return answer(500, { error: 'internal_error' })
    return projected(200, written, () => readDayBlock(db(), day, blockId, now) ?? written)
  }

  function handleRemoveBlock(id, now) {
    const removed = removeBlock(db(), id, now)
    if (removed === null) return notFound('No block with that id.')
    if (!removed.ok) return failure(removed)
    const snapshot = removed.block
    return projected(200, snapshot, () => snapshot)
  }

  function handleRestoreBlock(id, now) {
    const restored = restoreBlock(db(), id, now)
    if (restored === null) return notFound('No block with that id.')
    if (!restored.ok) return failure(restored)
    const day = restored.block.day
    const blockId = restored.block.id
    const written = readDayBlock(db(), day, blockId, now)
    if (!written) return answer(500, { error: 'internal_error' })
    return projected(200, written, () => readDayBlock(db(), day, blockId, now) ?? written)
  }

  function handleDuplicateBlock(id, now) {
    const duplicated = duplicateBlock(db(), id, now)
    if (duplicated === null) return notFound('No block with that id.')
    if (!duplicated.ok) return failure(duplicated)
    const day = duplicated.block.day
    const blockId = duplicated.block.id
    const written = readDayBlock(db(), day, blockId, now)
    if (!written) return answer(500, { error: 'internal_error' })
    return projected(201, written, () => readDayBlock(db(), day, blockId, now) ?? written)
  }

  function handleMoveBlock(id, body, now) {
    const moved = moveBlockToDay(db(), id, body, now)
    if (moved === null) return notFound('No block with that id.')
    if (!moved.ok) return failure(moved)
    const day = moved.block.day
    const blockId = moved.block.id
    const written = readDayBlock(db(), day, blockId, now)
    if (!written) return answer(500, { error: 'internal_error' })
    return projected(200, written, () => readDayBlock(db(), day, blockId, now) ?? written)
  }

  function handleSessionWrite(id, action, now) {
    const result =
      action === 'start' ? startSession(db(), id, now) : stopSession(db(), id, now)
    if (result === null) return notFound('No block with that id.')
    if (!result.ok) {
      const refusals = ['session_running', 'not_running', 'day_sealed']
      return answer(refusals.includes(result.error) ? 409 : 400, {
        error: result.error,
        detail: result.detail,
      })
    }

    const queued = result.queuedStart
      ? {
          queueId: result.queuedStart.queueId,
          blockId: result.queuedStart.blockId,
          title: result.queuedStart.title,
          started: result.queuedStart.started,
          reason: result.queuedStart.reason,
        }
      : null
    const render = () => {
      const fresh = dayPayload(result.day, now)
      return queued ? { ...fresh, queuedStart: queued } : fresh
    }
    return projected(200, render(), render)
  }

  function handleUrgent(body, now) {
    const result = startUrgent(db(), body, now)
    if (!result.ok) {
      if (result.error === 'interruption_required' && result.prompt) {
        return answer(409, {
          error: result.error,
          detail: result.detail,
          prompt: result.prompt,
        })
      }
      return failure(result)
    }
    const interruption = {
      resolution: result.resolution,
      repeated: result.repeated,
      backlogItem: result.item ?? null,
      queued: result.queued ?? null,
    }
    return projected(result.repeated ? 200 : 201, { day: dayPayload(result.day, now), interruption }, () => ({
      day: dayPayload(result.day, now),
      interruption,
    }))
  }

  function handleCopyDay(fromDay, body, now) {
    if (!isDayKey(fromDay)) {
      return answer(400, {
        error: 'invalid_day',
        detail: 'day must be a day key such as 2026-12-04.',
      })
    }
    if (!isRecord(body)) {
      return answer(400, { error: 'invalid_body', detail: 'Expected a JSON object.' })
    }
    const result = copyDayPlan(db(), fromDay, body.to, now)
    if (!result.ok) return failure(result)
    const ids = result.blocks.map((block) => block.id)
    const render = () => {
      const blocks = ids
        .map((id) => readDayBlock(db(), result.day, id, now))
        .filter((block) => block !== null)
      return { from: result.from, day: result.day, blocks, copied: blocks.length }
    }
    return projected(201, render(), render)
  }

  function handleAnnotateEvent(id, body, now) {
    const written = annotateEvent(db(), id, body, now)
    if (written === null) return notFound('No event with that id.')
    if (!written.ok) return failure(written)
    const day = written.day
    const readBack = () => readDayLog(db(), day, now)

    // The row is projected in the in-memory database immediately, but it is not
    // in the journal until `settle()` commits it. `projected` re-reads the log
    // after the commit whenever settle had to rebuild the mirror from the
    // journal (another tab wrote in between), so the answer is not missing that
    // tab's events. A repeated annotationId is the row already written: 200.
    return projected(written.repeated === true ? 200 : 201, readBack(), readBack)
  }

  function handleWriteNote(dayKey, body, now) {
    if (!isDayKey(dayKey)) {
      return answer(400, {
        error: 'invalid_date',
        message: 'Expected a YYYY-MM-DD date.',
      })
    }
    const written = writeNote(db(), dayKey, body, now)
    if (!written.ok) return failure(written)
    return projected(200, written.note, () => readNote(db(), dayKey))
  }

  function handleCreateNote(body, now) {
    const day = isRecord(body) ? body.day : undefined
    if (typeof day !== 'string' || !isDayKey(day)) {
      return answer(400, {
        error: 'invalid_date',
        message: 'Expected a YYYY-MM-DD date.',
      })
    }
    const created = createNote(db(), day, body, now)
    if (!created.ok) return failure(created)
    const id = created.note.id
    const note = created.note
    return projected(201, { note }, () => ({ note: readNoteById(db(), id) ?? note }))
  }

  function handleUpdateNote(id, body, now) {
    const updated = updateNote(db(), id, body, now)
    if (updated === null) return notFound('No note with that id.')
    if (!updated.ok) return failure(updated)
    const note = updated.note
    return projected(200, note, () => readNoteById(db(), id) ?? note)
  }

  function handleDeleteNote(id, now) {
    const deleted = deleteNote(db(), id, now)
    if (deleted === null) return notFound('No note with that id.')
    if (!deleted.ok) return failure(deleted)
    const payload = { deleted: true, id }
    return projected(200, payload, () => payload)
  }

  function handleWriteNoteCheck(id, body, now) {
    const written = writeCheckById(db(), id, body, now)
    if (!written.ok) {
      if (written.error === 'not_found') return notFound(written.detail)
      return failure(written)
    }
    const note = written.note
    return projected(200, note, () => readNoteById(db(), id) ?? note)
  }

  function handleWriteCheck(dayKey, body, now) {
    if (!isDayKey(dayKey)) {
      return answer(400, {
        error: 'invalid_date',
        message: 'Expected a YYYY-MM-DD date.',
      })
    }
    const written = writeCheck(db(), dayKey, body, now)
    if (!written.ok) {
      if (written.error === 'not_found') return notFound(written.detail)
      return failure(written)
    }
    return projected(200, written.note, () => readNote(db(), dayKey))
  }

  function handleRebuildDay(dayKey) {
    if (!isDayKey(dayKey)) {
      return answer(400, {
        error: 'invalid_day',
        detail: 'day must be a day key such as 2026-12-04.',
      })
    }
    const rebuilt = rebuildDay(db(), dayKey)
    if (!rebuilt.ok) return failure(rebuilt)
    return answer(200, { rebuilt: rebuilt.value })
  }

  function handleSealDay(dayKey, now) {
    const result = sealDay(db(), dayKey, now)
    if (!result.ok) {
      return answer(result.status ?? 400, {
        error: result.error,
        detail: result.detail,
      })
    }
    return answer(200, { day: result.day, sealed: true, alreadySealed: result.alreadySealed })
  }

  function handleDayOff(dayKey, body, now) {
    if (!isDayKey(dayKey)) {
      return answer(400, {
        error: 'invalid_day',
        detail: 'day must be a day key such as 2026-12-04.',
      })
    }
    if (!isRecord(body)) {
      return answer(400, { error: 'invalid_body', detail: 'Expected a JSON object.' })
    }
    if (typeof body.off !== 'boolean') {
      return answer(400, { error: 'invalid_off', detail: 'off must be true or false.' })
    }
    if (body.movePlannedToBacklog !== undefined && typeof body.movePlannedToBacklog !== 'boolean') {
      return answer(400, {
        error: 'invalid_body',
        detail: 'movePlannedToBacklog must be true or false.',
      })
    }

    const result = body.off
      ? markDayOff(
          db(),
          dayKey,
          { movePlannedToBacklog: body.movePlannedToBacklog === true },
          now,
        )
      : unmarkDayOff(db(), dayKey, now)

    if (!result.ok) {
      return answer(typeof result.status === 'number' ? result.status : 400, {
        error: result.error,
        detail: result.detail,
        ...('blockCount' in result && typeof result.blockCount === 'number'
          ? { blockCount: result.blockCount }
          : {}),
      })
    }

    const render = () => ({
      ...dayPayload(dayKey, now),
      day: dayKey,
      markedOff: result.markedOff,
      movedToBacklog: result.movedToBacklog ?? 0,
    })
    return projected(200, render(), render)
  }

  function handleCreateIdea(body, now) {
    const created = createIdea(db(), body, now)
    if (!created.ok) return failure(created)
    const id = created.idea.id
    return projected(201, created.idea, () => findIdea(db(), id) ?? created.idea)
  }

  function handleUpdateIdea(id, body, now) {
    if (!findIdea(db(), id)) return notFound('No idea with that id.')
    const updated = updateIdea(db(), id, body, now)
    if (updated === null) return notFound('No idea with that id.')
    if (!updated.ok) return failure(updated)
    return projected(200, updated.idea, () => findIdea(db(), id) ?? updated.idea)
  }

  function handlePickIdea(id, body, now) {
    if (!findIdea(db(), id)) return notFound('No idea with that id.')
    const picked = pickIdea(db(), id, body, now)
    if (picked === null) return notFound('No idea with that id.')
    if (!picked.ok) return failure(picked)
    const day = picked.block.day
    const blockId = picked.block.id
    const block = readDayBlock(db(), day, blockId, now)
    if (!block) return answer(500, { error: 'internal_error' })
    return projected(201, { idea: picked.idea, block }, () => ({
      idea: findIdea(db(), id) ?? picked.idea,
      block: readDayBlock(db(), day, blockId, now) ?? block,
    }))
  }

  function handleReorderIdeas(body, now) {
    const reordered = reorderIdeas(db(), body, now)
    if (!reordered.ok) return failure(reordered)
    return projected(
      200,
      { ideas: reordered.ideas, generatedAt: clock().toISOString() },
      () => ({ ideas: readIdeas(db()), generatedAt: clock().toISOString() }),
    )
  }

  function handleBacklogSweep(dayKey, now) {
    if (!isDayKey(dayKey)) {
      return answer(400, {
        error: 'invalid_date',
        detail: 'Expected a YYYY-MM-DD date.',
      })
    }
    const swept = sweepMissedBacklog(db(), dayKey, now)
    if (!swept.ok) return failure(swept)
    const summary = { day: dayKey, entered: swept.entered, existing: swept.existing }
    const render = () => ({ ...readBacklogPayload(db(), now), swept: summary })
    return projected(200, render(), render)
  }

  function handleBacklogNote(id, body, now) {
    if (!findBacklogItem(db(), id)) return notFound('No backlog item with that id.')
    const written = writeBacklogNote(db(), id, body, now)
    if (written === null) return notFound('No backlog item with that id.')
    if (!written.ok) return failure(written)
    return projected(200, written.item, () => findBacklogItem(db(), id) ?? written.item)
  }

  function handleBacklogReschedule(id, body, now) {
    if (!findBacklogItem(db(), id)) return notFound('No backlog item with that id.')
    const result = rescheduleBacklogItem(db(), id, body, now)
    if (result === null) return notFound('No backlog item with that id.')
    if (!result.ok) return failure(result)
    const day = result.block.day
    const blockId = result.block.id
    const block = readDayBlock(db(), day, blockId, now)
    if (!block) return answer(500, { error: 'internal_error' })
    return projected(200, { item: result.item, block }, () => ({
      item: findBacklogItem(db(), id) ?? result.item,
      block: readDayBlock(db(), day, blockId, now) ?? block,
    }))
  }

  function handleBacklogDone(id, now) {
    const result = completeBacklogItemLate(db(), id, now)
    if (result === null) return notFound('No backlog item with that id.')
    if (!result.ok) return failure(result)
    return projected(200, result.item, () => findBacklogItem(db(), id) ?? result.item)
  }

  function handleBacklogDrop(id, body, now) {
    if (!findBacklogItem(db(), id)) return notFound('No backlog item with that id.')
    const result = dropBacklogItem(db(), id, body, now)
    if (result === null) return notFound('No backlog item with that id.')
    if (!result.ok) return failure(result)
    return projected(200, result.item, () => findBacklogItem(db(), id) ?? result.item)
  }

  function handleBlockInterrupt(id, now) {
    const result = enterInterruptedBlock(db(), id, now)
    if (!result.ok) return failure(result)
    const itemId = result.item?.id
    return projected(201, { item: result.item }, () =>
      typeof itemId === 'string'
        ? { item: findBacklogItem(db(), itemId) ?? result.item }
        : { item: result.item },
    )
  }

  function handleCreateHabit(body, now) {
    const created = createHabit(db(), body, now)
    if (!created.ok) return failure(created)
    const id = created.habit.id
    return projected(201, created.habit, () => findHabit(db(), id) ?? created.habit)
  }

  function handleUpdateHabit(id, body, now) {
    const updated = updateHabit(db(), id, body, now)
    if (updated === null) return notFound('No habit with that id.')
    if (!updated.ok) return failure(updated)
    return projected(200, updated.habit, () => findHabit(db(), id) ?? updated.habit)
  }

  function handleHabitTick(body, now) {
    const written = writeHabitTick(db(), body, now)
    if (!written.ok) return failure(written)
    const day = isDayKey(body?.day) ? body.day : dayOf(now)
    return projected(200, written.surface, () => readHabitsSurface(db(), day, now))
  }

  /* ------------------------ the wire format -------------------------- */

  /**
   * The log itself: every Event, in seq order, as the exact JSON text the
   * journal holds. The archive's `events.jsonl` is these rows, and a page that
   * only has the checkpoint bytes cannot write one. The rows come from the
   * engine's view, not from the service-shaped mirror: the mirror is v1's
   * `at`/`type` shape and has no `schema`, so reading it would lose a fact.
   */
  function handleReadEvents() {
    const events = engine.viewEvents(0)
    return answer(200, {
      events,
      count: events.length,
      lastSeq: events.length === 0 ? 0 : events[events.length - 1].seq,
    })
  }

  /**
   * One generation of the record: the log's rows and the checkpoint bytes,
   * taken under the engine's write lock. Exporting from two separate requests
   * could splice one moment's `events.jsonl` onto another moment's
   * `state.sqlite`, and could miss a row another tab had just committed.
   */
  async function handleSnapshot() {
    const shot = await engine.snapshot()
    return answer(200, {
      events: shot.events,
      count: shot.events.length,
      lastSeq: shot.lastSeq,
      bytes: shot.bytes,
    })
  }

  /**
   * Wipe all local data: the journal, the checkpoint and the rebuilt view.
   * The engine owns the journal half (`wipe`), this file owns the view half
   * (`resetDomain`), and both happen before the answer, so a page that reloads
   * on this answer cannot see the record it just deleted.
   */
  async function handleWipe() {
    await engine.wipe()
    await resetDomain({ keepChecks: false })
    // The wipe has committed; a checkpoint that fails now must not turn an
    // emptied record into a reported failure (the import case, same rule).
    try {
      await engine.checkpoint()
    } catch {
      // Committed is committed: the mirror above already describes it.
    }
    return answer(200, { wiped: true, lastSeq: engine.lastSeq })
  }

  /**
   * The events and the projects that hold them. Bytes are the view's own
   * SQLite file: every Event and every projection it replayed.
   */
  function handleExport() {
    const bytes = engine.exportBytes()
    return answer(200, bytes)
  }

  // `events.jsonl` is read through the one parser `core/events` owns: the
  // archive reader and this router must not disagree about which rows a log
  // holds, or an import could be refused here after being confirmed there
  // (or the reverse).

  /**
   * Replay the archive's own log into a scratch view and compare it with the
   * `state.sqlite` the archive ships. A checkpoint is an optimisation and could
   * describe a different instant; importing one that disagrees with the log
   * would replace the record with a projection of nothing.
   */
  async function proveParity(stateBytes, rows) {
    let scratch
    try {
      scratch = await View.open(stateBytes)
    } catch (error) {
      throw new Error(
        `state.sqlite is not a checkpoint this build can open: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    try {
      const shape = scratch.shapeProblems()
      if (shape.length > 0) {
        throw new Error(`state.sqlite is not the view this build serves: ${shape.join(', ')}.`)
      }
      if (scratch.viewSchema() !== VIEW_SCHEMA_VERSION) {
        throw new Error(
          `state.sqlite was written for view schema ${String(scratch.viewSchema())}; this build serves ${VIEW_SCHEMA_VERSION}.`,
        )
      }
      const integrity = scratch.integrityCheck()
      if (!integrity.ok) {
        throw new Error(`state.sqlite fails its integrity check: ${integrity.detail}`)
      }
      const lastSeq = rows.length === 0 ? 0 : rows[rows.length - 1].seq
      if (scratch.count() !== rows.length || scratch.maxSeq() !== lastSeq) {
        throw new Error(
          `state.sqlite holds ${scratch.count()} events to seq ${scratch.maxSeq()}, but events.jsonl holds ${rows.length} to seq ${lastSeq}.`,
        )
      }

      const replayed = await View.open()
      try {
        for (const row of rows) {
          replayed.validate(row)
          replayed.applyMany([row])
        }
        if (replayed.snapshot() !== scratch.snapshot()) {
          throw new Error(
            'state.sqlite does not match the events.jsonl beside it; the two files were not written together.',
          )
        }
      } finally {
        replayed.close()
      }
    } finally {
      scratch.close()
    }
  }

  /**
   * Replace the record with one committed generation. Two bodies are accepted:
   * an archive's two halves (`events.jsonl` + `state.sqlite`, proved against
   * each other), and the single SQLite file `GET /api/export` still serves the
   * HTTP fallback. Both reduce to the same proved rows before anything is
   * touched; a failure at any step leaves the previous record exactly as it
   * was.
   */
  async function handleImport(body) {
    let rows
    let failure = null

    if (isRecord(body) && body.events instanceof Uint8Array) {
      // The archive the worker builds: two halves from one snapshot, so the
      // log can be proved against the view that was written beside it.
      const stateBytes = body.state instanceof Uint8Array ? body.state : null
      if (!stateBytes) {
        return answer(400, {
          error: 'invalid_body',
          detail: 'Expected the archive\u2019s events.jsonl and state.sqlite bytes.',
        })
      }
      try {
        rows = parseEventsJsonl(body.events)
        if (rows.length === 0) throw new Error('The file holds no events.')
        await proveParity(stateBytes, rows)
      } catch (error) {
        failure = error
      }
    } else {
      // `GET /api/export` answers the view's SQLite bytes alone. The log and
      // its projections are in that one file, so read its events directly and
      // prove every row; there is no second half to compare against.
      const bytes =
        body instanceof Uint8Array
          ? body
          : body instanceof ArrayBuffer
            ? new Uint8Array(body)
            : isRecord(body) && body.bytes instanceof Uint8Array
              ? body.bytes
              : null
      if (!bytes) {
        return answer(400, {
          error: 'invalid_body',
          detail:
            'Expected the archive\u2019s events.jsonl and state.sqlite bytes, or exported SQLite bytes.',
        })
      }
      try {
        const exported = new SQL.Database(bytes)
        try {
          const result = exported.exec(
            'SELECT seq, id, ts, kind, payload, schema FROM events ORDER BY seq',
          )
          rows = (result[0]?.values ?? []).map((row) => ({
            seq: Number(row[0]),
            id: String(row[1]),
            ts: String(row[2]),
            kind: String(row[3]),
            payload: String(row[4]),
            schema: Number(row[5]),
          }))
        } finally {
          exported.close()
        }
        if (rows.length === 0) throw new Error('The file holds no events.')
        for (const row of rows) assertEventRow(row)
      } catch (error) {
        failure = error
      }
    }

    if (failure) {
      return answer(400, {
        error: 'invalid_import',
        detail: failure instanceof Error ? failure.message : String(failure),
      })
    }

    // Hand the engine row inputs; it validates the generation again against a
    // fresh view and swaps it in one committed step under the write lock.
    const inputs = []
    for (const event of rows) {
      const payload = parsePayload(event.payload)
      if (!payload) {
        return answer(400, {
          error: 'invalid_import',
          detail: `Event ${event.id} cannot be replayed by this build.`,
        })
      }
      try {
        assertEventInput({
          id: event.id,
          ts: event.ts,
          schema: event.schema,
          kind: event.kind,
          payload,
        })
      } catch (error) {
        return answer(400, {
          error: 'invalid_import',
          detail: `Event ${event.id} cannot be replayed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        })
      }
      inputs.push({
        id: event.id,
        ts: event.ts,
        schema: event.schema,
        kind: event.kind,
        payload,
      })
    }

    let written
    try {
      written = await engine.replaceAll(inputs)
    } catch (error) {
      return answer(500, {
        error: 'internal_error',
        detail: `The record was not replaced: ${
          error instanceof Error ? error.message : String(error)
        }`,
      })
    }

    // The record is committed at this point. The record is a different
    // history, not a longer one: replay it into a new mirror rather than
    // splicing. The note checks went with the old record. A failure to rebuild
    // the view is a projection problem, not a lost import: keep the success
    // answer and let the next request rebuild from the journal.
    try {
      await resetDomain({ keepChecks: false })
    } catch {
      state = null
    }
    try {
      await engine.checkpoint()
    } catch {
      // A checkpoint is an optimisation; boot replays the committed log.
    }
    return answer(200, { imported: inputs.length, lastSeq: written.lastSeq })
  }

  /* ---------------------------- dispatch ----------------------------- */

  async function route(request, now) {
    const method = String(request.method ?? 'GET').toUpperCase()
    const body = request.body
    const binaryBody = body instanceof Uint8Array || body instanceof ArrayBuffer
    const archiveBody =
      isRecord(body) &&
      (body.events instanceof Uint8Array || body.state instanceof Uint8Array)
    if (body !== undefined && !binaryBody && !archiveBody) {
      const size = JSON.stringify(body)?.length ?? 0
      if (size > MAX_BODY_BYTES) {
        return answer(413, {
          error: 'body_too_large',
          detail: 'The request body is too large.',
        })
      }
    }

    let url
    try {
      url = new URL(String(request.path ?? '/'), 'http://127.0.0.1')
    } catch {
      return notFound(null)
    }
    const pathname = url.pathname

    if (pathname === EXPORT_PATH) {
      if (method !== 'GET') return methodNotAllowed()
      return handleExport()
    }

    if (pathname === SNAPSHOT_PATH) {
      if (method !== 'GET') return methodNotAllowed()
      return handleSnapshot()
    }

    if (pathname === IMPORT_PATH) {
      if (method !== 'POST') return methodNotAllowed()
      return handleImport(body)
    }

    if (pathname === EVENTS_PATH) {
      if (method !== 'GET') return methodNotAllowed()
      return handleReadEvents()
    }

    if (pathname === WIPE_PATH) {
      if (method !== 'POST') return methodNotAllowed()
      return handleWipe()
    }

    if (pathname === '/api/health') {
      if (method !== 'GET') return methodNotAllowed()
      const row = db().prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()
      return answer(200, { ok: true, version: SERVICE_VERSION, db: Boolean(row) })
    }

    if (pathname === URGENT_PATH) {
      if (method !== 'POST') return methodNotAllowed()
      return handleUrgent(body, now)
    }

    if (pathname === URGENT_QUEUE_REBUILD_PATH) {
      if (method !== 'POST') return methodNotAllowed()
      return answer(200, { rebuilt: rebuildUrgentQueue(db()).value })
    }

    if (pathname === SESSIONS_REBUILD_PATH) {
      if (method !== 'POST') return methodNotAllowed()
      return answer(200, { rebuilt: rebuildSessions(db()).value })
    }

    let match = REBUILD_PATH.exec(pathname)
    if (match) {
      if (method !== 'POST') return methodNotAllowed()
      return handleRebuildDay(match[1])
    }

    match = SEAL_PATH.exec(pathname)
    if (match) {
      if (method !== 'POST') return methodNotAllowed()
      return handleSealDay(match[1], now)
    }

    match = DAY_OFF_PATH.exec(pathname)
    if (match) {
      if (method !== 'POST') return methodNotAllowed()
      const dayKey = decode(match[1])
      if (dayKey === null) {
        return answer(400, {
          error: 'invalid_day',
          detail: 'day must be a day key such as 2026-12-04.',
        })
      }
      return handleDayOff(dayKey, body, now)
    }

    match = BACKLOG_SWEEP_PATH.exec(pathname)
    if (match) {
      if (method !== 'POST') return methodNotAllowed()
      return handleBacklogSweep(match[1], now)
    }

    match = COPY_DAY_PATH.exec(pathname)
    if (match) {
      if (method !== 'POST') return methodNotAllowed()
      return handleCopyDay(match[1], body, now)
    }

    match = WEEK_PATH.exec(pathname)
    if (match) {
      if (method !== 'GET') return methodNotAllowed()
      return sendWeek(match[1], now)
    }

    match = MONTH_PATH.exec(pathname)
    if (match) {
      if (method !== 'GET') return methodNotAllowed()
      const requested = decode(match[1])
      if (requested === null) {
        return answer(400, {
          error: 'invalid_month',
          detail: 'month must be a month key such as 2026-12.',
        })
      }
      return sendMonth(requested, now)
    }

    match = LOG_PATH.exec(pathname)
    if (match) {
      if (method !== 'GET') return methodNotAllowed()
      return sendDayLog(match[1], now)
    }

    match = DAY_PATH.exec(pathname)
    if (match) {
      if (method !== 'GET') return methodNotAllowed()
      return sendDay(match[1], now)
    }

    match = EVENT_ANNOTATION_PATH.exec(pathname)
    if (match) {
      if (method !== 'POST') return methodNotAllowed()
      const id = decode(match[1])
      if (id === null) {
        return answer(400, {
          error: 'bad_id',
          detail: 'The event id is not valid URL encoding.',
        })
      }
      return handleAnnotateEvent(id, body, now)
    }

    // An event is immutable (ADR 0001). There is no route that updates or
    // deletes one; annotating is the only write, and it appends a new event.
    if (EVENT_PATH.test(pathname)) {
      return answer(405, {
        error: 'method_not_allowed',
        detail: 'An event is immutable. Annotate it instead of editing or removing it.',
      })
    }

    match = NOTE_ITEM_CHECKS_PATH.exec(pathname)
    if (match) {
      if (method !== 'POST') return methodNotAllowed()
      const id = decode(match[1])
      if (id === null) {
        return answer(400, {
          error: 'bad_id',
          detail: 'The note id is not valid URL encoding.',
        })
      }
      return handleWriteNoteCheck(id, body, now)
    }

    match = NOTE_ITEM_PATH.exec(pathname)
    if (match) {
      const id = decode(match[1])
      if (id === null) {
        return answer(400, {
          error: 'bad_id',
          detail: 'The note id is not valid URL encoding.',
        })
      }
      if (method === 'GET') return sendNoteById(id)
      if (method === 'PUT' || method === 'PATCH') return handleUpdateNote(id, body, now)
      if (method === 'DELETE') return handleDeleteNote(id, now)
      return methodNotAllowed()
    }

    match = NOTE_CHECKS_PATH.exec(pathname)
    if (match) {
      if (method !== 'POST') return methodNotAllowed()
      const dayKey = decode(match[1])
      if (dayKey === null) {
        return answer(400, {
          error: 'bad_id',
          detail: 'The date is not valid URL encoding.',
        })
      }
      return handleWriteCheck(dayKey, body, now)
    }

    if (pathname === '/api/notes') {
      if (method === 'GET') return sendNotes(url.searchParams.get('day'))
      if (method === 'POST') return handleCreateNote(body, now)
      return methodNotAllowed()
    }

    match = NOTE_PATH.exec(pathname)
    if (match) {
      const dayKey = decode(match[1])
      if (dayKey === null) {
        return answer(400, {
          error: 'bad_id',
          detail: 'The date is not valid URL encoding.',
        })
      }
      if (method === 'GET') return sendNote(dayKey)
      if (method !== 'PUT') return methodNotAllowed()
      return handleWriteNote(dayKey, body, now)
    }

    if (pathname === '/api/blocks') {
      if (method === 'GET') {
        const requested = url.searchParams.get('day')
        return sendDay(requested ?? dayOf(now), now)
      }
      if (method !== 'POST') return methodNotAllowed()
      return handleCreateBlock(body, now)
    }

    match = BLOCK_INTERRUPT_PATH.exec(pathname)
    if (match) {
      if (method !== 'POST') return methodNotAllowed()
      const id = decode(match[1])
      if (id === null) {
        return answer(400, {
          error: 'bad_id',
          detail: 'The block id is not valid URL encoding.',
        })
      }
      return handleBlockInterrupt(id, now)
    }

    match = SESSION_PATH.exec(pathname)
    if (match) {
      if (method !== 'POST') return methodNotAllowed()
      const id = decode(match[1])
      if (id === null) {
        return answer(400, {
          error: 'bad_id',
          detail: 'The block id is not valid URL encoding.',
        })
      }
      return handleSessionWrite(id, match[2], now)
    }

    match = BLOCK_RESTORE_PATH.exec(pathname)
    if (match) {
      if (method !== 'POST') return methodNotAllowed()
      const id = decode(match[1])
      if (id === null) {
        return answer(400, {
          error: 'bad_id',
          detail: 'The block id is not valid URL encoding.',
        })
      }
      return handleRestoreBlock(id, now)
    }

    match = BLOCK_DUPLICATE_PATH.exec(pathname)
    if (match) {
      if (method !== 'POST') return methodNotAllowed()
      const id = decode(match[1])
      if (id === null) {
        return answer(400, {
          error: 'bad_id',
          detail: 'The block id is not valid URL encoding.',
        })
      }
      return handleDuplicateBlock(id, now)
    }

    match = BLOCK_MOVE_PATH.exec(pathname)
    if (match) {
      if (method !== 'POST') return methodNotAllowed()
      const id = decode(match[1])
      if (id === null) {
        return answer(400, {
          error: 'bad_id',
          detail: 'The block id is not valid URL encoding.',
        })
      }
      return handleMoveBlock(id, body, now)
    }

    match = BLOCK_PATH.exec(pathname)
    if (match) {
      if (method !== 'DELETE' && method !== 'PATCH') return methodNotAllowed()
      const id = decode(match[1])
      if (id === null) {
        return answer(400, {
          error: 'bad_id',
          detail: 'The block id is not valid URL encoding.',
        })
      }
      if (method === 'DELETE') return handleRemoveBlock(id, now)
      return handleUpdateBlock(id, body, now)
    }

    if (pathname === HABITS_REBUILD_PATH) {
      if (method !== 'POST') return methodNotAllowed()
      return answer(200, { rebuilt: rebuildHabits(db()).value })
    }

    if (pathname === HABIT_TICKS_PATH) {
      if (method !== 'POST') return methodNotAllowed()
      return handleHabitTick(body, now)
    }

    if (pathname === HABITS_PATH) {
      if (method === 'GET') {
        return sendHabits(url.searchParams.get('day'), now)
      }
      if (method !== 'POST') return methodNotAllowed()
      return handleCreateHabit(body, now)
    }

    match = HABIT_PATH.exec(pathname)
    if (match) {
      if (method === 'DELETE') {
        return notFound('A habit is retired, never deleted.')
      }
      if (method !== 'PATCH') return methodNotAllowed()
      const id = decode(match[1])
      if (id === null) {
        return answer(400, {
          error: 'bad_id',
          detail: 'The habit id is not valid URL encoding.',
        })
      }
      return handleUpdateHabit(id, body, now)
    }

    if (pathname === BACKLOG_REBUILD_PATH) {
      if (method !== 'POST') return methodNotAllowed()
      return answer(200, { rebuilt: rebuildBacklog(db()).value })
    }

    if (pathname === BACKLOG_PATH) {
      if (method !== 'GET') return methodNotAllowed()
      return sendBacklog(now)
    }

    match = BACKLOG_VERB_PATH.exec(pathname)
    if (match) {
      if (method !== 'POST') return methodNotAllowed()
      const id = decode(match[1])
      if (id === null) {
        return answer(400, {
          error: 'bad_id',
          detail: 'The backlog id is not valid URL encoding.',
        })
      }
      if (match[2] === 'reschedule') return handleBacklogReschedule(id, body, now)
      if (match[2] === 'done') return handleBacklogDone(id, now)
      return handleBacklogDrop(id, body, now)
    }

    match = BACKLOG_ITEM_PATH.exec(pathname)
    if (match) {
      if (method === 'DELETE') {
        return notFound('A backlog item is resolved, never deleted.')
      }
      if (method !== 'PATCH') return methodNotAllowed()
      const id = decode(match[1])
      if (id === null) {
        return answer(400, {
          error: 'bad_id',
          detail: 'The backlog id is not valid URL encoding.',
        })
      }
      return handleBacklogNote(id, body, now)
    }

    if (pathname === IDEAS_REBUILD_PATH) {
      if (method !== 'POST') return methodNotAllowed()
      return answer(200, { rebuilt: rebuildIdeas(db()).value })
    }

    // The reorder path is exact too, and is checked before the :id route so it
    // is never read as an idea id.
    if (pathname === IDEAS_REORDER_PATH) {
      if (method !== 'POST') return methodNotAllowed()
      return handleReorderIdeas(body, now)
    }

    if (pathname === '/api/ideas') {
      if (method === 'GET') return sendIdeas(url.searchParams.get('status'))
      if (method !== 'POST') return methodNotAllowed()
      return handleCreateIdea(body, now)
    }

    match = IDEA_PICK_PATH.exec(pathname)
    if (match) {
      if (method !== 'POST') return methodNotAllowed()
      const id = decode(match[1])
      if (id === null) {
        return answer(400, {
          error: 'bad_id',
          detail: 'The idea id is not valid URL encoding.',
        })
      }
      return handlePickIdea(id, body, now)
    }

    match = IDEA_PATH.exec(pathname)
    if (match) {
      if (method === 'DELETE') return notFound('An idea is dropped, never deleted.')
      if (method !== 'PATCH') return methodNotAllowed()
      const id = decode(match[1])
      if (id === null) {
        return answer(400, {
          error: 'bad_id',
          detail: 'The idea id is not valid URL encoding.',
        })
      }
      return handleUpdateIdea(id, body, now)
    }

    return answer(404, { error: 'not_found' })
  }

  /**
   * One request, from the worker. Every command is committed to the journal
   * before the answer is returned; a read answers from the replayed view.
   *
   * A backlog resolution runs inside one engine critical section: the view
   * catches up, the mirror replays it, the domain rule decides and the rows are
   * committed — all under the write lock. That is what stops two tabs from both
   * seeing an open backlog item and both resolving it; a loser is refused by
   * the rule against the fresh state instead of committing a second answer.
   *
   * Every other command keeps the plain path: it catches up at the start,
   * answers from the replayed mirror and lets another tab's mid-commit write
   * be detected by `settle`, which then re-renders the answer. A request that
   * replaces the record (an import, a wipe) owns the lock itself, because the
   * engine's own `wipe`/`replaceAll` take it; it runs outside the section
   * rather than nesting a second request for the lock.
   */
  async function handleOne(request) {
    try {
      const now = clock()
      const result = await (needsCriticalSection(request)
        ? runRequest(request, now)
        : runPlainRequest(request, now))

      const transfer = result.transfer ?? undefined
      return { status: result.status, body: result.body, ...(transfer ? { transfer } : {}) }
    } catch (error) {
      // A throw after a domain write (inside route, or in a settle that threw
      // before resetting) can leave uncommitted `seq IS NULL` rows projected.
      // Discard them now — by rebuilding from committed history — so no later
      // request can commit a failed one's rows. settle()'s own failure path
      // already reset once; resetting again is harmless. A reset that itself
      // fails must not mask the original error.
      if (state && hasPendingRows()) {
        try {
          await resetDomain()
        } catch {
          // The thrown error below is the fact the caller needs.
        }
      }
      if (error && error.name === 'ReadOnlyError') {
        return {
          status: 409,
          body: {
            error: 'read_only',
            detail: error instanceof Error ? error.message : String(error),
          },
        }
      }
      return {
        status: 500,
        body: {
          error: 'internal_error',
          detail: error instanceof Error ? error.message : String(error),
        },
      }
    }
  }

  /** Commit whatever a command appended, then answer from the right mirror. */
  async function commitAndBody(result, commit, readOnly = false) {
    let body = result.body
    if (readOnly && result.status >= 200 && result.status < 300) {
      return { ...result, body }
    }
    if (result.status >= 200 && result.status < 300) {
      const rebuilt = await settle(commit)
      // A read built before the commit cannot be trusted after it: the commit
      // may have replayed another tab's interleaved writes, and a rebuilt
      // mirror means another tab committed between this tab's replay and this
      // commit. A handler that read the log says how to read it again;
      // otherwise re-render only when the mirror was rebuilt, since a payload
      // computed before that rebuild describes a history that is no longer the
      // whole one.
      if (typeof result.afterSettle === 'function') body = result.afterSettle()
      else if (rebuilt && typeof result.render === 'function') body = result.render()
    } else if (state && hasPendingRows()) {
      // A command that wrote rows into the mirror and then refused (or
      // answered 500 after the write) must not leave those `seq IS NULL`
      // rows behind: the next 2xx request's settle() would commit them as
      // if they were its own. The projections they fed are thrown away
      // with them — the mirror is rebuilt from committed history, the same
      // recovery a failed commit already uses. A refusal that wrote
      // nothing (the common case) leaves the mirror untouched. The note
      // checks are not projections — the log cannot rebuild them — so they
      // survive, which is what settle and handleOne already do.
      await resetDomain()
    }
    return { ...result, body }
  }

  /** The ordinary path: catch up, decide, commit, answer. */
  async function runPlainRequest(request, now) {
    // Every request, read or write, starts from the journal's committed
    // prefix. A write would catch up anyway; a read has to ask, or a second
    // tab keeps drawing the state before the other tab's last write. This is
    // also what a rule is validated against: `route()` must never decide a
    // command from a view that has not seen the other tab's last commit.
    await engine.sync()
    await ensureOpen()
    await sweep(now)
    replayView()

    // Only the request's own route carries the agent actor: the sweep above
    // stays system origin, so a missed-block backlog entry never reads as an
    // agent write.
    const result = await withEventActor(
      request.actor === 'agent' ? 'agent' : null,
      () => route(request, now),
    )
    return commitAndBody(result, undefined, request.method === 'GET')
  }

  /**
   * A backlog resolution reads an open item and then resolves it. The read and
   * the write have to be one critical section, or two tabs can both decide the
   * same item is still open. Record replacements take the lock themselves and
   * stay on the plain path; everything else is settled by its own commit.
   */
  function needsCriticalSection(request) {
    try {
      const { pathname } = new URL(String(request.path ?? '/'), 'http://127.0.0.1')
      if (pathname === IMPORT_PATH || pathname === WIPE_PATH) return false
      return (
        BACKLOG_VERB_PATH.test(pathname) ||
        (BACKLOG_ITEM_PATH.test(pathname) && request.method === 'PATCH')
      )
    } catch {
      return false
    }
  }

  /** The backlog's critical section: the rule decides against a caught-up
   * view, and its rows are committed before the lock is released. */
  async function runRequest(request, now) {
    return engine.transact(async (commit) => {
      await ensureOpen()
      replayView()
      await sweep(now, commit)
      const result = await withEventActor(
        request.actor === 'agent' ? 'agent' : null,
        () => route(request, now),
      )
      return commitAndBody(result, commit)
    })
  }

  /**
   * One request at a time. The mirror is shared mutable SQLite state: a request
   * that suspends on the journal commit must not have a second request reading
   * — or settling — the rows it has already written.
   */
  const enqueue = serialQueue()
  const handle = (request) => enqueue(() => handleOne(request))

  /** The service-shaped handle, for a test that wants to look at the log. */
  function serviceDb() {
    return db()
  }

  return { handle, serviceDb, close: () => state?.db.close() }
}
