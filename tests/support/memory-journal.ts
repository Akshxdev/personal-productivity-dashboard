import type { EventRow } from '../../core/events'
import type { Checkpoint, Durability, Journal } from '../../engine/ports'

/**
 * A stand-in for `IdbJournal` in Node, which has Web Locks and
 * BroadcastChannel but no IndexedDB. It keeps the two properties the engine
 * depends on and that the IndexedDB store enforces:
 *
 * - a row is stored only when the commit resolves, and a commit is one atomic
 *   step (all rows or none);
 * - a duplicate id or a duplicate seq is a ConstraintError, never an overwrite.
 *
 * Row copy on write/read mimics IndexedDB's structured clone: a caller cannot
 * mutate a committed row afterwards.
 */
export interface MemoryStore {
  readonly bySeq: Map<number, EventRow>
  readonly byId: Map<string, number>
  checkpoint: Checkpoint | null
  /** Total rows committed, for sanity checks in tests. */
  appendedRows: number
  /** The durability each append asked for, in call order. */
  readonly durabilities: Durability[]
  /** How often the checkpoint was read, written and deleted. */
  checkpointLoads: number
  checkpointSaves: number
  checkpointDeletes: number
}

export function createStore(): MemoryStore {
  return {
    bySeq: new Map(),
    byId: new Map(),
    checkpoint: null,
    appendedRows: 0,
    durabilities: [],
    checkpointLoads: 0,
    checkpointSaves: 0,
    checkpointDeletes: 0,
  }
}

/** Rows ordered by seq: the journal's own order. */
export function rowsInOrder(store: MemoryStore): EventRow[] {
  return [...store.bySeq.values()].sort((left, right) => left.seq - right.seq)
}

/** Yield a microtask so two engines can interleave inside a committed step. */
function yieldOnce(): Promise<void> {
  return Promise.resolve()
}

export class MemoryJournal implements Journal {
  constructor(private readonly store: MemoryStore) {}

  async append(rows: readonly EventRow[], durability: Durability): Promise<void> {
    if (rows.length === 0) return
    await yieldOnce()
    this.store.durabilities.push(durability)
    for (const row of rows) {
      if (this.store.byId.has(row.id)) {
        throw new Error(`ConstraintError: duplicate event id ${row.id}`)
      }
      if (this.store.bySeq.has(row.seq)) {
        throw new Error(`ConstraintError: duplicate event seq ${row.seq}`)
      }
    }
    // Commit is one step: validation above, then every row lands.
    for (const row of rows) {
      this.store.bySeq.set(row.seq, { ...row })
      this.store.byId.set(row.id, row.seq)
    }
    this.store.appendedRows += rows.length
  }

  async replaceAll(
    rows: readonly EventRow[],
    durability: Durability,
  ): Promise<void> {
    await yieldOnce()
    // Commit is one step: check every row first, then swap the generation.
    const nextBySeq = new Map<number, EventRow>()
    const nextById = new Map<string, number>()
    for (const row of rows) {
      if (nextById.has(row.id)) {
        throw new Error(`ConstraintError: duplicate event id ${row.id}`)
      }
      if (nextBySeq.has(row.seq)) {
        throw new Error(`ConstraintError: duplicate event seq ${row.seq}`)
      }
      nextBySeq.set(row.seq, { ...row })
      nextById.set(row.id, row.seq)
    }
    this.store.durabilities.push(durability)
    this.store.bySeq.clear()
    this.store.byId.clear()
    for (const [seq, row] of nextBySeq) this.store.bySeq.set(seq, row)
    for (const [id, seq] of nextById) this.store.byId.set(id, seq)
    this.store.checkpoint = null
    this.store.appendedRows = rows.length
  }

  async readAfter(seq: number): Promise<EventRow[]> {
    await yieldOnce()
    return rowsInOrder(this.store)
      .filter((row) => row.seq > seq)
      .map((row) => ({ ...row }))
  }

  async lastSeq(): Promise<number> {
    await yieldOnce()
    let max = 0
    for (const seq of this.store.bySeq.keys()) if (seq > max) max = seq
    return max
  }

  async count(): Promise<number> {
    await yieldOnce()
    return this.store.bySeq.size
  }

  async idAt(seq: number): Promise<string | null> {
    await yieldOnce()
    return this.store.bySeq.get(seq)?.id ?? null
  }

  async loadCheckpoint(): Promise<Checkpoint | null> {
    await yieldOnce()
    this.store.checkpointLoads += 1
    if (!this.store.checkpoint) return null
    return {
      lastSeq: this.store.checkpoint.lastSeq,
      bytes: new Uint8Array(this.store.checkpoint.bytes),
    }
  }

  async saveCheckpoint(checkpoint: Checkpoint): Promise<void> {
    await yieldOnce()
    this.store.checkpointSaves += 1
    this.store.checkpoint = {
      lastSeq: checkpoint.lastSeq,
      bytes: new Uint8Array(checkpoint.bytes),
    }
  }

  async deleteCheckpoint(): Promise<void> {
    await yieldOnce()
    this.store.checkpointDeletes += 1
    this.store.checkpoint = null
  }

  /**
   * Replace the record in one step, the way one IndexedDB transaction does:
   * the new rows are proved first, then the store is replaced. A refusal leaves
   * the previous record exactly as it was.
   */
  async replaceAll(rows: readonly EventRow[], durability: Durability): Promise<void> {
    await yieldOnce()
    this.store.durabilities.push(durability)
    const byId = new Map<string, number>()
    const bySeq = new Map<number, EventRow>()
    for (const row of rows) {
      if (byId.has(row.id)) {
        throw new Error(`ConstraintError: duplicate event id ${row.id}`)
      }
      if (bySeq.has(row.seq)) {
        throw new Error(`ConstraintError: duplicate event seq ${row.seq}`)
      }
      byId.set(row.id, row.seq)
      bySeq.set(row.seq, { ...row })
    }
    this.store.bySeq.clear()
    this.store.byId.clear()
    this.store.checkpoint = null
    this.store.appendedRows = rows.length
    for (const [id, seq] of byId) this.store.byId.set(id, seq)
    for (const [seq, row] of bySeq) this.store.bySeq.set(seq, row)
  }

  async wipe(): Promise<void> {
    await yieldOnce()
    this.store.bySeq.clear()
    this.store.byId.clear()
    this.store.checkpoint = null
    this.store.appendedRows = 0
    this.store.durabilities.length = 0
  }

  close(): void {
    // Nothing to release.
  }
}
