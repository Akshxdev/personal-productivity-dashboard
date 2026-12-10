import type { EventRow } from '../core/events'
import { CorruptCheckpointError } from './errors'
import { requested, runTransaction } from './idb-transaction'
import type { Checkpoint, Durability, Journal } from './ports'

export const DB_NAME = 'ppd'
export const DB_VERSION = 1
export const EVENTS_STORE = 'events'
export const CHECKPOINTS_STORE = 'checkpoints'

const BY_SEQ = 'by_seq'
const CHECKPOINT_KEY = 'current'

interface StoredCheckpoint {
  lastSeq: number
  bytes: Uint8Array
}

/**
 * The journal: one IndexedDB object store, one row per Event, keyed by the
 * client UUID and indexed by `seq` uniquely. The unique index is deliberate:
 * two tabs assigning the same `seq` is a bug that must fail loudly, not an
 * update that silently replaces a fact.
 *
 * `append` resolves only when the transaction has committed. A single user
 * action uses `durability = 'strict'`; bulk import may batch 1,000 rows per
 * commit and may use `'relaxed'`.
 */
export class IdbJournal implements Journal {
  private constructor(private readonly db: IDBDatabase) {}

  /** Open (or create) the journal. Rejects when IndexedDB is unavailable. */
  static open(
    factory: IDBFactory | undefined = globalThis.indexedDB,
    name: string = DB_NAME,
  ): Promise<IdbJournal> {
    return new Promise((resolve, reject) => {
      if (!factory) {
        reject(new Error('IndexedDB is not available in this context'))
        return
      }
      const request = factory.open(name, DB_VERSION)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(EVENTS_STORE)) {
          const store = db.createObjectStore(EVENTS_STORE, { keyPath: 'id' })
          store.createIndex(BY_SEQ, 'seq', { unique: true })
        }
        if (!db.objectStoreNames.contains(CHECKPOINTS_STORE)) {
          db.createObjectStore(CHECKPOINTS_STORE)
        }
      }
      request.onsuccess = () => resolve(new IdbJournal(request.result))
      request.onerror = () =>
        reject(request.error ?? new Error('could not open IndexedDB'))
      request.onblocked = () =>
        reject(new Error('IndexedDB upgrade is blocked by another tab'))
    })
  }

  async append(rows: readonly EventRow[], durability: Durability): Promise<void> {
    if (rows.length === 0) return
    const transaction = this.db.transaction([EVENTS_STORE], 'readwrite', {
      durability,
    })
    await runTransaction(transaction, async () => {
      const store = transaction.objectStore(EVENTS_STORE)
      for (const row of rows) store.add(row)
    })
  }

  /**
   * One generation swap: both stores are cleared and the rows are added in a
   * single transaction. Nothing is reported until the commit, so a crash or a
   * failed `add` leaves the record that was there before.
   */
  async replaceAll(
    rows: readonly EventRow[],
    durability: Durability,
  ): Promise<void> {
    const transaction = this.db.transaction(
      [EVENTS_STORE, CHECKPOINTS_STORE],
      'readwrite',
      { durability },
    )
    await runTransaction(transaction, async () => {
      transaction.objectStore(EVENTS_STORE).clear()
      // A checkpoint describes the generation that is being replaced.
      transaction.objectStore(CHECKPOINTS_STORE).clear()
      const store = transaction.objectStore(EVENTS_STORE)
      for (const row of rows) store.add(row)
    })
  }

  async readAfter(seq: number): Promise<EventRow[]> {
    const transaction = this.db.transaction([EVENTS_STORE], 'readonly')
    return runTransaction(transaction, async () => {
      const index = transaction.objectStore(EVENTS_STORE).index(BY_SEQ)
      return (await requested(
        index.getAll(IDBKeyRange.lowerBound(seq, true)),
      )) as EventRow[]
    })
  }

  async lastSeq(): Promise<number> {
    const transaction = this.db.transaction([EVENTS_STORE], 'readonly')
    return runTransaction(transaction, async () => {
      const index = transaction.objectStore(EVENTS_STORE).index(BY_SEQ)
      const cursor = await requested(index.openKeyCursor(null, 'prev'))
      if (cursor === null) return 0
      return typeof cursor.key === 'number' ? cursor.key : Number(cursor.key)
    })
  }

  async count(): Promise<number> {
    const transaction = this.db.transaction([EVENTS_STORE], 'readonly')
    return runTransaction(transaction, async () =>
      requested(transaction.objectStore(EVENTS_STORE).count()),
    )
  }

  async idAt(seq: number): Promise<string | null> {
    const transaction = this.db.transaction([EVENTS_STORE], 'readonly')
    return runTransaction(transaction, async () => {
      const index = transaction.objectStore(EVENTS_STORE).index(BY_SEQ)
      const key = await requested(index.getKey(seq))
      return key === undefined ? null : String(key)
    })
  }

  async loadCheckpoint(): Promise<Checkpoint | null> {
    const transaction = this.db.transaction([CHECKPOINTS_STORE], 'readonly')
    const stored = (await runTransaction(transaction, async () =>
      requested(transaction.objectStore(CHECKPOINTS_STORE).get(CHECKPOINT_KEY)),
    )) as StoredCheckpoint | null | undefined

    if (stored === undefined) return null
    // "No checkpoint" and "a checkpoint that is not a checkpoint" must not look
    // the same, or boot would keep a broken one forever.
    if (stored === null || typeof stored !== 'object') {
      throw new CorruptCheckpointError(
        `stored value is ${stored === null ? 'null' : typeof stored}, not an object`,
      )
    }
    if (!Number.isInteger(stored.lastSeq) || stored.lastSeq < 0) {
      throw new CorruptCheckpointError(
        `lastSeq is ${JSON.stringify(stored.lastSeq)}, not a non-negative integer`,
      )
    }
    if (!(stored.bytes instanceof Uint8Array)) {
      throw new CorruptCheckpointError('bytes are not a Uint8Array')
    }
    return { lastSeq: stored.lastSeq, bytes: stored.bytes }
  }

  /**
   * A checkpoint is an optimisation, not a fact. It is written in one
   * transaction so a reader sees the previous checkpoint or the new one, never
   * a mix; a torn file is caught by boot's integrity check.
   */
  async saveCheckpoint(checkpoint: Checkpoint): Promise<void> {
    const transaction = this.db.transaction([CHECKPOINTS_STORE], 'readwrite', {
      durability: 'relaxed',
    })
    const stored: StoredCheckpoint = {
      lastSeq: checkpoint.lastSeq,
      bytes: checkpoint.bytes,
    }
    await runTransaction(transaction, async () => {
      transaction.objectStore(CHECKPOINTS_STORE).put(stored, CHECKPOINT_KEY)
    })
  }

  async deleteCheckpoint(): Promise<void> {
    const transaction = this.db.transaction([CHECKPOINTS_STORE], 'readwrite', {
      durability: 'strict',
    })
    await runTransaction(transaction, async () => {
      transaction.objectStore(CHECKPOINTS_STORE).delete(CHECKPOINT_KEY)
    })
  }

  /**
   * Replace the record in one transaction: the old rows and checkpoint go, the
   * new rows land, and IndexedDB commits all of it or none of it. A tab that
   * closes mid-import aborts the transaction, so the record it was replacing is
   * still the record.
   *
   * One transaction for the whole import rather than one per batch: a batch is
   * an atomic step only for itself, which is exactly the half-import this
   * exists to prevent. An import is rare and one commit is the price of that.
   */
  async replaceAll(rows: readonly EventRow[], durability: Durability): Promise<void> {
    const transaction = this.db.transaction(
      [EVENTS_STORE, CHECKPOINTS_STORE],
      'readwrite',
      { durability },
    )
    await runTransaction(transaction, async () => {
      transaction.objectStore(EVENTS_STORE).clear()
      transaction.objectStore(CHECKPOINTS_STORE).clear()
      const store = transaction.objectStore(EVENTS_STORE)
      for (const row of rows) store.add(row)
    })
  }

  /** Wipe all local data: both stores in one transaction. */
  async wipe(): Promise<void> {
    const transaction = this.db.transaction(
      [EVENTS_STORE, CHECKPOINTS_STORE],
      'readwrite',
      { durability: 'strict' },
    )
    await runTransaction(transaction, async () => {
      transaction.objectStore(EVENTS_STORE).clear()
      transaction.objectStore(CHECKPOINTS_STORE).clear()
    })
  }

  close(): void {
    this.db.close()
  }
}

/** Open (or create) the journal. Rejects when IndexedDB is unavailable. */
export function openJournal(
  factory: IDBFactory | undefined = globalThis.indexedDB,
  name: string = DB_NAME,
): Promise<IdbJournal> {
  return IdbJournal.open(factory, name)
}
