import { afterEach, describe, expect, it } from 'vitest'
import { SUPPORTED_SCHEMA } from '../core/events'
import type { EventInput } from '../core/events'
import { Engine } from '../engine/engine'
import { MemoryJournal, createStore, rowsInOrder } from './support/memory-journal'
import {
  FIXED_NOW,
  boot,
  closeEngines,
  makeId,
  makeInput,
} from './support/harness'

/**
 * Ticket #18: the journal, the replayed view, the checkpoint and the write
 * lock. These tests drive the real Engine over a stand-in journal, with the
 * real Web Locks implementation. See `tests/README.md` for what the stand-in
 * does and does not prove.
 */

afterEach(closeEngines)

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.floor(sorted.length / 2)]!
}

/**
 * Damage the last b-tree pages of the checkpoint while leaving the file header
 * and the schema pages intact: the file still opens, so the integrity pass is
 * what has to catch it.
 */
function corruptCheckpoint(bytes: Uint8Array): Uint8Array {
  const copy = new Uint8Array(bytes)
  const pageSize = new DataView(copy.buffer).getUint16(16)
  const size = pageSize === 1 ? 65536 : pageSize
  for (const page of [copy.length - size, copy.length - 2 * size]) {
    if (page < 3 * size) continue
    for (let index = 0; index < 64; index += 1) copy[page + index] = 0xff
  }
  if (copy.every((value, index) => value === bytes[index])) copy.fill(0xff, 16)
  return copy
}

describe('engine: journal, view, checkpoint, lock', () => {
  it('1. appends 10,000 events with correct count and maxSeq, under 2 s (median of 3)', async () => {
    const runs: number[] = []

    for (let run = 0; run < 3; run += 1) {
      const store = createStore()
      const engine = await boot(store)
      const events: EventInput[] = Array.from({ length: 10_000 }, (_, index) =>
        makeInput(index),
      )

      const started = performance.now()
      await engine.appendBulk(events)
      const elapsed = performance.now() - started
      runs.push(elapsed)

      expect(await engine.count()).toBe(10_000)
      expect(await engine.maxSeq()).toBe(10_000)
      expect(engine.lastSeq).toBe(10_000)
      expect(engine.projectionCount()).toBe(10_000)
      // Bulk import is the only relaxed path, and it commits 1,000 at a time.
      expect(store.durabilities).toHaveLength(10)
      expect(store.durabilities.every((value) => value === 'relaxed')).toBe(true)
    }

    const result = median(runs)
    console.log(
      `[#18] 10,000 events: median ${result.toFixed(0)} ms (runs: ${runs
        .map((value) => value.toFixed(0))
        .join(', ')} ms)`,
    )
    expect(result).toBeLessThan(2000)
  }, 30_000)

  it('2. survives a kill: every acknowledged id is present after restart', async () => {
    const store = createStore()
    const first = await boot(store, { checkpointEveryWrites: 60 })
    const acknowledged: string[] = []

    for (let index = 0; index < 200; index += 1) {
      const id = makeId(FIXED_NOW)
      await first.append(makeInput(index, id))
      // The ack log: recorded only after `append` resolved.
      acknowledged.push(id)
    }

    // 200 writes with a checkpoint every 60 leave a tail of 20 rows; the
    // restart must replay it on top of the checkpoint.
    expect(store.checkpoint).not.toBeNull()
    expect(store.checkpoint!.lastSeq).toBe(180)
    expect(store.bySeq.size).toBe(200)
    // Each single action asked for a strict commit before it was acknowledged.
    expect(store.durabilities).toHaveLength(200)
    expect(store.durabilities.every((value) => value === 'strict')).toBe(true)

    // Kill: no graceful flush, no extra checkpoint.
    first.close()

    const second = await boot(store)
    expect(second.report.recoveredFromCorruption).toBe(false)
    expect(second.report.lastSeq).toBe(200)
    expect(second.lastSeq).toBe(200)
    expect(second.projectionCount()).toBe(200)

    const present = new Set(rowsInOrder(store).map((row) => row.id))
    for (const id of acknowledged) expect(present.has(id)).toBe(true)
    expect(present.size).toBe(200)
  }, 30_000)

  it('3. two workers produce 500 contiguous seqs with no duplicates', async () => {
    const store = createStore()
    const left = await boot(store)
    const right = await boot(store)

    const burst = async (engine: Engine): Promise<void> => {
      for (let index = 0; index < 250; index += 1) {
        await engine.append(makeInput(index, makeId(FIXED_NOW)))
      }
    }

    await Promise.all([burst(left), burst(right)])

    const rows = rowsInOrder(store)
    expect(rows).toHaveLength(500)
    expect(rows.map((row) => row.seq)).toEqual(
      Array.from({ length: 500 }, (_, index) => index + 1),
    )
    expect(new Set(rows.map((row) => row.id)).size).toBe(500)
    expect(await left.maxSeq()).toBe(500)
    expect(await right.maxSeq()).toBe(500)
    expect(await left.count()).toBe(500)
    expect(await right.count()).toBe(500)
  }, 30_000)

  it('4. replaying the same log twice gives an identical projection hash', async () => {
    const store = createStore()
    const writer = await boot(store)
    for (let index = 0; index < 100; index += 1) await writer.append(makeInput(index))
    await writer.appendBulk(
      Array.from({ length: 400 }, (_, index) => makeInput(100 + index)),
    )
    expect(await writer.checkpoint()).toBe(true)
    const live = await writer.projectionHash()

    const one = await boot(store)
    const two = await boot(store)
    const first = await one.projectionHash()
    const second = await two.projectionHash()
    expect(first).toBe(second)
    expect(first).toBe(live)

    // Replay from seq 0 must equal the checkpointed view: a checkpoint is an
    // optimisation, never a second source of truth.
    store.checkpoint = null
    const replayed = await boot(store)
    expect(replayed.report.recoveredFromCorruption).toBe(false)
    expect(await replayed.projectionHash()).toBe(live)
  }, 30_000)

  it('5. a corrupt checkpoint is deleted and the whole log replays', async () => {
    const store = createStore()
    const writer = await boot(store, { checkpointEveryWrites: 100_000 })
    for (let index = 0; index < 300; index += 1) await writer.append(makeInput(index))
    expect(await writer.checkpoint()).toBe(true)
    const expected = await writer.projectionHash()
    expect(store.checkpoint).not.toBeNull()

    const stored = store.checkpoint!
    store.checkpoint = {
      lastSeq: stored.lastSeq,
      bytes: corruptCheckpoint(stored.bytes),
    }

    const recovered = await boot(store)
    expect(recovered.report.recoveredFromCorruption).toBe(true)
    expect(recovered.report.readOnly).toBe(false)
    expect(await recovered.count()).toBe(300)
    expect(recovered.projectionCount()).toBe(300)
    expect(await recovered.projectionHash()).toBe(expected)
    // The broken checkpoint was deleted, not reused.
    expect(store.checkpoint).toBeNull()

    // A truncated file cannot even open; the same path must recover it.
    expect(await recovered.checkpoint()).toBe(true)
    const written = store.checkpoint!
    store.checkpoint = {
      lastSeq: written.lastSeq,
      bytes: written.bytes.slice(0, 512),
    }

    const again = await boot(store)
    expect(again.report.recoveredFromCorruption).toBe(true)
    expect(again.projectionCount()).toBe(300)
    expect(await again.projectionHash()).toBe(expected)
  }, 30_000)

  it('6. an event above SUPPORTED_SCHEMA puts the worker in read-only', async () => {
    const store = createStore()
    const first = await boot(store)
    for (let index = 0; index < 3; index += 1) await first.append(makeInput(index))

    // No caller may write a schema this build does not understand.
    await expect(
      first.append({ ...makeInput(3), schema: SUPPORTED_SCHEMA + 1 }),
    ).rejects.toThrow(/newer than supported/i)

    // Simulate a tab running a newer build: its event goes straight to the
    // journal, past this build's validation.
    await new MemoryJournal(store).append(
      [
        {
          seq: 4,
          id: makeId(FIXED_NOW),
          ts: '2026-12-10T09:00:00.000Z',
          kind: 'block.created',
          payload: JSON.stringify({ dayKey: '2026-12-10' }),
          schema: SUPPORTED_SCHEMA + 1,
        },
      ],
      'strict',
    )

    const reopened = await boot(store)
    expect(reopened.readOnly).toBe(true)
    expect(reopened.report.readOnly).toBe(true)
    expect(reopened.report.readOnlyReason).toMatch(/schema/i)
    // The view keeps the events it can read and invents nothing.
    expect(reopened.projectionCount()).toBe(3)
    await expect(reopened.append(makeInput(4))).rejects.toThrow(/read-only/i)
    expect(store.bySeq.size).toBe(4)

    // A tab that is already open meets the newer event on its next write.
    await expect(first.append(makeInput(5))).rejects.toThrow(/read-only/i)
    expect(first.readOnly).toBe(true)
    expect(first.readOnlyReason).toMatch(/schema/i)
    expect(store.bySeq.size).toBe(4)
  }, 30_000)

  it('7. an idle tab checkpoints, and never writes a checkpoint it does not need', async () => {
    const store = createStore()
    const engine = await boot(store, { checkpointIdleMs: 25 })
    await engine.append(makeInput(0))
    expect(store.checkpoint).toBeNull()

    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(store.checkpoint).not.toBeNull()
    expect(store.checkpoint!.lastSeq).toBe(1)
    expect(await engine.checkpoint()).toBe(false)
  }, 30_000)
})

/**
 * Import replaces the record rather than appending to it. The engine owns that
 * swap: one lock, one journal transaction, and a staged view that is only
 * installed after the commit. These tests prove the two halves that matter —
 * a refused replacement changes nothing, and a committed one is the whole
 * record, with the view agreeing with the journal.
 */
describe('engine: replacing the whole record', () => {
  it('swaps the journal and the view together', async () => {
    const store = createStore()
    const engine = await boot(store)
    await engine.appendMany([makeInput(0), makeInput(1), makeInput(2)])
    expect(store.bySeq.size).toBe(3)

    const replacement: EventInput[] = [
      { id: '018f0000-0000-7000-8000-000000000001', kind: 'note.written', payload: { dayKey: '2026-12-10', text: 'one' } },
      { id: '018f0000-0000-7000-8000-000000000002', kind: 'note.written', payload: { dayKey: '2026-12-10', text: 'two' } },
    ]
    const written = await engine.replaceAll(replacement)

    expect(written).toEqual({ seqs: [1, 2], lastSeq: 2 })
    expect(rowsInOrder(store).map((row) => row.id)).toEqual([
      '018f0000-0000-7000-8000-000000000001',
      '018f0000-0000-7000-8000-000000000002',
    ])
    // The view is the new generation, not the old one plus two rows.
    expect(engine.projectionCount()).toBe(2)
    expect(engine.lastSeq).toBe(2)
    const reloaded = await boot(store)
    expect(reloaded.projectionCount()).toBe(2)
  })

  it('commits a replacement strictly, so an acknowledged import survives an OS crash', async () => {
    const store = createStore()
    const engine = await boot(store)
    await engine.appendMany([makeInput(0), makeInput(1)])
    const before = store.durabilities.length

    await engine.replaceAll([
      { id: '018f0000-0000-7000-8000-000000000001', kind: 'note.written', payload: { dayKey: '2026-12-10', text: 'one' } },
    ])

    // The swap is acknowledged to the person as their imported record. A
    // relaxed commit may be lost in an OS crash after that acknowledgement,
    // resurrecting the generation the import replaced, so it must be strict
    // like a single user action and like wipe — unlike the batched appendBulk
    // path, which is never acknowledged row-by-row.
    expect(store.durabilities.slice(before)).toEqual(['strict'])
  })

  it('refuses a replacement the view cannot replay, leaving the record intact', async () => {
    const store = createStore()
    const engine = await boot(store)
    await engine.appendMany([makeInput(0), makeInput(1)])
    const before = rowsInOrder(store)

    await expect(
      engine.replaceAll([
        {
          id: '018f0000-0000-7000-8000-000000000003',
          kind: 'note.written',
          // A payload with no dayKey: the row would be unreadable after the
          // commit, which is exactly what must be caught before it.
          payload: {} as unknown as EventInput['payload'],
        },
      ]),
    ).rejects.toBeInstanceOf(Error)

    expect(rowsInOrder(store)).toEqual(before)
    expect(engine.projectionCount()).toBe(2)
    expect(engine.lastSeq).toBe(2)
    // And the engine still commits: no seq was burned, no lock was left held.
    const after = await engine.appendMany([makeInput(2)])
    expect(after.lastSeq).toBe(3)
  })

  it('leaves the record intact when the journal refuses the transaction', async () => {
    const store = createStore()
    class RefusingJournal extends MemoryJournal {
      async replaceAll(): Promise<void> {
        throw new Error('QuotaExceededError: the device is full')
      }
    }
    const engine = await boot(store, {
      journal: new RefusingJournal(store) as unknown as MemoryJournal,
    })
    await engine.appendMany([makeInput(0)])
    const before = rowsInOrder(store)

    await expect(engine.replaceAll([makeInput(9)])).rejects.toThrow(/Quota/)
    expect(rowsInOrder(store)).toEqual(before)
    expect(engine.projectionCount()).toBe(1)
    expect(engine.lastSeq).toBe(1)
  })
})
