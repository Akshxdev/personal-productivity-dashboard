import type { EventRow } from '../core/events'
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

function requested<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () =>
      reject(request.error ?? new Error('IndexedDB request failed'))
  })
}

function finished(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onabort = () =>
      reject(transaction.error ?? new Error('IndexedDB transaction aborted'))
    transaction.onerror = () =>
      reject(transaction.error ?? new Error('IndexedDB transaction failed'))
  })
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
    const done = finished(transaction)
    try {
      const store = transaction.objectStore(EVENTS_STORE)
      for (const row of rows) store.add(row)
    } catch (error) {
      try {
        transaction.abort()
      } catch {
        // Already finished; the original error is the useful one.
      }
      await done.catch(() => undefined)
      throw error
    }
    await done
  }

  async readAfter(seq: number): Promise<EventRow[]> {
    const transaction = this.db.transaction([EVENTS_STORE], 'readonly')
    const done = finished(transaction)
    const index = transaction.objectStore(EVENTS_STORE).index(BY_SEQ)
    const rows = (await requested(
      index.getAll(IDBKeyRange.lowerBound(seq, true)),
    )) as EventRow[]
    await done
    return rows
  }

  async lastSeq(): Promise<number> {
    const transaction = this.db.transaction([EVENTS_STORE], 'readonly')
    const done = finished(transaction)
    const index = transaction.objectStore(EVENTS_STORE).index(BY_SEQ)
    const cursor = await requested(index.openKeyCursor(null, 'prev'))
    await done
    if (cursor === null) return 0
    return typeof cursor.key === 'number' ? cursor.key : Number(cursor.key)
  }

  async count(): Promise<number> {
    const transaction = this.db.transaction([EVENTS_STORE], 'readonly')
    const done = finished(transaction)
    const total = await requested(transaction.objectStore(EVENTS_STORE).count())
    await done
    return total
  }

  async loadCheckpoint(): Promise<Checkpoint | null> {
    const transaction = this.db.transaction([CHECKPOINTS_STORE], 'readonly')
    const done = finished(transaction)
    const stored = (await requested(
      transaction.objectStore(CHECKPOINTS_STORE).get(CHECKPOINT_KEY),
    )) as StoredCheckpoint | undefined
    await done
    if (!stored) return null
    if (
      !Number.isInteger(stored.lastSeq) ||
      !(stored.bytes instanceof Uint8Array)
    ) {
      return null
    }
    return { lastSeq: stored.lastSeq, bytes: stored.bytes }
  }

  /**
   * A checkpoint is an optimisation, not a fact. It is written in one
   * transaction so a reader sees the previous checkpoint or the new one, never
   * a mix; a torn file is caught by `PRAGMA quick_check` on the next boot.
   */
  async saveCheckpoint(checkpoint: Checkpoint): Promise<void> {
    const transaction = this.db.transaction([CHECKPOINTS_STORE], 'readwrite', {
      durability: 'relaxed',
    })
    const done = finished(transaction)
    const stored: StoredCheckpoint = {
      lastSeq: checkpoint.lastSeq,
      bytes: checkpoint.bytes,
    }
    transaction.objectStore(CHECKPOINTS_STORE).put(stored, CHECKPOINT_KEY)
    await done
  }

  async deleteCheckpoint(): Promise<void> {
    const transaction = this.db.transaction([CHECKPOINTS_STORE], 'readwrite', {
      durability: 'strict',
    })
    const done = finished(transaction)
    transaction.objectStore(CHECKPOINTS_STORE).delete(CHECKPOINT_KEY)
    await done
  }

  /** Wipe all local data: both stores in one transaction. */
  async wipe(): Promise<void> {
    const transaction = this.db.transaction(
      [EVENTS_STORE, CHECKPOINTS_STORE],
      'readwrite',
      { durability: 'strict' },
    )
    const done = finished(transaction)
    transaction.objectStore(EVENTS_STORE).clear()
    transaction.objectStore(CHECKPOINTS_STORE).clear()
    await done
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
