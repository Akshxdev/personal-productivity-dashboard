import { afterEach, describe, expect, it } from 'vitest'
import { Engine } from '../engine/engine'
import { createRouter, toEngineInput } from '../engine/router.mjs'
import { openDb, closeDb } from '../service/db.mjs'
import { createBlock, readDayProjection } from '../service/blocks.mjs'
import { readDaySessions, startSession, stopSession } from '../service/sessions.mjs'
import { createHabit, readHabitsSurface, writeHabitTick } from '../service/habits.mjs'
import { writeNote } from '../service/notes.mjs'
import { dayOf } from '../service/day.mjs'
import { MemoryJournal, createStore, rowsInOrder } from './support/memory-journal'
import type { MemoryStore } from './support/memory-journal'
import { eventsToJsonl } from '../src/storage/archive'
import { closeEngines, boot, locks, makeId, track } from './support/harness'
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

    // The archive reads the same projection: this note is in the list, and
    // a blank one written beside it is not.
    await request(second, 'PUT', '/api/notes/2026-06-01', { markdown: 'older words' })
    await request(second, 'PUT', '/api/notes/2026-09-09', { markdown: '   ' })
    const listed = await request(second, 'GET', '/api/notes')
    expect(listed.status).toBe(200)
    expect(listed.body.notes.map((note: { date: string }) => note.date)).toEqual([
      DAY,
      '2026-06-01',
    ])
    expect(listed.body.notes[0]).toMatchObject({ markdown: 'still here' })
    const wrong = await request(second, 'POST', '/api/notes', { markdown: 'x' })
    expect(wrong.status).toBe(400)
    expect(wrong.body.error).toBe('invalid_date')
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

describe('the router: a schedule is one atomic write', () => {
  it('commits block.created and the item’s resolution in one journal append', async () => {
    const store = createStore()
    const engine = await bootEngine(store)
    const router = await createRouter({ engine, now: NOW })

    const created = await request(router, 'POST', '/api/blocks', {
      day: DAY,
      startMin: 540,
      endMin: 600,
      title: 'Slipped',
    })
    expect(created.status).toBe(201)

    const swept = await request(router, 'POST', `/api/day/${DAY}/backlog`)
    expect(swept.status).toBe(200)
    const item = (swept.body.items as Array<Record<string, any>>).find(
      (entry) => entry.status === 'open',
    )
    expect(item).toBeDefined()

    const target = '2026-12-10'
    const rowsBefore = store.bySeq.size
    const appendsBefore = store.durabilities.length

    const scheduled = await request(router, 'POST', `/api/backlog/${item!.id}/reschedule`, {
      day: target,
      startMin: 600,
    })
    expect(scheduled.status).toBe(200)
    expect(scheduled.body.item).toMatchObject({ status: 'rescheduled', rescheduledDay: target })

    // One action, one commit: two rows reached the journal, and the journal
    // was asked to append only once for this request.
    expect(store.bySeq.size).toBe(rowsBefore + 2)
    expect(store.durabilities.length).toBe(appendsBefore + 1)
    const written = rowsInOrder(store).slice(rowsBefore)
    expect(written.map((row) => row.kind)).toEqual(['block.created', 'block.rescheduled'])
    expect(written[1]!.seq).toBe(written[0]!.seq + 1)

    // The log alone rebuilds both facts: the block is on its day and the item
    // has left the open queue. Nothing here reads the answer it was sent.
    engine.close()
    const reloaded = await bootEngine(store)
    const second = await createRouter({ engine: reloaded, now: NOW })

    const day = await request(second, 'GET', `/api/day/${target}`)
    expect(day.status).toBe(200)
    expect(day.body.blocks).toHaveLength(1)
    expect(day.body.blocks[0]).toMatchObject({ startMin: 600, endMin: 660, title: 'Slipped' })

    const backlog = await request(second, 'GET', '/api/backlog')
    const after = (backlog.body.items as Array<Record<string, any>>).find(
      (entry) => entry.id === item!.id,
    )
    expect(after).toMatchObject({ status: 'rescheduled', rescheduledDay: target })
  })
})

describe('the router: two tabs cannot both resolve one backlog item', () => {
  it('holds the write lock across the rule, so the loser is refused', async () => {
    const store = createStore()
    const tabA = await bootEngine(store)
    const tabB = await bootEngine(store)
    const routerA = await createRouter({ engine: tabA, now: NOW })
    const routerB = await createRouter({ engine: tabB, now: NOW })

    const created = await request(routerA, 'POST', '/api/blocks', {
      day: DAY,
      startMin: 540,
      endMin: 600,
      title: 'Slipped',
    })
    expect(created.status).toBe(201)
    const swept = await request(routerA, 'POST', `/api/day/${DAY}/backlog`)
    const item = (swept.body.items as Array<Record<string, any>>).find(
      (entry) => entry.status === 'open',
    )
    expect(item).toBeDefined()

    // Tab B catches up only inside the critical section. Read outside the lock,
    // both would see an open item and both would commit a new block.
    const target = '2026-12-10'
    const answers = await Promise.all([
      request(routerA, 'POST', `/api/backlog/${item!.id}/reschedule`, {
        day: target,
        startMin: 600,
      }),
      request(routerB, 'POST', `/api/backlog/${item!.id}/reschedule`, {
        day: target,
        startMin: 600,
      }),
    ])

    const statuses = answers.map((answer) => answer.status).sort()
    expect(statuses).toEqual([200, 409])
    const refused = answers.find((answer) => answer.status === 409)
    expect(refused?.body.error).toBe('item_resolved')

    // One block on the target day, and one resolved item: the loser wrote
    // nothing at all.
    const day = await request(routerA, 'GET', `/api/day/${target}`)
    expect(day.body.blocks).toHaveLength(1)
    const backlog = await request(routerA, 'GET', '/api/backlog')
    const itemAfter = (backlog.body.items as Array<Record<string, any>>).find(
      (entry) => entry.id === item!.id,
    )
    expect(itemAfter).toMatchObject({ status: 'rescheduled' })
    expect(
      rowsInOrder(store).filter((row) => row.kind === 'block.rescheduled'),
    ).toHaveLength(1)
  })
})

describe('the router: explicit Off days', () => {
  it('marks and resumes a day, moves blocks to the backlog, and guards writes', async () => {
    const store = createStore()
    const engine = await bootEngine(store)
    const router = await createRouter({ engine, now: NOW })

    const created = await request(router, 'POST', '/api/blocks', {
      day: DAY,
      startMin: 540,
      endMin: 600,
      title: 'Planned before off',
    })
    expect(created.status).toBe(201)
    expect(store.bySeq.size).toBe(1)

    const refused = await request(router, 'POST', `/api/day/${DAY}/off`, { off: true })
    expect(refused.status).toBe(409)
    expect(refused.body).toMatchObject({ error: 'day_has_blocks', blockCount: 1 })
    expect(store.bySeq.size).toBe(1)

    const marked = await request(router, 'POST', `/api/day/${DAY}/off`, {
      off: true,
      movePlannedToBacklog: true,
    })
    expect(marked.status).toBe(200)
    expect(marked.body).toMatchObject({
      date: DAY,
      day: DAY,
      markedOff: true,
      movedToBacklog: 1,
      blocks: [],
    })
    const kinds = rowsInOrder(store).map((row) => row.kind)
    expect(kinds).toEqual(
      expect.arrayContaining([
        'block.created',
        'block.interrupted',
        'block.removed',
        'day.marked_off',
      ]),
    )

    const day = await request(router, 'GET', `/api/day/${DAY}`)
    expect(day.body).toMatchObject({ markedOff: true, blocks: [] })
    const week = await request(router, 'GET', `/api/week/${DAY}`)
    expect(week.body.days.find((entry: any) => entry.day === DAY).markedOff).toBe(true)
    const month = await request(router, 'GET', '/api/month/2026-12')
    expect(month.body.days.find((entry: any) => entry.day === DAY).markedOff).toBe(true)
    const habits = await request(router, 'GET', `/api/habits?day=${DAY}`)
    expect(habits.body.days.find((entry: any) => entry.day === DAY)).toMatchObject({
      markedOff: true,
      scheduled: false,
    })
    const backlog = await request(router, 'GET', '/api/backlog')
    expect(backlog.body.items).toHaveLength(1)
    expect(backlog.body.items[0]).toMatchObject({ cause: 'interrupted', status: 'open' })

    const blocked = await request(router, 'POST', '/api/blocks', {
      day: DAY,
      startMin: 660,
      endMin: 720,
      title: 'While off',
    })
    expect(blocked.status).toBe(409)
    expect(blocked.body).toMatchObject({
      error: 'day_marked_off',
      detail: 'Resume the day before scheduling blocks on it.',
    })

    // The Off fact is in the journal: a reload keeps it and the log sentence.
    engine.close()
    const reloaded = await bootEngine(store)
    const second = await createRouter({ engine: reloaded, now: NOW })
    const afterReload = await request(second, 'GET', `/api/day/${DAY}`)
    expect(afterReload.body.markedOff).toBe(true)
    const log = await request(second, 'GET', `/api/day/${DAY}/log`)
    expect(log.body.entries.map((entry: any) => entry.sentence)).toContain(
      'Marked day as off',
    )

    const resumed = await request(second, 'POST', `/api/day/${DAY}/off`, { off: false })
    expect(resumed.status).toBe(200)
    expect(resumed.body.markedOff).toBe(false)
    const unblocked = await request(second, 'POST', '/api/blocks', {
      day: DAY,
      startMin: 660,
      endMin: 720,
      title: 'After resume',
    })
    expect(unblocked.status).toBe(201)
  })

  it('validates the body and refuses the wrong method or a sealed day', async () => {
    const store = createStore()
    const engine = await bootEngine(store)
    const router = await createRouter({ engine, now: NOW })

    expect((await request(router, 'GET', `/api/day/${DAY}/off`)).status).toBe(405)
    expect((await request(router, 'POST', `/api/day/${DAY}/off`, { off: 'yes' })).status).toBe(400)
    expect((await request(router, 'POST', `/api/day/${DAY}/off`, 'nope')).status).toBe(400)
    expect((await request(router, 'POST', '/api/day/2026-02-30/off', { off: true })).status).toBe(400)

    const sealed = await request(router, 'POST', '/api/day/2026-12-02/seal')
    expect(sealed.status).toBe(200)
    const refused = await request(router, 'POST', '/api/day/2026-12-02/off', { off: true })
    expect(refused.status).toBe(409)
    expect(refused.body.error).toBe('day_sealed')
  })
})

describe('the router: export and import over the engine', () => {
  it('exports one snapshot and imports it into a new generation', async () => {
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

    const exported = await request(router, 'GET', '/api/snapshot')
    expect(exported.status).toBe(200)
    expect(exported.body.bytes).toBeInstanceOf(Uint8Array)
    expect(exported.body.count).toBe(1)
    expect(exported.body.lastSeq).toBe(1)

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

    const imported = await request(otherRouter, 'POST', '/api/import', {
      events: new TextEncoder().encode(eventsToJsonl(exported.body.events)),
      state: exported.body.bytes,
    })
    expect(imported.status).toBe(200)
    expect(imported.body).toEqual({ imported: 1, lastSeq: 1 })

    const day = await request(otherRouter, 'GET', `/api/day/${DAY}`)
    expect(day.body.blocks.map((block: { title: string }) => block.title)).toEqual([
      'Export me',
    ])
    expect(second.bySeq.size).toBe(1)
  })

  it('snapshots the rows another tab committed, in one answer', async () => {
    const store = createStore()
    const tabA = await bootEngine(store)
    const tabB = await bootEngine(store)
    const routerA = await createRouter({ engine: tabA, now: NOW })
    const routerB = await createRouter({ engine: tabB, now: NOW })

    await request(routerA, 'POST', '/api/blocks', {
      day: DAY,
      startMin: 540,
      endMin: 600,
      title: 'Written by A',
    })

    const shot = await request(routerB, 'GET', '/api/snapshot')
    expect(shot.status).toBe(200)
    expect(shot.body.count).toBe(1)
    expect(JSON.parse(shot.body.events[0].payload).title).toBe('Written by A')
    expect(shot.body.lastSeq).toBe(1)
  })

  it('refuses a checkpoint that was not written with the log beside it, and changes nothing', async () => {
    // Two complete generations with the same shape: one Event each, different
    // facts. Splicing the log of one onto the checkpoint of the other is the
    // torn archive an import must catch.
    const first = createStore()
    const firstEngine = await bootEngine(first)
    const firstRouter = await createRouter({ engine: firstEngine, now: NOW })
    await request(firstRouter, 'POST', '/api/blocks', {
      day: DAY,
      startMin: 540,
      endMin: 600,
      title: 'In the log',
    })
    const firstShot = await request(firstRouter, 'GET', '/api/snapshot')

    const second = createStore()
    const secondEngine = await bootEngine(second)
    const secondRouter = await createRouter({ engine: secondEngine, now: NOW })
    await request(secondRouter, 'POST', '/api/blocks', {
      day: DAY,
      startMin: 780,
      endMin: 840,
      title: 'In the checkpoint',
    })
    const secondShot = await request(secondRouter, 'GET', '/api/snapshot')

    const refused = await request(secondRouter, 'POST', '/api/import', {
      events: new TextEncoder().encode(eventsToJsonl(firstShot.body.events)),
      state: secondShot.body.bytes,
    })
    expect(refused.status).toBe(400)
    expect(refused.body.error).toBe('invalid_import')
    expect(refused.body.detail).toMatch(/does not match|holds/i)

    expect(second.bySeq.size).toBe(1)
    const day = await request(secondRouter, 'GET', `/api/day/${DAY}`)
    expect(day.body.blocks.map((block: { title: string }) => block.title)).toEqual([
      'In the checkpoint',
    ])
  })

  it('leaves the old record in place when the generation swap fails', async () => {
    class FailingSwapJournal extends MemoryJournal {
      async replaceAll(): Promise<void> {
        throw new Error('the disk is full')
      }
    }

    const store = createStore()
    const engine = await boot(store, { journal: new FailingSwapJournal(store) })
    const router = await createRouter({ engine, now: NOW })

    await request(router, 'POST', '/api/blocks', {
      day: DAY,
      startMin: 540,
      endMin: 600,
      title: 'Keep me',
    })

    // A good archive from another tab, which the swap then fails to install.
    const source = createStore()
    const sourceEngine = await bootEngine(source)
    const sourceRouter = await createRouter({ engine: sourceEngine, now: NOW })
    await request(sourceRouter, 'POST', '/api/blocks', {
      day: DAY,
      startMin: 780,
      endMin: 840,
      title: 'Never lands',
    })
    const shot = await request(sourceRouter, 'GET', '/api/snapshot')

    const failed = await request(router, 'POST', '/api/import', {
      events: new TextEncoder().encode(eventsToJsonl(shot.body.events)),
      state: shot.body.bytes,
    })
    expect(failed.status).toBe(500)
    expect(failed.body.detail).toMatch(/not replaced/)

    expect(store.bySeq.size).toBe(1)
    const day = await request(router, 'GET', `/api/day/${DAY}`)
    expect(day.body.blocks.map((block: { title: string }) => block.title)).toEqual([
      'Keep me',
    ])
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
    const refused = await request(router, 'POST', '/api/import', {
      events: new TextEncoder().encode(''),
      state: new Uint8Array([1, 2, 3, 4, 5]),
    })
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

describe('the router: an event is immutable and an annotation is a new event', () => {
  /** Create one block and return the id of the event the command recorded. */
  async function seedBlock(router: RouterLike): Promise<{ blockId: string; eventId: string }> {
    const created = await request(router, 'POST', '/api/blocks', {
      day: DAY,
      startMin: 540,
      endMin: 600,
      title: 'Annotate me',
    })
    expect(created.status).toBe(201)

    const listed = await request(router, 'GET', '/api/events')
    const event = listed.body.events.find(
      (row: { kind: string }) => row.kind === 'block.created',
    )
    expect(event).toBeDefined()
    // The journal lists the engine's Event; the annotation route names the v1
    // row id, which the payload carries.
    const v1Id = JSON.parse(event.payload).v1Id as string
    expect(typeof v1Id).toBe('string')
    return { blockId: created.body.id as string, eventId: v1Id }
  }

  it('refuses PATCH and DELETE of an event, and appends nothing', async () => {
    const store = createStore()
    const engine = await bootEngine(store)
    const router = await createRouter({ engine, now: NOW })
    const { eventId } = await seedBlock(router)

    const before = await request(router, 'GET', '/api/events')
    const rows = store.bySeq.size

    for (const method of ['PATCH', 'DELETE', 'PUT']) {
      const reply = await request(router, method, `/api/events/${eventId}`, { text: 'edited' })
      expect(reply.status, `${method} must be refused`).toBe(405)
      expect(reply.body).toEqual({
        error: 'method_not_allowed',
        detail: 'An event is immutable. Annotate it instead of editing or removing it.',
      })
    }

    // The refusal is a fact about the wire, not a silent write: the record has
    // exactly the rows it had, and the event reads the same.
    expect(store.bySeq.size).toBe(rows)
    const after = await request(router, 'GET', '/api/events')
    expect(after.body).toEqual(before.body)
  })

  it('appends an annotation, leaves the target alone, and keeps it across a reload', async () => {
    const store = createStore()
    const engine = await bootEngine(store)
    const router = await createRouter({ engine, now: NOW })
    const { eventId } = await seedBlock(router)

    const before = await request(router, 'GET', '/api/events')
    const target = before.body.events.find(
      (row: { payload: string }) => JSON.parse(row.payload).v1Id === eventId,
    )

    const annotated = await request(router, 'POST', `/api/events/${eventId}/annotation`, {
      text: '  The hard part  ',
    })
    expect(annotated.status).toBe(201)
    expect(annotated.body.date).toBe(DAY)

    const rows = annotated.body.entries as Array<Record<string, any>>
    const original = rows.find((row) => row.id === eventId)
    const note = rows.find((row) => row.kind === 'annotation')
    expect(original?.annotation).toMatchObject({ text: 'The hard part' })
    expect(note).toMatchObject({
      type: 'event_annotated',
      sentence: 'The hard part',
      target: { id: eventId },
    })

    // The event the note is about is byte-for-byte the row it was.
    const listed = await request(router, 'GET', '/api/events')
    expect(
      listed.body.events.find(
        (row: { payload: string }) => JSON.parse(row.payload).v1Id === eventId,
      ),
    ).toEqual(target)

    // A reload: a new engine over the same store, a new router over that.
    // The annotation is in the journal, so it is in the rebuilt log.
    const reopened = await bootEngine(store)
    const reloaded = await createRouter({ engine: reopened, now: NOW })
    const log = await request(reloaded, 'GET', `/api/day/${DAY}/log`)
    expect(log.status).toBe(200)
    expect(
      (log.body.entries as Array<Record<string, any>>).filter(
        (row) => row.kind === 'annotation',
      ),
    ).toHaveLength(1)
    expect(
      (log.body.entries as Array<Record<string, any>>).find((row) => row.id === eventId)
        ?.annotation,
    ).toMatchObject({ text: 'The hard part' })
  })

  it('answers a retried annotation with the row it already wrote', async () => {
    const store = createStore()
    const engine = await bootEngine(store)
    const router = await createRouter({ engine, now: NOW })
    const { eventId } = await seedBlock(router)

    const first = await request(router, 'POST', `/api/events/${eventId}/annotation`, {
      text: 'once',
      annotationId: 'page-write-1',
    })
    expect(first.status).toBe(201)

    const retried = await request(router, 'POST', `/api/events/${eventId}/annotation`, {
      text: 'once',
      annotationId: 'page-write-1',
    })
    expect(retried.status).toBe(200)

    const listed = await request(router, 'GET', '/api/events')
    const notes = (listed.body.events as Array<{ kind: string }>).filter(
      (row) => row.kind === 'event.annotated',
    )
    expect(notes).toHaveLength(1)
    // One annotation row plus the block's own row: the timeout did not commit
    // the same line twice.
    expect(store.bySeq.size).toBe(2)
  })

  it('answers concurrent writes one at a time, so no row is committed twice', async () => {
    const store = createStore()
    const engine = await bootEngine(store)
    const router = await createRouter({ engine, now: NOW })
    const { eventId } = await seedBlock(router)

    // Three requests in flight at once, the way a page sends them: a log read
    // while two annotations are being written. Interleaved handlers would let
    // one read the other's uncommitted rows and commit them again.
    const [first, second, read] = await Promise.all([
      request(router, 'POST', `/api/events/${eventId}/annotation`, { text: 'first' }),
      request(router, 'POST', `/api/events/${eventId}/annotation`, { text: 'second' }),
      request(router, 'GET', `/api/day/${DAY}/log`),
    ])

    expect(first.status).toBe(201)
    expect(second.status).toBe(201)
    expect(read.status).toBe(200)

    const listed = await request(router, 'GET', '/api/events')
    expect(listed.body.count).toBe(3)
    expect(listed.body.lastSeq).toBe(3)
    expect(store.bySeq.size).toBe(3)

    const log = await request(router, 'GET', `/api/day/${DAY}/log`)
    const notes = (log.body.entries as Array<Record<string, any>>).filter(
      (row) => row.kind === 'annotation',
    )
    expect(notes.map((row) => row.sentence).sort()).toEqual(['first', 'second'])

    // Whatever the concurrent read answered, it answered from committed rows:
    // no row it showed can be one the journal does not have.
    const shown = (read.body.entries as Array<Record<string, any>>).filter(
      (row) => row.kind === 'annotation',
    )
    const committed = notes.map((row) => row.id)
    for (const row of shown) expect(committed).toContain(row.id)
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

describe('the router: one request at a time', () => {
  it('commits each concurrent command exactly once', async () => {
    const store = createStore()
    const engine = await bootEngine(store)
    const router = await createRouter({ engine, now: NOW })

    // Eight commands arrive together. Without the queue, two of them can read
    // each other's `seq IS NULL` rows and settle the same Events twice.
    const created = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        request(router, 'POST', '/api/blocks', {
          day: DAY,
          startMin: 480 + index * 30,
          endMin: 510 + index * 30,
          title: `Block ${index}`,
        }),
      ),
    )
    expect(created.map((reply) => reply.status)).toEqual(Array(8).fill(201))
    expect(store.bySeq.size).toBe(8)
    // One seq per command, with no gap and no repeat: a double commit would
    // show up here even if the day projection happened to look right.
    expect([...store.bySeq.keys()].sort((a, b) => a - b)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ])

    const day = await request(router, 'GET', `/api/day/${DAY}`)
    expect(day.body.blocks).toHaveLength(8)
    expect(new Set(day.body.blocks.map((block: any) => block.id)).size).toBe(8)
  })

  it('runs a read after the write it was issued beside, never inside it', async () => {
    const store = createStore()
    const engine = await bootEngine(store)
    const router = await createRouter({ engine, now: NOW })

    const write = request(router, 'POST', '/api/blocks', {
      day: DAY,
      startMin: 540,
      endMin: 600,
      title: 'Beside a read',
    })
    const read = request(router, 'GET', `/api/day/${DAY}`)

    expect((await write).status).toBe(201)
    const day = await read
    // The read was asked for after the write, so it sees it committed: the
    // queue is FIFO, not a race the page has to patch up.
    expect(day.body.blocks.map((block: any) => block.title)).toEqual(['Beside a read'])
    expect(store.bySeq.size).toBe(1)
  })
})

describe('the router: another tab, catching up', () => {
  it('sees the other tab before validating, so a rule is not decided on a stale view', async () => {
    const store = createStore()
    const tabA = await bootEngine(store)
    const tabB = await bootEngine(store)
    const routerA = await createRouter({ engine: tabA, now: NOW })
    const routerB = await createRouter({ engine: tabB, now: NOW })

    const created = await request(routerA, 'POST', '/api/blocks', {
      day: DAY,
      startMin: 540,
      endMin: 600,
      title: 'Started in tab A',
    })
    const blockId = created.body.id as string
    const started = await request(routerA, 'POST', `/api/blocks/${blockId}/start`)
    expect(started.status).toBe(200)

    // Tab B has not read since; the answer has to come from the journal, not
    // from what tab B last replayed.
    const day = await request(routerB, 'GET', `/api/day/${DAY}`)
    expect(day.body.openSession?.blockId).toBe(blockId)

    // The rule is one open session. Decided against the stale view, this would
    // append a second `session.started` and quietly overwrite tab A's session
    // on the next rebuild.
    const refused = await request(routerB, 'POST', `/api/blocks/${blockId}/start`)
    expect(refused.status).toBe(409)
    expect(refused.body.error).toBe('session_running')
    expect(store.bySeq.size).toBe(2)
  })

  it('answers a command from the rebuilt mirror when the other tab committed mid-request', async () => {
    const store = createStore()
    const tabA = await bootEngine(store)
    const tabB = await bootEngine(store)
    const routerA = await createRouter({ engine: tabA, now: NOW })
    const routerB = await createRouter({ engine: tabB, now: NOW })

    const mine = await request(routerB, 'POST', '/api/blocks', {
      day: DAY,
      startMin: 540,
      endMin: 600,
      title: 'Mine',
    })
    expect(mine.status).toBe(201)

    // Tab A commits between tab B's replay and tab B's commit: the one window
    // `settle()` cannot prevent, and the reason it reports a rebuild.
    const realAppendMany = tabB.appendMany.bind(tabB)
    let interleave = true;
    (tabB as unknown as { appendMany: typeof realAppendMany }).appendMany = async (inputs) => {
      if (interleave) {
        interleave = false
        const other = await request(routerA, 'POST', '/api/blocks', {
          day: DAY,
          startMin: 690,
          endMin: 750,
          title: 'Theirs',
        })
        expect(other.status).toBe(201)
      }
      return realAppendMany(inputs)
    }

    // A session write answers with the whole day, so a body read before the
    // rebuild would be missing tab A's block.
    const started = await request(routerB, 'POST', `/api/blocks/${mine.body.id}/start`)
    expect(started.status).toBe(200)
    expect(started.body.blocks.map((block: any) => block.title)).toEqual([
      'Mine',
      'Theirs',
    ])
    expect(store.bySeq.size).toBe(3)
  })
})

describe('the router: wiping does not leave a mirror behind', () => {
  it('answers from an empty record after the other tab wiped it', async () => {
    const store = createStore()
    const tabA = await bootEngine(store)
    const tabB = await bootEngine(store)
    const routerA = await createRouter({ engine: tabA, now: NOW })
    const routerB = await createRouter({ engine: tabB, now: NOW })

    const created = await request(routerB, 'POST', '/api/blocks', {
      day: DAY,
      startMin: 540,
      endMin: 600,
      title: 'Wiped by the other tab',
    })
    expect(created.status).toBe(201)

    const wiped = await request(routerA, 'POST', '/api/wipe')
    expect(wiped.status).toBe(200)
    expect(store.bySeq.size).toBe(0)

    // Tab B's mirror is ahead of the journal (`lastSeq < state.seq`). Serving
    // it would draw a record that no longer exists.
    const day = await request(routerB, 'GET', `/api/day/${DAY}`)
    expect(day.body.blocks).toEqual([])

    // And the new generation is not ignored because the old seq was higher.
    const fresh = await request(routerB, 'POST', '/api/blocks', {
      day: DAY,
      startMin: 540,
      endMin: 600,
      title: 'After the wipe',
    })
    expect(fresh.status).toBe(201)
    const after = await request(routerB, 'GET', `/api/day/${DAY}`)
    expect(after.body.blocks.map((block: any) => block.title)).toEqual(['After the wipe'])
  })
})

describe('the router: import is one atomic swap', () => {
  /** The one method an import cannot survive failing. */
  class FailingReplaceJournal extends MemoryJournal {
    async replaceAll(): Promise<void> {
      throw new Error('QuotaExceededError: the device is full')
    }
  }

  function bootWith(journal: MemoryJournal): Promise<Engine> {
    return Engine.boot({
      journal,
      locks,
      clock: () => NOW().getTime(),
      makeId,
      checkpointIdleMs: 0,
    }).then(track)
  }

  it('leaves the old record intact when the commit fails', async () => {
    const store = createStore()
    const engine = await bootEngine(store)
    const router = await createRouter({ engine, now: NOW })

    await request(router, 'POST', '/api/blocks', {
      day: DAY,
      startMin: 540,
      endMin: 600,
      title: 'Keep me',
    })
    const exported = await request(router, 'GET', '/api/export')
    expect(exported.status).toBe(200)

    // A second tab whose journal refuses the replace: the import is proved,
    // then the commit throws.
    const other = createStore()
    const failing = await bootWith(
      new FailingReplaceJournal(other) as unknown as MemoryJournal,
    )
    const otherRouter = await createRouter({ engine: failing, now: NOW })
    await request(otherRouter, 'POST', '/api/blocks', {
      day: DAY,
      startMin: 690,
      endMin: 750,
      title: 'Also keep me',
    })

    const refused = await request(otherRouter, 'POST', '/api/import', exported.body)
    expect(refused.status).toBe(500)
    expect(refused.body.error).toBe('internal_error')

    // Nothing was wiped: the record is the one that was there, and its
    // projections were never replaced by half an import.
    expect(other.bySeq.size).toBe(1)
    const kept = await request(otherRouter, 'GET', `/api/day/${DAY}`)
    expect(kept.body.blocks.map((block: any) => block.title)).toEqual(['Also keep me'])
    const listed = await request(otherRouter, 'GET', '/api/events')
    expect(listed.body.count).toBe(1)
  })

  it('leaves no seq gap after a failed import, so the next write still commits', async () => {
    const store = createStore()
    const engine = await bootEngine(store)
    const router = await createRouter({ engine, now: NOW })

    await request(router, 'POST', '/api/blocks', {
      day: DAY,
      startMin: 540,
      endMin: 600,
      title: 'First',
    })
    const exported = await request(router, 'GET', '/api/export')

    const other = createStore()
    const failing = await bootWith(
      new FailingReplaceJournal(other) as unknown as MemoryJournal,
    )
    const otherRouter = await createRouter({ engine: failing, now: NOW })
    await request(otherRouter, 'POST', '/api/blocks', {
      day: DAY,
      startMin: 690,
      endMin: 750,
      title: 'Second',
    })
    expect((await request(otherRouter, 'POST', '/api/import', exported.body)).status).toBe(500)

    const next = await request(otherRouter, 'POST', '/api/blocks', {
      day: DAY,
      startMin: 780,
      endMin: 840,
      title: 'Third',
    })
    expect(next.status).toBe(201)
    expect([...other.bySeq.keys()].sort((a, b) => a - b)).toEqual([1, 2])
  })
})

describe('the router: the mirror keeps a fixed number of statements', () => {
  it('reuses one statement per SQL text instead of leaking one per request', async () => {
    const store = createStore()
    const engine = await bootEngine(store)
    const router = await createRouter({ engine, now: NOW })

    // Warm the mirror: the first requests prepare the statements they need.
    for (let index = 0; index < 5; index += 1) {
      await request(router, 'GET', `/api/day/${DAY}`)
    }
    const warm = router.serviceDb().statementCount
    expect(warm).toBeGreaterThan(0)

    for (let index = 0; index < 25; index += 1) {
      await request(router, 'GET', `/api/day/${DAY}`)
    }
    // The same SQL text must not allocate a new WASM statement every time: a
    // leaked statement per request is invisible here until the tab is old.
    expect(router.serviceDb().statementCount).toBe(warm)
  })
})

describe('the router: multiple notes per day', () => {
  it('creates, lists, reads, edits with conflicts, ticks, deletes and reloads note events', async () => {
    const store = createStore()
    const engine = await bootEngine(store)
    const router = await createRouter({ engine, now: NOW })

    const first = await request(router, 'POST', '/api/notes', {
      day: DAY,
      title: 'Morning',
      markdown: '- [ ] one',
    })
    expect(first.status).toBe(201)
    expect(first.body.note).toMatchObject({
      date: DAY,
      title: 'Morning',
      markdown: '- [ ] one',
      checks: {},
      saved: true,
    })
    const firstId = first.body.note.id as string
    expect(typeof firstId).toBe('string')

    const second = await request(router, 'POST', '/api/notes', {
      day: DAY,
      markdown: 'second',
    })
    expect(second.status).toBe(201)
    const secondId = second.body.note.id as string
    expect(secondId).not.toBe(firstId)

    const listed = await request(router, 'GET', `/api/notes?day=${DAY}`)
    expect(listed.status).toBe(200)
    expect(listed.body.notes.map((note: { id: string }) => note.id)).toEqual([
      secondId,
      firstId,
    ])
    expect(listed.body.notes[0]).toMatchObject({ date: DAY, title: '', markdown: 'second' })

    const read = await request(router, 'GET', `/api/notes/items/${firstId}`)
    expect(read.status).toBe(200)
    expect(read.body).toMatchObject({ id: firstId, title: 'Morning', markdown: '- [ ] one' })

    const updated = await request(router, 'PUT', `/api/notes/items/${firstId}`, {
      title: 'Morning v2',
      markdown: 'changed',
      baseUpdatedAt: first.body.note.updatedAt,
    })
    expect(updated.status).toBe(200)
    expect(updated.body).toMatchObject({ id: firstId, title: 'Morning v2', markdown: 'changed' })
    expect(updated.body.createdAt).toBe(first.body.note.createdAt)

    const stale = await request(router, 'PUT', `/api/notes/items/${firstId}`, {
      markdown: 'stale',
      baseUpdatedAt: first.body.note.updatedAt,
    })
    expect(stale.status).toBe(409)
    expect(stale.body.error).toBe('note_conflict')

    const tick = await request(router, 'POST', `/api/notes/items/${firstId}/checks`, {
      key: 'aaa-0',
      checked: true,
    })
    expect(tick.status).toBe(200)
    expect(tick.body).toMatchObject({ id: firstId, checks: { 'aaa-0': true } })
    const readSecond = await request(router, 'GET', `/api/notes/items/${secondId}`)
    expect(readSecond.body.checks).toEqual({})

    const removed = await request(router, 'DELETE', `/api/notes/items/${secondId}`)
    expect(removed.status).toBe(200)
    expect(removed.body).toEqual({ deleted: true, id: secondId })
    expect((await request(router, 'GET', `/api/notes/items/${secondId}`)).status).toBe(404)

    // Legacy day read sees the remaining latest note.
    const legacy = await request(router, 'GET', `/api/notes/${DAY}`)
    expect(legacy.status).toBe(200)
    expect(legacy.body).toMatchObject({ date: DAY, markdown: 'changed', saved: true })

    // Reload: a new engine and router replay note_created / note_written /
    // note_deleted from the journal into the notes projection.
    engine.close()
    const reloaded = await bootEngine(store)
    const secondRouter = await createRouter({ engine: reloaded, now: NOW })
    const afterReload = await request(secondRouter, 'GET', '/api/notes')
    expect(afterReload.status).toBe(200)
    expect(afterReload.body.notes.map((note: { id: string }) => note.id)).toEqual([firstId])
    expect(afterReload.body.notes[0]).toMatchObject({
      id: firstId,
      date: DAY,
      title: 'Morning v2',
      markdown: 'changed',
    })
    const reloadedItem = await request(secondRouter, 'GET', `/api/notes/items/${firstId}`)
    expect(reloadedItem.status).toBe(200)
    expect(reloadedItem.body).toMatchObject({
      id: firstId,
      date: DAY,
      title: 'Morning v2',
      markdown: 'changed',
    })
    expect(reloadedItem.body.createdAt).toBe(first.body.note.createdAt)
    expect((await request(secondRouter, 'GET', `/api/notes/items/${secondId}`)).status).toBe(404)

    const events = await request(secondRouter, 'GET', '/api/events')
    const kinds = (events.body.events as Array<{ kind: string }>)
      .map((event) => event.kind)
      .filter((kind) => kind.startsWith('note.'))
    expect(kinds).toEqual([
      'note.created',
      'note.created',
      'note.written',
      'note.deleted',
    ])
  })
})
