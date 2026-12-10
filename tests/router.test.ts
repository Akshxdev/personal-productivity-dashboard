import { afterEach, describe, expect, it } from 'vitest'
import { Engine } from '../engine/engine'
import { createRouter, toEngineInput } from '../engine/router.mjs'
import { openDb, closeDb } from '../service/db.mjs'
import { createBlock, readDayProjection } from '../service/blocks.mjs'
import { readDaySessions, startSession, stopSession } from '../service/sessions.mjs'
import { createHabit, readHabitsSurface, writeHabitTick } from '../service/habits.mjs'
import { writeNote } from '../service/notes.mjs'
import { dayOf } from '../service/day.mjs'
import { MemoryJournal, createStore } from './support/memory-journal'
import type { MemoryStore } from './support/memory-journal'
import { closeEngines, locks, makeId, track } from './support/harness'
import type { EngineOptions } from '../engine/engine'

/**
 * The router is the v1 request surface answered from the engine's log. These
 * tests prove the two properties ticket #34 names:
 *
 * - the same fixed Events produce the same day projection through the service
 *   (`node:sqlite`, where the rules were written) and through the router (sql.js
 *   over the replayed view);
 * - a command is in the journal before the answer, so a reload — a new engine
 *   over the same store — still shows it.
 */

afterEach(closeEngines)

const NOW = () => new Date(2026, 11, 4, 20, 0, 0)
const DAY = dayOf(NOW())

function bootEngine(store: MemoryStore): Promise<Engine> {
  const options: EngineOptions = {
    journal: new MemoryJournal(store),
    locks,
    clock: () => NOW().getTime(),
    makeId,
    checkpointIdleMs: 0,
  }
  return Engine.boot(options).then(track)
}

interface Reply {
  status: number
  body: any
}

interface RouterLike {
  handle(request: {
    method: string
    path: string
    body?: unknown
  }): Promise<Reply>
}

function request(
  router: RouterLike,
  method: string,
  path: string,
  body?: unknown,
): Promise<Reply> {
  return router.handle({
    method,
    path,
    ...(body !== undefined ? { body } : {}),
  })
}

/** Every v1 Event a database holds, in insertion order. */
function v1Events(db: any): unknown[] {
  return db
    .prepare('SELECT id, at, day, type, payload FROM events ORDER BY at, rowid')
    .all()
}

/**
 * One populated day, written through the service's own modules: the fixture is
 * real Events, not a hand-written payload, so a shape the write path would
 * never produce cannot slip into the golden test.
 */
function seedService(day: string) {
  const db = openDb(':memory:')
  const now = NOW()
  const focus = createBlock(
    db,
    { day, startMin: 540, endMin: 660, title: 'Deep work' },
    now,
  )
  createBlock(db, { day, startMin: 720, endMin: 780, title: 'Review' }, now)
  if (!focus.ok) throw new Error('seedService: the first block was refused')

  const started = startSession(db, focus.block.id, now)
  if (!started || !started.ok) throw new Error('seedService: the session did not start')
  const stopped = stopSession(db, focus.block.id, now)
  if (!stopped || !stopped.ok) throw new Error('seedService: the session did not stop')

  const habit = createHabit(db, { title: 'Read' }, now)
  if (!habit.ok) throw new Error('seedService: the habit was refused')
  writeHabitTick(db, { habitId: habit.habit.id, day, ticked: true }, now)

  writeNote(db, day, { markdown: '- [ ] a note\n\nwritten once' }, now)

  return db
}

describe('the golden day: service and router agree', () => {
  it('answers the same day projection for the same fixed Events', async () => {
    const service = seedService(DAY)
    try {
      const expected = readDayProjection(service, DAY, NOW())
      const expectedSessions = readDaySessions(service, DAY)

      const store = createStore()
      const engine = await bootEngine(store)
      const events = v1Events(service).map((row) =>
        toEngineInput(row as Record<string, unknown>),
      )
      const appended = await engine.appendMany(events)
      expect(appended.lastSeq).toBe(events.length)

      const router = await createRouter({ engine, now: NOW })
      const reply = await request(router, 'GET', `/api/day/${DAY}`)

      expect(reply.status).toBe(200)
      expect(reply.body.date).toBe(DAY)
      expect(reply.body.blocks).toEqual(expected.blocks)
      expect(reply.body.sessions).toEqual(expectedSessions.sessions)
      expect(reply.body.openSession).toEqual(expectedSessions.openSession)
      expect(reply.body.stats).toEqual({
        plannedMinutes: expected.plannedMinutes,
        workedMinutes: expected.workedMinutes,
      })
      expect(reply.body.sealed).toBe(false)

      // The whole projection, not only the day read: the same Events through
      // the router rebuild the habit surface from the log too.
      const habits = await request(router, 'GET', `/api/habits?day=${DAY}`)
      expect(habits.status).toBe(200)
      const expectedHabits = readHabitsSurface(service, DAY, NOW())
      expect(habits.body).toEqual({
        ...expectedHabits,
        generatedAt: habits.body.generatedAt,
      })

      const note = await request(router, 'GET', `/api/notes/${DAY}`)
      expect(note.status).toBe(200)
      expect(note.body).toEqual({
        date: DAY,
        markdown: '- [ ] a note\n\nwritten once',
        checks: {},
        updatedAt: NOW().toISOString(),
        saved: true,
      })
    } finally {
      closeDb(service)
    }
  })
})

describe('the router: a command is in the journal before the answer', () => {
  it('keeps a block, a session, a habit tick and a note across a reload', async () => {
    const store = createStore()
    const engine = await bootEngine(store)
    const router = await createRouter({ engine, now: NOW })

    const created = await request(router, 'POST', '/api/blocks', {
      day: DAY,
      startMin: 540,
      endMin: 600,
      title: 'Write the ticket',
    })
    expect(created.status).toBe(201)
    const blockId = created.body.id as string

    const started = await request(router, 'POST', `/api/blocks/${blockId}/start`)
    expect(started.status).toBe(200)
    expect(started.body.openSession?.blockId).toBe(blockId)

    const stopped = await request(router, 'POST', `/api/blocks/${blockId}/stop`)
    expect(stopped.status).toBe(200)
    expect(stopped.body.openSession).toBeNull()
    expect(stopped.body.sessions).toHaveLength(1)

    const habit = await request(router, 'POST', '/api/habits', { title: 'Walk' })
    expect(habit.status).toBe(201)
    const ticked = await request(router, 'POST', '/api/habits/ticks', {
      habitId: habit.body.id,
      day: DAY,
      ticked: true,
    })
    expect(ticked.status).toBe(200)
    expect(ticked.body.habits[0].ticks).toEqual([DAY])

    const note = await request(router, 'PUT', `/api/notes/${DAY}`, {
      markdown: 'still here',
    })
    expect(note.status).toBe(200)

    // Every command was committed before it answered: a block_created, a
    // session_started, a session_stopped, a habit_created, a habit_ticked and
    // a note_written.
    expect(store.bySeq.size).toBe(6)

    // A reload: a new engine over the same store, and a new router.
    engine.close()
    const reloaded = await bootEngine(store)
    const second = await createRouter({ engine: reloaded, now: NOW })

    const day = await request(second, 'GET', `/api/day/${DAY}`)
    expect(day.status).toBe(200)
    expect(day.body.blocks).toHaveLength(1)
    expect(day.body.blocks[0]).toMatchObject({
      id: blockId,
      title: 'Write the ticket',
      startMin: 540,
      endMin: 600,
    })
    expect(day.body.sessions).toHaveLength(1)
    expect(day.body.sessions[0].minutes).toBe(0)

    const habits = await request(second, 'GET', `/api/habits?day=${DAY}`)
    expect(habits.body.habits[0]).toMatchObject({ title: 'Walk', ticks: [DAY] })

    const keptNote = await request(second, 'GET', `/api/notes/${DAY}`)
    expect(keptNote.body).toMatchObject({ markdown: 'still here', saved: true })
  })

  it('keeps an idea queue, its tags, its drop reason and a pick across a reload', async () => {
    const store = createStore()
    const engine = await bootEngine(store)
    const router = await createRouter({ engine, now: NOW })

    const a = await request(router, 'POST', '/api/ideas', { title: 'A' })
    const b = await request(router, 'POST', '/api/ideas', { title: 'B' })
    const c = await request(router, 'POST', '/api/ideas', { title: 'C' })
    expect([a.status, b.status, c.status]).toEqual([201, 201, 201])

    const tagged = await request(router, 'PATCH', `/api/ideas/${a.body.id}`, {
      tags: ['work', 'reading'],
      actionTaken: 'Wrote the outline.',
    })
    expect(tagged.status).toBe(200)

    const dropped = await request(router, 'PATCH', `/api/ideas/${b.body.id}`, {
      status: 'dropped',
      reason: 'Not this quarter.',
    })
    expect(dropped.status).toBe(200)
    expect(dropped.body.dropReason).toBe('Not this quarter.')

    const reordered = await request(router, 'POST', '/api/ideas/reorder', {
      order: [c.body.id, a.body.id, b.body.id],
    })
    expect(reordered.status).toBe(200)
    expect(reordered.body.ideas.map((entry: any) => entry.id)).toEqual([
      c.body.id,
      a.body.id,
      b.body.id,
    ])

    const picked = await request(router, 'POST', `/api/ideas/${a.body.id}/pick`, {
      day: DAY,
    })
    expect(picked.status).toBe(201)
    expect(picked.body.block).toMatchObject({ startMin: 540, endMin: 570 })

    // Three creations, a tags + action change, a drop, a reorder and a pick.
    expect(store.bySeq.size).toBe(8)

    engine.close()
    const reloaded = await bootEngine(store)
    const second = await createRouter({ engine: reloaded, now: NOW })

    const ideas = await request(second, 'GET', '/api/ideas')
    expect(ideas.status).toBe(200)
    expect(ideas.body.ideas.map((entry: any) => entry.id)).toEqual([
      c.body.id,
      a.body.id,
      b.body.id,
    ])
    expect(ideas.body.ideas.map((entry: any) => entry.qOrder)).toEqual([0, 1, 2])
    expect(ideas.body.ideas[1]).toMatchObject({
      tags: ['work', 'reading'],
      actionTaken: 'Wrote the outline.',
      picks: [{ day: DAY, startMin: 540, endMin: 570 }],
    })
    expect(ideas.body.ideas[2]).toMatchObject({
      status: 'dropped',
      dropReason: 'Not this quarter.',
    })

    const day = await request(second, 'GET', `/api/day/${DAY}`)
    expect(day.body.blocks).toEqual([
      expect.objectContaining({
        ideaId: a.body.id,
        title: 'A',
        startMin: 540,
        endMin: 570,
      }),
    ])
  })

  it('answers a refused write without writing anything', async () => {
    const store = createStore()
    const engine = await bootEngine(store)
    const router = await createRouter({ engine, now: NOW })

    const refused = await request(router, 'POST', '/api/blocks', {
      day: DAY,
      startMin: 600,
      endMin: 540,
      title: 'Backwards',
    })
    expect(refused.status).toBe(400)
    expect(refused.body.error).toBe('invalid_range')
    expect(store.bySeq.size).toBe(0)
  })
})

describe('the router: export and import over the engine', () => {
  it('exports the checkpoint bytes and imports them into a new generation', async () => {
    const first = createStore()
    const engine = await bootEngine(first)
    const router = await createRouter({ engine, now: NOW })

    const created = await request(router, 'POST', '/api/blocks', {
      day: DAY,
      startMin: 540,
      endMin: 600,
      title: 'Export me',
    })
    expect(created.status).toBe(201)

    const exported = await request(router, 'GET', '/api/export')
    expect(exported.status).toBe(200)
    expect(exported.body).toBeInstanceOf(Uint8Array)
    expect(exported.body.byteLength).toBeGreaterThan(0)

    // A different tab, with its own record: the import replaces it.
    const second = createStore()
    const otherEngine = await bootEngine(second)
    const otherRouter = await createRouter({ engine: otherEngine, now: NOW })

    const stranger = await request(otherRouter, 'POST', '/api/blocks', {
      day: DAY,
      startMin: 780,
      endMin: 840,
      title: 'Someone else',
    })
    expect(stranger.status).toBe(201)

    const imported = await request(otherRouter, 'POST', '/api/import', exported.body)
    expect(imported.status).toBe(200)
    expect(imported.body).toEqual({ imported: 1, lastSeq: 1 })

    const day = await request(otherRouter, 'GET', `/api/day/${DAY}`)
    expect(day.body.blocks.map((block: { title: string }) => block.title)).toEqual([
      'Export me',
    ])
    expect(second.bySeq.size).toBe(1)
  })

  it('refuses bytes that are not a checkpoint and changes nothing', async () => {
    const store = createStore()
    const engine = await bootEngine(store)
    const router = await createRouter({ engine, now: NOW })

    await request(router, 'POST', '/api/blocks', {
      day: DAY,
      startMin: 540,
      endMin: 600,
      title: 'Keep me',
    })
    const refused = await request(
      router,
      'POST',
      '/api/import',
      new Uint8Array([1, 2, 3, 4, 5]),
    )
    expect(refused.status).toBe(400)
    expect(refused.body.error).toBe('invalid_import')
    expect(store.bySeq.size).toBe(1)

    const day = await request(router, 'GET', `/api/day/${DAY}`)
    expect(day.body.blocks.map((block: { title: string }) => block.title)).toEqual([
      'Keep me',
    ])
  })
})

describe('the router: the log as rows, and wiping it', () => {
  it('lists every Event in seq order, with the payload text it stored', async () => {
    const store = createStore()
    const engine = await bootEngine(store)
    const router = await createRouter({ engine, now: NOW })

    const empty = await request(router, 'GET', '/api/events')
    expect(empty.status).toBe(200)
    expect(empty.body).toEqual({ events: [], count: 0, lastSeq: 0 })

    await request(router, 'POST', '/api/blocks', {
      day: DAY,
      startMin: 540,
      endMin: 600,
      title: 'List me',
    })

    const listed = await request(router, 'GET', '/api/events')
    expect(listed.status).toBe(200)
    expect(listed.body.count).toBe(1)
    expect(listed.body.lastSeq).toBe(1)
    expect(listed.body.events[0]).toMatchObject({
      seq: 1,
      kind: 'block.created',
      schema: 1,
    })
    // The payload is the JSON text the journal holds, not a re-encoded object:
    // an archive that rewrote it could not be compared with the checkpoint.
    expect(typeof listed.body.events[0].payload).toBe('string')
    expect(JSON.parse(listed.body.events[0].payload).dayKey).toBe(DAY)

    const wrong = await request(router, 'POST', '/api/events')
    expect(wrong.status).toBe(405)
  })

  it('wipes the journal, the checkpoint and the view, and says so', async () => {
    const store = createStore()
    const engine = await bootEngine(store)
    const router = await createRouter({ engine, now: NOW })

    await request(router, 'POST', '/api/blocks', {
      day: DAY,
      startMin: 540,
      endMin: 600,
      title: 'Delete me',
    })
    expect(store.bySeq.size).toBe(1)

    const wrong = await request(router, 'GET', '/api/wipe')
    expect(wrong.status).toBe(405)

    const wiped = await request(router, 'POST', '/api/wipe')
    expect(wiped.status).toBe(200)
    expect(wiped.body).toEqual({ wiped: true, lastSeq: 0 })
    expect(store.bySeq.size).toBe(0)
    expect(store.checkpoint).toBeNull()

    const day = await request(router, 'GET', `/api/day/${DAY}`)
    expect(day.status).toBe(200)
    expect(day.body.blocks).toEqual([])
    expect((await request(router, 'GET', '/api/events')).body.count).toBe(0)
  })
})

describe('the router: the wire, not a second service', () => {
  it('answers 404 for an unknown path and 405 for a known path with the wrong method', async () => {
    const store = createStore()
    const engine = await bootEngine(store)
    const router = await createRouter({ engine, now: NOW })

    expect((await request(router, 'GET', '/api/nope')).status).toBe(404)
    const wrong = await request(router, 'DELETE', `/api/day/${DAY}`)
    expect(wrong.status).toBe(405)
    expect(wrong.body).toEqual({ error: 'method_not_allowed' })
    const immutable = await request(router, 'PATCH', '/api/events/abc')
    expect(immutable.status).toBe(405)
    expect(immutable.body.error).toBe('method_not_allowed')
  })
})
