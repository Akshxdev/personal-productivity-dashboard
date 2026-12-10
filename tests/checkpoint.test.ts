import { afterEach, describe, expect, it } from 'vitest'
import { SUPPORTED_SCHEMA } from '../core/events'
import { CorruptCheckpointError } from '../engine/errors'
import { WRITE_LOCK } from '../engine/engine'
import type { EventRow } from '../core/events'
import type { Checkpoint, LockManagerLike } from '../engine/ports'
import { MemoryJournal, createStore, type MemoryStore } from './support/memory-journal'
import {
  boot,
  closeEngines,
  corruptIndexKey,
  editCheckpoint,
  locks,
  makeId,
  makeInput,
  seedCheckpoint,
  FIXED_NOW,
} from './support/harness'

/**
 * A checkpoint is an optimisation, so every doubtful one is thrown away and
 * rebuilt from the log. These tests break a checkpoint in each way boot must
 * notice, and prove that the tab never serves it and never goes read-only for a
 * checkpoint's own fault.
 */

afterEach(closeEngines)

async function expectRebuilt(
  store: MemoryStore,
  expectedHash: string,
  count: number,
) {
  const engine = await boot(store)
  expect(engine.report.recoveredFromCorruption).toBe(true)
  expect(engine.report.readOnly).toBe(false)
  expect(engine.projectionCount()).toBe(count)
  expect(await engine.projectionHash()).toBe(expectedHash)
  // A refused checkpoint is removed, not left to be re-read next boot.
  expect(store.checkpoint).toBeNull()
  return engine
}

describe('checkpoint: a doubtful checkpoint is rebuilt, never trusted', () => {
  it('a checkpoint holding a newer schema boots read-only at the supported prefix', async () => {
    const store = createStore()
    const { bytes } = await seedCheckpoint(store, 5)
    // A newer tab wrote an event this build cannot read, and checkpointed it:
    // the log holds it too, so replaying from seq 0 stops exactly there.
    const newer = {
      seq: 6,
      id: makeId(FIXED_NOW),
      ts: '2026-12-10T09:00:00.000Z',
      kind: 'block.created',
      payload: JSON.stringify({ dayKey: '2026-12-10' }),
      schema: SUPPORTED_SCHEMA + 1,
    }
    await new MemoryJournal(store).append([newer], 'strict')
    store.checkpoint = {
      lastSeq: 6,
      bytes: await editCheckpoint(bytes, (db) => {
        db.run(
          'INSERT INTO events (seq, id, ts, kind, payload, schema) VALUES (?, ?, ?, ?, ?, ?)',
          [newer.seq, newer.id, newer.ts, newer.kind, newer.payload, newer.schema],
        )
      }),
    }

    const reopened = await boot(store)
    expect(reopened.readOnly).toBe(true)
    expect(reopened.report.recoveredFromCorruption).toBe(true)
    expect(reopened.report.readOnlyReason).toMatch(/schema/i)
    // The supported prefix is served; the unreadable event is not applied.
    expect(reopened.projectionCount()).toBe(5)
    expect(reopened.lastSeq).toBe(5)
    await expect(reopened.append(makeInput(9))).rejects.toThrow(/read-only/i)
  })

  it('a checkpoint missing a projection table is rebuilt from seq 0', async () => {
    const store = createStore()
    const { hash, bytes } = await seedCheckpoint(store, 6)
    store.checkpoint = {
      lastSeq: 6,
      bytes: await editCheckpoint(bytes, (db) => db.run('DROP TABLE habits')),
    }

    const engine = await expectRebuilt(store, hash, 6)
    expect(engine.report.warnings.join(' ')).toMatch(/missing table habits/)
  })

  it('a checkpoint with the wrong view_schema is rebuilt from seq 0', async () => {
    const store = createStore()
    const { hash, bytes } = await seedCheckpoint(store, 6)
    store.checkpoint = {
      lastSeq: 6,
      bytes: await editCheckpoint(bytes, (db) =>
        db.run("UPDATE meta SET value = '1' WHERE key = 'view_schema'"),
      ),
    }

    const engine = await expectRebuilt(store, hash, 6)
    expect(engine.report.warnings.join(' ')).toMatch(/view schema 1 is not 3/)
  })

  it('a checkpoint whose seqs do not start at 1 is rebuilt from seq 0', async () => {
    const store = createStore()
    const { hash, bytes } = await seedCheckpoint(store, 6)
    // Rows at seq 0 and 2: count (2) and max (2) still agree with the claimed
    // lastSeq, so only the min(seq) === 1 rule can catch it.
    store.checkpoint = {
      lastSeq: 2,
      bytes: await editCheckpoint(bytes, (db) => {
        db.run('CREATE TABLE kept AS SELECT * FROM events WHERE seq <= 2')
        db.run('DELETE FROM events')
        db.run(
          'INSERT INTO events SELECT seq - 1, id, ts, kind, payload, schema FROM kept WHERE seq = 1',
        )
        db.run(
          'INSERT INTO events SELECT 2, id, ts, kind, payload, schema FROM kept WHERE seq = 2',
        )
        db.run('DROP TABLE kept')
      }),
    }

    const engine = await expectRebuilt(store, hash, 6)
    expect(engine.report.warnings.join(' ')).toMatch(/starts at seq 0/)
  })

  it('a checkpoint whose id at lastSeq disagrees with the journal is rebuilt', async () => {
    const store = createStore()
    const { hash, bytes } = await seedCheckpoint(store, 6)
    store.checkpoint = {
      lastSeq: 6,
      bytes: await editCheckpoint(bytes, (db) => {
        db.run('UPDATE events SET id = ? WHERE seq = 6', ['019b0e60-0000-7000-8000-000000000000'])
      }),
    }

    const engine = await expectRebuilt(store, hash, 6)
    expect(engine.report.warnings.join(' ')).toMatch(/id at seq 6 does not match/)
  })

  it('a checkpoint whose index disagrees with its table is rebuilt from seq 0', async () => {
    const store = createStore()
    const { hash, bytes } = await seedCheckpoint(store, 12)
    const corrupt = await corruptIndexKey(bytes)

    // quick_check never compares index entries with table rows, so it calls
    // this file healthy. integrity_check is what boot needs.
    expect(corrupt.quickCheckOk).toBe(true)
    expect(corrupt.integrityCheckOk).toBe(false)

    store.checkpoint = { lastSeq: 12, bytes: corrupt.bytes }
    const engine = await expectRebuilt(store, hash, 12)
    expect(engine.report.warnings.join(' ')).toMatch(/integrity_check/i)
  })

  it('a checkpoint ahead of the journal is rebuilt from seq 0', async () => {
    const store = createStore()
    const { hash, bytes } = await seedCheckpoint(store, 4)
    store.checkpoint = { lastSeq: 999, bytes }

    const engine = await expectRebuilt(store, hash, 4)
    expect(engine.report.warnings.join(' ')).toMatch(/ahead of the journal/)
  })

  it('a checkpoint whose tail cannot be read is discarded, not a fatal boot', async () => {
    class TailFailingJournal extends MemoryJournal {
      constructor(
        source: MemoryStore,
        private readonly failAt: number,
      ) {
        super(source)
      }

      override async readAfter(seq: number): Promise<EventRow[]> {
        if (seq === this.failAt) throw new Error('IndexedDB read failed')
        return super.readAfter(seq)
      }
    }

    const store = createStore()
    await seedCheckpoint(store, 5)
    const writer = await boot(store, { checkpointEveryWrites: 100_000 })
    for (let index = 5; index < 8; index += 1) await writer.append(makeInput(index))
    const expected = await writer.projectionHash()
    writer.close()
    expect(store.checkpoint!.lastSeq).toBe(5)

    const journal = new TailFailingJournal(store, 5)
    const engine = await boot(store, { journal })
    expect(engine.report.recoveredFromCorruption).toBe(true)
    expect(engine.report.readOnly).toBe(false)
    expect(engine.projectionCount()).toBe(8)
    expect(await engine.projectionHash()).toBe(expected)
    expect(store.checkpoint).toBeNull()
    expect(engine.report.warnings.join(' ')).toMatch(
      /could not read the journal after seq 5/,
    )
  })

  it('a stored checkpoint that cannot be decoded is reported and deleted under the lock', async () => {
    const store = createStore()
    await seedCheckpoint(store, 4)

    const operations: string[] = []
    const trackingLocks: LockManagerLike = {
      async request<T>(
        name: string,
        options: { mode: 'exclusive' },
        callback: () => Promise<T>,
      ): Promise<T> {
        operations.push(`enter:${name}`)
        try {
          return await locks.request(name, options, callback)
        } finally {
          operations.push(`exit:${name}`)
        }
      },
    }

    class UndecodableJournal extends MemoryJournal {
      override async loadCheckpoint(): Promise<Checkpoint | null> {
        throw new CorruptCheckpointError('stored value is a string')
      }
    }

    const journal = new UndecodableJournal(store)
    const remove = journal.deleteCheckpoint.bind(journal)
    journal.deleteCheckpoint = async () => {
      operations.push('delete-checkpoint')
      await remove()
    }

    const engine = await boot(store, { journal, locks: trackingLocks })
    expect(engine.report.recoveredFromCorruption).toBe(true)
    expect(engine.report.warnings.join(' ')).toMatch(/corrupt checkpoint/i)
    expect(await engine.count()).toBe(4)
    expect(engine.projectionCount()).toBe(4)
    expect(store.checkpoint).toBeNull()

    const entered = operations.indexOf(`enter:${WRITE_LOCK}`)
    const deleted = operations.indexOf('delete-checkpoint')
    const exited = operations.indexOf(`exit:${WRITE_LOCK}`)
    expect(entered).toBeGreaterThanOrEqual(0)
    expect(deleted).toBeGreaterThan(entered)
    expect(exited).toBeGreaterThan(deleted)
  })

  it('a checkpoint another tab replaced while boot read it is not deleted', async () => {
    const store = createStore()
    const { hash } = await seedCheckpoint(store, 4)

    class RacingJournal extends MemoryJournal {
      private reads = 0

      override async loadCheckpoint(): Promise<Checkpoint | null> {
        this.reads += 1
        // The first read is a torn checkpoint; the re-read under the lock shows
        // the good one another tab has just written.
        if (this.reads === 1) throw new CorruptCheckpointError('torn write')
        return super.loadCheckpoint()
      }
    }

    const journal = new RacingJournal(store)
    const engine = await boot(store, { journal })

    expect(engine.report.recoveredFromCorruption).toBe(true)
    expect(engine.projectionCount()).toBe(4)
    expect(await engine.projectionHash()).toBe(hash)
    // The checkpoint was not ours to throw away.
    expect(store.checkpoint).not.toBeNull()
    expect(store.checkpoint!.lastSeq).toBe(4)
    expect(store.checkpointDeletes).toBe(0)
  })
})
