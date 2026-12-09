import { afterEach, describe, expect, it } from 'vitest'
import { SUPPORTED_SCHEMA } from '../core/events'
import type { EventRow } from '../core/events'
import { WRITE_LOCK } from '../engine/engine'
import type { ChannelLike, LockManagerLike } from '../engine/ports'
import { MemoryJournal, createStore, type MemoryStore } from './support/memory-journal'
import {
  boot,
  closeEngines,
  locks,
  makeInput,
  seedCheckpoint,
  sleep,
} from './support/harness'

/**
 * The races: another tab closing, wiping or replacing the log while this one is
 * waiting for the write lock, and a caller mutating an event after validation.
 * Every one of them must end with the log intact and this tab's view rebuilt,
 * not spliced.
 */

afterEach(closeEngines)

function storeMaxSeq(store: MemoryStore): number {
  let max = 0
  for (const seq of store.bySeq.keys()) if (seq > max) max = seq
  return max
}

function holdWriteLock(): { release: () => void; released: Promise<void> } {
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const released = locks.request(WRITE_LOCK, { mode: 'exclusive' }, async () => {
    await held
  })
  return { release, released }
}

describe('engine: writes, closes and wipes that race the lock', () => {
  it('a write waiting for the lock stops when the engine closes', async () => {
    const store = createStore()
    const engine = await boot(store)
    const { release, released } = holdWriteLock()

    const pending = engine.append(makeInput(0))
    // Attach the rejection handler before the write can run.
    const outcome = pending.then(
      () => 'resolved',
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    )

    engine.close()
    release()
    await released

    expect(await outcome).toMatch(/engine is closed/i)
    expect(store.bySeq.size).toBe(0)
  })

  it('a caller cannot change an event while the write waits for the lock', async () => {
    const store = createStore()
    const engine = await boot(store)
    const input = makeInput(0)
    const { release, released } = holdWriteLock()

    const outcome = engine.append(input).then(
      () => 'written',
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    )

    // The input was validated and copied before the lock was requested; a
    // caller can still mutate the object while the write waits.
    ;(input as { schema?: number }).schema = SUPPORTED_SCHEMA + 1

    release()
    await released

    expect(await outcome).toBe('written')
    expect(store.bySeq.get(1)?.schema).toBe(SUPPORTED_SCHEMA)
    expect(engine.readOnly).toBe(false)
    expect(await engine.maxSeq()).toBe(1)
  })

  it('a tab rebuilds its view when another tab wipes and rewrites the log', async () => {
    const store = createStore()
    const a = await boot(store)
    for (let index = 0; index < 5; index += 1) await a.append(makeInput(index))
    const firstId = store.bySeq.get(1)!.id

    const b = await boot(store)
    await b.wipe()
    for (let index = 0; index < 10; index += 1) await b.append(makeInput(100 + index))
    expect(store.bySeq.size).toBe(10)
    expect(store.bySeq.get(1)!.id).not.toBe(firstId)

    const result = await a.append(makeInput(200))
    expect(result.lastSeq).toBe(11)
    expect(store.bySeq.size).toBe(11)
    expect([...store.bySeq.keys()].sort((left, right) => left - right)).toEqual(
      Array.from({ length: 11 }, (_, index) => index + 1),
    )
    expect(a.projectionCount()).toBe(11)

    // The view is the new log, not the old rows with the new ones spliced on.
    const fresh = await boot(store)
    expect(await a.projectionHash()).toBe(await fresh.projectionHash())
  })

  it('a stale tab does not checkpoint spliced history over a newer log', async () => {
    const store = createStore()
    const a = await boot(store)
    for (let index = 0; index < 6; index += 1) await a.append(makeInput(index))

    const b = await boot(store)
    await b.wipe()
    for (let index = 0; index < 12; index += 1) await b.append(makeInput(100 + index))

    // The checkpoint must be built from the log that exists now, not from this
    // tab's old rows plus whatever seqs the journal has since.
    expect(await a.checkpoint()).toBe(true)
    expect(store.checkpoint!.lastSeq).toBe(12)
    const fromCheckpoint = await boot(store)
    const checkpointHash = await fromCheckpoint.projectionHash()

    store.checkpoint = null
    const replayed = await boot(store)
    expect(checkpointHash).toBe(await replayed.projectionHash())
    expect(await a.projectionHash()).toBe(checkpointHash)
  })

  it('a short tail never leaves the tab writable', async () => {
    class ShortTailJournal extends MemoryJournal {
      override async readAfter(seq: number): Promise<EventRow[]> {
        const rows = await super.readAfter(seq)
        // The journal claims more rows than it hands over.
        return rows.length > 0 ? rows.slice(0, -1) : rows
      }
    }

    const store = createStore()
    await seedCheckpoint(store, 3)
    const writer = await boot(store, { checkpointEveryWrites: 100_000 })
    await writer.append(makeInput(3))
    await writer.append(makeInput(4))
    writer.close()
    expect(store.checkpoint!.lastSeq).toBe(3)
    expect(store.bySeq.size).toBe(5)

    const engine = await boot(store, { journal: new ShortTailJournal(store) })
    expect(engine.readOnly).toBe(true)
    expect(engine.report.readOnlyReason).toMatch(/stops early/i)
    expect(engine.projectionCount()).toBe(4)
    expect(store.bySeq.size).toBe(5)
    await expect(engine.append(makeInput(5))).rejects.toThrow(/read-only/i)
    expect(store.bySeq.size).toBe(5)
  })

  it('a completed checkpoint clears the idle timer', async () => {
    const store = createStore()
    const engine = await boot(store, { checkpointIdleMs: 60 })
    await engine.append(makeInput(0))

    expect(await engine.checkpoint()).toBe(true)
    const loads = store.checkpointLoads

    // The idle timer that was armed by the write must be gone; nothing needs
    // checking again a minute later.
    await sleep(150)
    expect(store.checkpointLoads).toBe(loads)
  })

  it('a checkpoint that is already covered does not re-ask on every later write', async () => {
    const store = createStore()
    let releases = 0
    const racingLocks: LockManagerLike = {
      async request<T>(
        name: string,
        options: { mode: 'exclusive' },
        callback: () => Promise<T>,
      ): Promise<T> {
        const result = await locks.request(name, options, callback)
        if (name === WRITE_LOCK) {
          releases += 1
          if (releases === 2) {
            // Another tab saves a checkpoint of the same content the instant
            // this tab releases the write lock.
            store.checkpoint = {
              lastSeq: storeMaxSeq(store),
              bytes: new Uint8Array(0),
            }
          }
        }
        return result
      },
    }

    const engine = await boot(store, {
      locks: racingLocks,
      checkpointEveryWrites: 2,
    })
    await engine.append(makeInput(0))
    await engine.append(makeInput(1))

    // The checkpoint this write wanted is already there, so nothing was
    // written; the dirty counter has to be cleared rather than left over.
    const loads = store.checkpointLoads
    await engine.append(makeInput(2))
    expect(store.checkpointLoads).toBe(loads)
  })

  it('a closed BroadcastChannel does not fail an acknowledged write', async () => {
    const store = createStore()
    const closedChannel: ChannelLike = {
      postMessage() {
        throw new Error('InvalidStateError: the channel is closed')
      },
      close() {},
    }
    const engine = await boot(store, { channel: () => closedChannel })

    const result = await engine.append(makeInput(0))
    expect(result.lastSeq).toBe(1)
    expect(store.bySeq.size).toBe(1)
    expect(engine.readOnly).toBe(false)
  })
})
