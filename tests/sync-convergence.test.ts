import { afterEach, describe, expect, it } from 'vitest'
import { SUPPORTED_SCHEMA } from '../core/events'
import type { SyncEnvelope } from '../core/events'
import { compareHlc, formatHlc, parseHlc } from '../core/hlc'
import { Engine, type EngineNotice } from '../engine/engine'
import { createRouter } from '../engine/router.mjs'
import { checkboxKey } from '../src/markdown'
import { buildArchive, readArchive } from '../src/storage/archive'
import { MemoryJournal, createStore, type MemoryStore } from './support/memory-journal'
import { closeEngines, locks, makeId, track } from './support/harness'

afterEach(closeEngines)

const DAY = '2026-12-22'
const T0 = Date.parse('2026-12-22T09:00:00.000Z')

interface Device {
  store: MemoryStore
  engine: Engine
  router: Awaited<ReturnType<typeof createRouter>>
  notices: EngineNotice[]
  setNow(ms: number): void
}

async function createDevice(deviceId: string, startMs: number): Promise<Device> {
  let nowMs = startMs
  const store = createStore()
  const notices: EngineNotice[] = []
  const engine = track(
    await Engine.boot({
      journal: new MemoryJournal(store),
      locks,
      deviceId,
      clock: () => nowMs,
      makeId,
      checkpointIdleMs: 0,
      notify: (notice) => notices.push(notice),
    }),
  )
  const router = await createRouter({
    engine,
    now: () => new Date(nowMs),
  })
  return {
    store,
    engine,
    router,
    notices,
    setNow(ms: number) {
      nowMs = ms
    },
  }
}

describe('multi-device sync convergence & mergeEvents (ADR 0010)', () => {
  it('merges colliding local seqs, deduplicates by id, and converges A∪B === B∪A', async () => {
    const a = await createDevice('dev-a', T0)
    const b = await createDevice('dev-b', T0 + 1000)

    const blockA = await a.router.handle({
      method: 'POST',
      path: '/api/blocks',
      body: { day: DAY, startMin: 540, endMin: 600, title: 'From A' },
    })
    expect(blockA.status).toBe(201)

    const blockB = await b.router.handle({
      method: 'POST',
      path: '/api/blocks',
      body: { day: DAY, startMin: 600, endMin: 660, title: 'From B' },
    })
    expect(blockB.status).toBe(201)

    const envA = await a.engine.exportSyncEnvelopes()
    const envB = await b.engine.exportSyncEnvelopes()
    // Both devices independently started at local originSeq 1
    expect(envA[0]!.originSeq).toBe(1)
    expect(envB[0]!.originSeq).toBe(1)

    // Merge B into A (tail-only)
    const resA = await a.engine.mergeEvents(envB)
    expect(resA.merged).toBe(envB.length)
    expect(resA.rebuilt).toBe(false)
    expect(resA.readOnly).toBe(false)
    expect(a.notices.at(-1)).toMatchObject({ type: 'events-appended' })

    // Re-merging identical envelopes deduplicates cleanly
    const dupA = await a.engine.mergeEvents(envB)
    expect(dupA.merged).toBe(0)
    expect(dupA.skippedDuplicates).toBe(envB.length)

    // Force a checkpoint on B before pre-tail merge so we verify invalidation
    await b.engine.checkpoint()
    expect(b.store.checkpoint).not.toBeNull()

    // Merge A into B (pre-tail merge -> checkpoint invalidated + replaced notice)
    const resB = await b.engine.mergeEvents(envA)
    expect(resB.merged).toBe(envA.length)
    expect(resB.rebuilt).toBe(true)
    expect(b.store.checkpoint).toBeNull()
    expect(b.notices.at(-1)).toMatchObject({ type: 'replaced', lastSeq: resB.lastSeq })

    // Both devices converge to identical projection hash and day projection
    expect(await a.engine.projectionHash()).toBe(await b.engine.projectionHash())
    const dayA = await a.router.handle({ method: 'GET', path: `/api/day/${DAY}` })
    const dayB = await b.router.handle({ method: 'GET', path: `/api/day/${DAY}` })
    expect(dayA.body.blocks).toEqual(dayB.body.blocks)
    expect(dayA.body.blocks.map((block: { title: string }) => block.title)).toEqual([
      'From A',
      'From B',
    ])
  })

  it('advances HLC on receive so a slow-clock causal reply wins over a fast-clock edit', async () => {
    const fast = await createDevice('dev-fast', T0 + 5 * 60_000) // +5 min skew
    const slow = await createDevice('dev-slow', T0)

    const created = await fast.router.handle({
      method: 'POST',
      path: '/api/blocks',
      body: { day: DAY, startMin: 540, endMin: 600, title: 'Original' },
    })
    const blockId = created.body.id

    // Sync creation to slow device
    await slow.engine.mergeEvents(await fast.engine.exportSyncEnvelopes())
    const fastHlcAfterCreate = fast.engine.hlc
    expect(compareHlc(slow.engine.hlc, fastHlcAfterCreate)).toBeGreaterThan(0)

    // Slow device edits causally after receiving creation, despite wall clock being 5 min behind
    slow.setNow(T0 + 1_000)
    const renamed = await slow.router.handle({
      method: 'PATCH',
      path: `/api/blocks/${blockId}`,
      body: { title: 'Causal edit from slow' },
    })
    expect(renamed.status).toBe(200)

    // Merge back to fast device
    await fast.engine.mergeEvents(await slow.engine.exportSyncEnvelopes())
    const dayFast = await fast.router.handle({ method: 'GET', path: `/api/day/${DAY}` })
    const daySlow = await slow.router.handle({ method: 'GET', path: `/api/day/${DAY}` })
    expect(dayFast.body.blocks[0].title).toBe('Causal edit from slow')
    expect(daySlow.body.blocks[0].title).toBe('Causal edit from slow')
  })

  it('enters read-only mode when merging an event with a newer schema', async () => {
    const device = await createDevice('dev-a', T0)
    await device.router.handle({
      method: 'POST',
      path: '/api/blocks',
      body: { day: DAY, startMin: 540, endMin: 600, title: 'Supported' },
    })

    const newerEnvelope: SyncEnvelope = {
      id: makeId(T0 + 1000),
      ts: new Date(T0 + 1000).toISOString(),
      kind: 'block.created',
      payload: JSON.stringify({ dayKey: DAY, blockId: 'future' }),
      schema: SUPPORTED_SCHEMA + 1,
      hlc: formatHlc({ physicalMs: T0 + 1000, counter: 0, nodeId: 'future-dev' }),
      deviceId: 'future-dev',
      originSeq: 1,
    }

    const res = await device.engine.mergeEvents([newerEnvelope])
    expect(res.readOnly).toBe(true)
    expect(res.merged).toBe(0)
    expect(device.engine.readOnly).toBe(true)
    expect(device.engine.projectionCount()).toBe(1)
    expect(device.notices.some((notice) => notice.type === 'read-only')).toBe(true)
    await expect(
      device.engine.append({ kind: 'block.created', payload: { dayKey: DAY } }),
    ).rejects.toThrow(/read-only/i)
  })

  it('preserves actor: agent provenance across cross-device merge', async () => {
    const laptop = await createDevice('laptop', T0)
    const phone = await createDevice('phone', T0 + 1000)

    const agentWrite = await laptop.router.handle({
      method: 'POST',
      path: '/api/blocks',
      actor: 'agent',
      body: { day: DAY, startMin: 540, endMin: 600, title: 'Agent block' },
    })
    expect(agentWrite.status).toBe(201)

    await phone.engine.mergeEvents(await laptop.engine.exportSyncEnvelopes())
    const log = await phone.router.handle({ method: 'GET', path: `/api/day/${DAY}/log` })
    expect(log.status).toBe(200)
    const entry = log.body.entries.find(
      (item: { type: string }) => item.type === 'block_created',
    )
    expect(entry?.actor).toBe('agent')
  })

  it('materializes a Sync conflict copy for concurrent offline note edits in either order', async () => {
    const a = await createDevice('dev-a', T0)
    const b = await createDevice('dev-b', T0)

    const created = await a.router.handle({
      method: 'POST',
      path: '/api/notes',
      body: { day: DAY, title: 'Sprint plan', markdown: 'Initial body' },
    })
    expect(created.status).toBe(201)
    const noteId = created.body.note.id
    const baseUpdatedAt = created.body.note.updatedAt

    // Both devices start from the same note version
    await b.engine.mergeEvents(await a.engine.exportSyncEnvelopes())

    // Offline concurrent edits from the exact same baseUpdatedAt
    a.setNow(T0 + 10_000)
    const editA = await a.router.handle({
      method: 'PUT',
      path: `/api/notes/items/${noteId}`,
      body: { title: 'Sprint plan', markdown: 'Laptop edits', baseUpdatedAt },
    })
    expect(editA.status).toBe(200)

    b.setNow(T0 + 20_000)
    const editB = await b.router.handle({
      method: 'PUT',
      path: `/api/notes/items/${noteId}`,
      body: { title: 'Sprint plan', markdown: 'Phone edits', baseUpdatedAt },
    })
    expect(editB.status).toBe(200)

    const envA = await a.engine.exportSyncEnvelopes()
    const envB = await b.engine.exportSyncEnvelopes()
    await a.engine.mergeEvents(envB)
    await b.engine.mergeEvents(envA)

    const notesA = await a.router.handle({ method: 'GET', path: `/api/notes?day=${DAY}` })
    const notesB = await b.router.handle({ method: 'GET', path: `/api/notes?day=${DAY}` })
    expect(notesA.body.notes).toEqual(notesB.body.notes)

    const winner = notesA.body.notes.find((note: { id: string }) => note.id === noteId)
    const conflict = notesA.body.notes.find((note: { title: string }) =>
      note.title.includes('(sync conflict)'),
    )
    expect(winner?.markdown).toBe('Phone edits')
    expect(conflict).toBeDefined()
    expect(conflict?.title).toBe('Sprint plan (sync conflict)')
    expect(conflict?.markdown).toBe('Laptop edits')
  })

  it('syncs folded checkbox ticks via note_written with no new event type', async () => {
    const a = await createDevice('dev-a', T0)
    const b = await createDevice('dev-b', T0)

    const created = await a.router.handle({
      method: 'POST',
      path: '/api/notes',
      body: { day: DAY, title: 'Errands', markdown: '- [ ] Buy milk\n- [ ] Call Sam' },
    })
    const noteId = created.body.note.id

    a.setNow(T0 + 5000)
    const ticked = await a.router.handle({
      method: 'POST',
      path: `/api/notes/items/${noteId}/checks`,
      body: { key: checkboxKey('Buy milk', 0), checked: true },
    })
    expect(ticked.status).toBe(200)
    expect(ticked.body.markdown).toBe('- [x] Buy milk\n- [ ] Call Sam')

    const envelopes = await a.engine.exportSyncEnvelopes()
    expect(envelopes.map((env) => env.kind)).toEqual(['note.created', 'note.written'])
    expect(parseHlc(envelopes[1]!.hlc!)).not.toBeNull()

    await b.engine.mergeEvents(envelopes)
    const remoteNote = await b.router.handle({
      method: 'GET',
      path: `/api/notes/items/${noteId}`,
    })
    expect(remoteNote.body.markdown).toBe('- [x] Buy milk\n- [ ] Call Sam')
    expect(remoteNote.body.checks).toEqual({})
  })

  it('accepts offline writes targeting a sealed day and flags them in the Activity Log', async () => {
    const laptop = await createDevice('laptop', Date.parse('2026-12-23T01:00:00.000Z'))
    const phone = await createDevice('phone', Date.parse('2026-12-22T23:55:00.000Z'))

    // Laptop creates a habit on DAY, then seals DAY after midnight
    const habit = await laptop.router.handle({
      method: 'POST',
      path: '/api/habits',
      body: { title: 'Stretch' },
    })
    const habitId = habit.body.id
    await laptop.router.handle({ method: 'POST', path: `/api/day/${DAY}/seal` })

    // Phone syncs the habit before the seal happened, then ticks DAY offline with a post-seal clock
    const habitOnly = (await laptop.engine.exportSyncEnvelopes()).filter(
      (env) => env.kind === 'habit.created',
    )
    await phone.engine.mergeEvents(habitOnly)
    phone.setNow(Date.parse('2026-12-23T01:05:00.000Z'))
    // Manually emit an offline event envelope targeting the already-sealed DAY
    const lateTick: SyncEnvelope = {
      id: makeId(Date.parse('2026-12-23T01:05:00.000Z')),
      ts: '2026-12-23T01:05:00.000Z',
      kind: 'habit.ticked',
      payload: JSON.stringify({ dayKey: DAY, habitId, day: DAY }),
      schema: 1,
      hlc: formatHlc({
        physicalMs: Date.parse('2026-12-23T01:05:00.000Z'),
        counter: 0,
        nodeId: 'phone',
      }),
      deviceId: 'phone',
      originSeq: 2,
    }

    const merged = await laptop.engine.mergeEvents([lateTick])
    expect(merged.merged).toBe(1)

    const log = await laptop.router.handle({ method: 'GET', path: `/api/day/${DAY}/log` })
    const tick = log.body.entries.find(
      (entry: { type: string }) => entry.type === 'habit_ticked',
    )
    expect(tick).toBeDefined()
    expect(tick.postSeal).toBe(true)
    expect(tick.sentence).toMatch(/after seal/i)
  })

  it('keeps single-device .zip archive export/import parity intact', async () => {
    const a = await createDevice('dev-a', T0)
    await a.router.handle({
      method: 'POST',
      path: '/api/blocks',
      body: { day: DAY, startMin: 540, endMin: 600, title: 'Archived block' },
    })

    const snap = await a.engine.snapshot()
    const zipBytes = await buildArchive({
      events: snap.events,
      stateBytes: snap.bytes,
      exportedAt: new Date(T0),
    })
    const parsed = await readArchive(zipBytes)
    expect(parsed.events.length).toBe(snap.events.length)

    const b = await createDevice('dev-b', T0)
    const imported = await b.router.handle({
      method: 'POST',
      path: '/api/import',
      body: { events: parsed.eventsBytes, state: parsed.stateBytes },
    })
    expect(imported.status).toBe(200)
    const dayB = await b.router.handle({ method: 'GET', path: `/api/day/${DAY}` })
    expect(dayB.body.blocks.map((block: { title: string }) => block.title)).toEqual([
      'Archived block',
    ])
  })
})
