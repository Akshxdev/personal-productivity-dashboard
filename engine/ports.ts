import type { EventRow } from '../core/events'

/**
 * The seams between the engine and the browser. They exist so the engine can
 * be driven by a test in Node (which has Web Locks and BroadcastChannel but no
 * IndexedDB) and so the worker owns every browser API in one file.
 */

export interface Checkpoint {
  readonly lastSeq: number
  readonly bytes: Uint8Array
}

/**
 * `strict` is used for one user action: the write is acknowledged only after
 * IndexedDB has committed it. `relaxed` is used only by bulk import, where a
 * crash re-runs the whole import rather than showing half of it.
 */
export type Durability = 'strict' | 'relaxed'

/**
 * The journal is the record: one row per Event, appended and never updated.
 * `append` resolves only once the row is committed, which is what lets the
 * engine acknowledge a write.
 */
export interface Journal {
  append(rows: readonly EventRow[], durability: Durability): Promise<void>
  /**
   * Replace the whole journal in one committed step: clear the events and the
   * checkpoint, then add `rows`. A failure leaves the previous record intact;
   * a reader sees either the old generation or the new one, never a mix.
   */
  replaceAll(rows: readonly EventRow[], durability: Durability): Promise<void>
  readAfter(seq: number): Promise<EventRow[]>
  lastSeq(): Promise<number>
  count(): Promise<number>
  /** The event id stored at `seq`, or null when the journal has no such row. */
  idAt(seq: number): Promise<string | null>
  /**
   * The stored checkpoint, or null when there is none. Throws
   * `CorruptCheckpointError` when a value is stored but is not a checkpoint:
   * "none" and "broken" must not look the same to boot.
   */
  loadCheckpoint(): Promise<Checkpoint | null>
  saveCheckpoint(checkpoint: Checkpoint): Promise<void>
  deleteCheckpoint(): Promise<void>
  /**
   * Replace the whole record — every event and the checkpoint — with `rows`, in
   * one atomic step. Import uses this instead of `wipe()` followed by
   * `append()`: two commits are two chances to leave the record empty or half
   * replaced, and an import that fails must leave what it was replacing.
   */
  replaceAll(rows: readonly EventRow[], durability: Durability): Promise<void>
  wipe(): Promise<void>
  close(): void
}

/** The part of `navigator.locks` the engine uses: one exclusive named lock. */
export interface LockManagerLike {
  request<T>(
    name: string,
    options: { mode: 'exclusive' },
    callback: () => Promise<T>,
  ): Promise<T>
}

/** The part of `BroadcastChannel` the engine uses. */
export interface ChannelLike {
  postMessage(message: unknown): void
  close(): void
}

export type ChannelFactory = (name: string) => ChannelLike
export type Clock = () => number
export type IdFactory = (timestampMs: number) => string
