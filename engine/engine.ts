import {
  SUPPORTED_SCHEMA,
  assertEventInput,
  assertEventRow,
  eventRow,
} from '../core/events'
import type { EventInput, EventRow } from '../core/events'
import {
  assertSyncEnvelope,
  extractHlc,
  toSyncEnvelope,
} from '../core/sync-envelope'
import type { SyncEnvelope } from '../core/sync-envelope'
import {
  compareEventOrder,
  createHlc,
  formatHlc,
  parseHlc,
  receiveHlc,
  tickHlc,
} from '../core/hlc'
import type { HlcTimestamp } from '../core/hlc'
import { uuidv7 } from '../core/ids'
import { VIEW_SCHEMA_VERSION } from '../core/schema'
import { CorruptCheckpointError, EngineError, ReadOnlyError } from './errors'
import { View } from './view'
import type {
  ChannelFactory,
  ChannelLike,
  Checkpoint,
  Clock,
  Durability,
  IdFactory,
  Journal,
  LockManagerLike,
} from './ports'

export { CorruptCheckpointError, EngineError, ReadOnlyError } from './errors'

/**
 * One name for every writer in every tab. The lock is held for a single write
 * (or a single checkpoint), never for the life of the tab: a frozen tab must
 * not be able to block the others (spec v2, decision 4).
 */
export const WRITE_LOCK = 'ppd-write'
export const CHANNEL_NAME = 'ppd'

/** A checkpoint after this many writes, or after this long idle. */
export const CHECKPOINT_EVERY_WRITES = 50
export const CHECKPOINT_IDLE_MS = 60_000

/** Bulk import commits in batches of this size, never one row per commit. */
export const BULK_BATCH = 1_000

export interface BootReport {
  /** The journal's last seq: the record, not this tab's view of it. */
  readonly lastSeq: number
  readonly schema: number
  readonly readOnly: boolean
  readonly readOnlyReason: string | null
  readonly recoveredFromCorruption: boolean
  readonly warnings: readonly string[]
}

export type EngineNotice =
  | { readonly type: 'events-appended'; readonly lastSeq: number; readonly remote?: true }
  | { readonly type: 'replaced'; readonly lastSeq: number; readonly remote?: true }
  | { readonly type: 'read-only'; readonly reason: string }
  | { readonly type: 'wiped' }
  | { readonly type: 'warning'; readonly message: string }

export interface EngineOptions {
  readonly journal: Journal
  readonly locks: LockManagerLike
  readonly clock?: Clock
  readonly makeId?: IdFactory
  readonly channel?: ChannelFactory
  readonly notify?: (notice: EngineNotice) => void
  readonly checkpointEveryWrites?: number
  /** 0 disables the idle checkpoint (used by tests). */
  readonly checkpointIdleMs?: number
  /** Stable local device id used in HLC and sync envelopes (ADR 0010). */
  readonly deviceId?: string
}

export interface AppendResult {
  readonly seqs: readonly number[]
  readonly lastSeq: number
}

export interface MergeResult {
  readonly merged: number
  readonly skippedDuplicates: number
  readonly rebuilt: boolean
  readonly lastSeq: number
  readonly readOnly: boolean
  readonly hlc: HlcTimestamp
}

/**
 * A replay that could not be completed.
 *
 * `schema` means this build cannot read the event: the log is fine and a newer
 * build wrote it, so the tab goes read-only and keeps its checkpoint.
 *
 * `journal` means the record itself disagrees with what the engine expects (a
 * gap, a short read, a malformed row, a replaced log). At boot that costs the
 * checkpoint, not the journal, so the view is rebuilt from seq 0 first.
 */
interface ReplayProblem {
  readonly kind: 'schema' | 'journal'
  readonly reason: string
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function defaultId(timestampMs: number): string {
  return uuidv7(timestampMs, (bytes) => globalThis.crypto.getRandomValues(bytes))
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

/**
 * Delete a checkpoint boot has decided not to use, under the write lock, and
 * only if it is still the one that was refused. Another tab may have written a
 * good checkpoint between the failed read and the lock: deleting it would throw
 * away work that is not ours to throw away.
 */
async function discardCheckpoint(
  journal: Journal,
  locks: LockManagerLike,
  observed: Checkpoint | null,
): Promise<boolean> {
  let deleted = false
  await locks.request(WRITE_LOCK, { mode: 'exclusive' }, async () => {
    let current: Checkpoint | null = null
    let readable = true
    try {
      current = await journal.loadCheckpoint()
    } catch (error) {
      if (!(error instanceof CorruptCheckpointError)) throw error
      readable = false
    }

    if (observed === null) {
      // We could not read it before. Delete only while it is still unreadable,
      // or another tab has replaced it with something readable.
      if (!readable) {
        await journal.deleteCheckpoint()
        deleted = true
      }
      return
    }

    if (readable) {
      if (current === null) return
      if (current.lastSeq !== observed.lastSeq) return
      if (!sameBytes(current.bytes, observed.bytes)) return
    }
    // Still corrupt, or still the same bytes we refused: remove it.
    await journal.deleteCheckpoint()
    deleted = true
  })
  return deleted
}

/**
 * Everything a checkpoint has to prove before its bytes are trusted. A
 * checkpoint is an optimisation: anything doubtful is thrown away and rebuilt
 * from the log, never repaired in place and never fatal.
 */
async function checkpointProblem(
  view: View,
  stored: Checkpoint,
  journal: Journal,
  journalLastSeq: number,
): Promise<string | null> {
  if (stored.lastSeq > journalLastSeq) {
    return `checkpoint seq ${stored.lastSeq} is ahead of the journal (${journalLastSeq})`
  }

  const shape = view.shapeProblems()
  if (shape.length > 0) return `checkpoint shape: ${shape.join(', ')}`

  const viewSchema = view.viewSchema()
  if (viewSchema !== VIEW_SCHEMA_VERSION) {
    return `checkpoint view schema ${String(viewSchema)} is not ${VIEW_SCHEMA_VERSION}`
  }

  const integrity = view.integrityCheck()
  if (!integrity.ok) return `PRAGMA integrity_check: ${integrity.detail}`

  const count = view.count()
  const maxSeq = view.maxSeq()
  if (count !== stored.lastSeq || maxSeq !== stored.lastSeq) {
    return `checkpoint holds ${count} rows up to seq ${maxSeq} but claims seq ${stored.lastSeq}`
  }

  const minSeq = view.minSeq()
  if (count > 0 && minSeq !== 1) {
    return `checkpoint starts at seq ${minSeq}, not 1`
  }

  const maxSchema = view.maxSchema()
  if (maxSchema > SUPPORTED_SCHEMA) {
    return `checkpoint holds schema ${maxSchema}, newer than supported ${SUPPORTED_SCHEMA}`
  }

  if (stored.lastSeq > 0) {
    const journalId = await journal.idAt(stored.lastSeq)
    if (journalId === null) {
      return `journal has no event at seq ${stored.lastSeq}`
    }
    if (view.idAt(stored.lastSeq) !== journalId) {
      return `checkpoint id at seq ${stored.lastSeq} does not match the journal`
    }
  }

  return null
}

/**
 * The engine owns the view, the journal and the write lock. It is deliberately
 * not a singleton and holds no browser globals of its own: the worker supplies
 * the lock manager, the channel and the journal, which is what lets the tests
 * drive two "tabs" in one process.
 *
 * Boot: load the checkpoint, prove it, replay the tail, serve a projection.
 * Write: lock, replay what the other tabs wrote, validate, assign
 * `seq = last + 1`, commit, apply, release, broadcast `events-appended`.
 */
export class Engine {
  private reportValue: BootReport
  private lastLocalSeq: number
  private logGenerationValue = 0
  private readOnlyFlag = false
  private readOnlyReasonValue: string | null = null
  private writesSinceCheckpoint = 0
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private closed = false

  private readonly clock: Clock
  private readonly makeId: IdFactory
  private readonly channel: ChannelLike | null
  private readonly notify: ((notice: EngineNotice) => void) | undefined
  private readonly checkpointEveryWrites: number
  private readonly checkpointIdleMs: number
  private deviceIdValue: string
  private hlcValue: HlcTimestamp

  private constructor(
    private readonly journal: Journal,
    private readonly locks: LockManagerLike,
    private view: View,
    options: EngineOptions,
  ) {
    this.lastLocalSeq = view.maxSeq()
    this.clock = options.clock ?? (() => Date.now())
    this.makeId = options.makeId ?? defaultId
    this.channel = options.channel?.(CHANNEL_NAME) ?? null
    this.notify = options.notify
    this.checkpointEveryWrites =
      options.checkpointEveryWrites ?? CHECKPOINT_EVERY_WRITES
    this.checkpointIdleMs = options.checkpointIdleMs ?? CHECKPOINT_IDLE_MS
    this.deviceIdValue =
      typeof options.deviceId === 'string' && options.deviceId.trim().length > 0
        ? options.deviceId.trim()
        : this.makeId(this.clock())
    this.hlcValue = createHlc(this.deviceIdValue, 0, 0)
    this.reportValue = {
      lastSeq: this.lastLocalSeq,
      schema: SUPPORTED_SCHEMA,
      readOnly: false,
      readOnlyReason: null,
      recoveredFromCorruption: false,
      warnings: [],
    }
  }

  static async boot(options: EngineOptions): Promise<Engine> {
    const journal = options.journal
    const warnings: string[] = []
    let recoveredFromCorruption = false

    const journalLastSeq = await journal.lastSeq()

    let stored: Checkpoint | null = null
    try {
      stored = await journal.loadCheckpoint()
    } catch (error) {
      if (!(error instanceof CorruptCheckpointError)) throw error
      recoveredFromCorruption = true
      warnings.push(`checkpoint discarded: ${messageOf(error)}`)
      await discardCheckpoint(journal, options.locks, null)
      stored = null
    }

    let view: View | null = null
    let checkpointUsed = false
    if (stored !== null) {
      try {
        view = await View.open(stored.bytes)
        const problem = await checkpointProblem(view, stored, journal, journalLastSeq)
        if (problem !== null) throw new Error(problem)
        checkpointUsed = true
      } catch (error) {
        recoveredFromCorruption = true
        warnings.push(`checkpoint discarded: ${messageOf(error)}`)
        if (view !== null) {
          try {
            view.close()
          } catch {
            // The file may already be unusable.
          }
        }
        view = null
        await discardCheckpoint(journal, options.locks, stored)
        stored = null
      }
    }

    if (view === null) view = await View.open()
    const engine = new Engine(journal, options.locks, view, options)

    let problem = await engine.replayTail()
    if (problem !== null && problem.kind === 'journal' && checkpointUsed) {
      // The checkpoint is the part that can be rebuilt, and the journal is the
      // part that cannot. Rebuild from seq 0 before calling the log broken.
      recoveredFromCorruption = true
      warnings.push(`checkpoint discarded: ${problem.reason}`)
      await discardCheckpoint(journal, options.locks, stored)
      problem = await engine.rebuildFromZero()
    }
    if (problem !== null) {
      warnings.push(problem.reason)
      engine.enterReadOnly(problem.reason)
    }
    engine.syncHlcFromView()

    engine.reportValue = {
      lastSeq: await journal.lastSeq(),
      schema: SUPPORTED_SCHEMA,
      readOnly: engine.readOnlyFlag,
      readOnlyReason: engine.readOnlyReasonValue,
      recoveredFromCorruption,
      warnings,
    }
    return engine
  }

  get lastSeq(): number {
    return this.lastLocalSeq
  }

  /**
   * Which generation of the log this tab's view holds. It changes exactly when
   * the view is rebuilt from seq 0 or swapped wholesale (
   * {@link Engine.replaceAll}, {@link Engine.wipe}, a recovered replaced log),
   * never when the same history grows. A seq alone cannot say whether two tabs
   * hold the same history — a wipe-plus-write or an import can land on the very
   * same length, or a longer one — so a consumer that mirrors the view (the
   * router) keys its mirror to this instead of to seq arithmetic.
   */
  get logGeneration(): number {
    return this.logGenerationValue
  }

  get supportedSchema(): number {
    return SUPPORTED_SCHEMA
  }

  get deviceId(): string {
    return this.deviceIdValue
  }

  /**
   * Rotate the local device ID (e.g. on sync enable, re-pair, or post-wipe
   * reset) so deterministic sync chunk IVs can never repeat. Keeps the HLC
   * `nodeId` aligned with the new device identifier.
   */
  setDeviceId(deviceId: string): void {
    const trimmed = deviceId.trim()
    if (trimmed.length === 0) {
      throw new EngineError('deviceId must be a non-empty string')
    }
    this.deviceIdValue = trimmed
    this.hlcValue = createHlc(trimmed, this.hlcValue.physicalMs, this.hlcValue.counter)
  }

  get hlc(): HlcTimestamp {
    return this.hlcValue
  }

  get readOnly(): boolean {
    return this.readOnlyFlag
  }

  get readOnlyReason(): string | null {
    return this.readOnlyReasonValue
  }

  get report(): BootReport {
    return this.reportValue
  }

  /** The journal's row count: the record, not this tab's projection. */
  async count(): Promise<number> {
    return this.journal.count()
  }

  async maxSeq(): Promise<number> {
    return this.journal.lastSeq()
  }

  projectionCount(): number {
    return this.view.count()
  }

  /**
   * The events this tab has replayed into its view, after `seq`. The router
   * uses them to rebuild the service-shaped database the domain modules read.
   * A caller must not mutate the returned rows.
   */
  viewEvents(afterSeq: number): readonly EventRow[] {
    return this.view.eventsAfter(afterSeq)
  }

  /**
   * The Event id at one seq in this tab's view, or null. The router uses it to
   * notice that the log was replaced under it and its service-shaped mirror
   * describes a history that is no longer there.
   */
  idAt(seq: number): string | null {
    return this.view.idAt(seq)
  }

  /** SHA-256 of the canonical projection, for the replay test. */
  async projectionHash(): Promise<string> {
    const bytes = new TextEncoder().encode(this.view.snapshot())
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes)
    let hex = ''
    for (const byte of new Uint8Array(digest)) {
      hex += byte.toString(16).padStart(2, '0')
    }
    return hex
  }

  exportBytes(): Uint8Array {
    return this.view.export()
  }

  /**
   * One user action. `strict` durability: the returned promise resolves only
   * after IndexedDB has committed the rows.
   */
  async append(input: EventInput): Promise<AppendResult> {
    return this.write([input], 'strict', BULK_BATCH)
  }

  /**
   * One user action that is several events (copying a weekday plan, sealing a
   * day): still `strict`, still one commit for an action of normal size.
   */
  async appendMany(inputs: readonly EventInput[]): Promise<AppendResult> {
    return this.write(inputs, 'strict', BULK_BATCH)
  }

  /**
   * Bulk import (spec v2, decision 2): 1,000 rows per commit, relaxed
   * durability. One lock for the whole import, so another tab cannot interleave
   * rows into the middle of it.
   */
  async appendBulk(inputs: readonly EventInput[]): Promise<AppendResult> {
    return this.write(inputs, 'relaxed', BULK_BATCH)
  }

  /**
   * Replace the whole record with `inputs`: one write lock, one journal
   * transaction, one view swap.
   *
   * The caller (an import) has already proved the bytes are rows this build can
   * read; this proves the rows it is about to commit — every id, timestamp,
   * kind, payload and schema — and replays them into a *staged* view before the
   * record is touched. A refusal at any point before the commit leaves the
   * previous record, its checkpoint and this tab's view exactly as they were.
   *
   * The journal swap is atomic on its own (a transaction commits all rows or
   * none), and it runs under the write lock, so no other tab can splice a row
   * into the new generation between the wipe and the append.
   */
  async replaceAll(inputs: readonly EventInput[]): Promise<AppendResult> {
    if (this.closed) throw new EngineError('engine is closed')
    if (this.readOnlyFlag) {
      throw new ReadOnlyError(this.readOnlyReasonValue ?? 'the tab is read-only')
    }
    const snapshot = this.snapshotInputs(inputs)
    if (snapshot.length === 0) {
      throw new EngineError('an import must carry at least one event')
    }

    const madeAt = this.clock()
    const ts = new Date(madeAt).toISOString()
    const rows = snapshot.map((input, index) =>
      eventRow(input, index + 1, {
        id: this.makeId(madeAt),
        ts,
        schema: SUPPORTED_SCHEMA,
      }),
    )

    // The new generation's view, built and proved off to one side. It is
    // swapped in only after the journal commits, so a failure costs the stage,
    // never the record.
    const staged = await View.open()
    let swapped = false
    try {
      for (let offset = 0; offset < rows.length; offset += BULK_BATCH) {
        const chunk = rows.slice(offset, offset + BULK_BATCH)
        for (const row of chunk) {
          if (row.schema > SUPPORTED_SCHEMA) {
            throw new EngineError(
              `event schema ${row.schema} is newer than supported ${SUPPORTED_SCHEMA}`,
            )
          }
          staged.validate(row)
        }
        staged.applyMany(chunk)
      }

      this.clearIdleCheckpoint()
      await this.locks.request(WRITE_LOCK, { mode: 'exclusive' }, async () => {
        if (this.closed) throw new EngineError('engine is closed')
        if (this.readOnlyFlag) {
          throw new ReadOnlyError(this.readOnlyReasonValue ?? 'the tab is read-only')
        }
        // Strict, deliberately: this one swap is acknowledged to the person
        // as their imported record (and then the page reloads onto it). A
        // relaxed commit can be lost in an OS crash after that
        // acknowledgement, which would resurrect the replaced generation.
        // Relaxed is only for the batched appendBulk path, which is never
        // acknowledged row-by-row and can be re-run whole after a crash.
        await this.journal.replaceAll(rows, 'strict')
        this.lastLocalSeq = rows[rows.length - 1]!.seq
        this.logGenerationValue += 1
        this.reportValue = { ...this.reportValue, lastSeq: this.lastLocalSeq }
        this.writesSinceCheckpoint = 0
        const previous = this.view
        this.view = staged
        this.syncHlcFromView()
        swapped = true
        try {
          previous.close()
        } catch {
          // The view it replaced is gone either way; the new one is live.
        }
      })
    } finally {
      if (!swapped) {
        try {
          staged.close()
        } catch {
          // The stage never held anything the record needs.
        }
      }
    }

    // A distinct notice, not `events-appended`: an import swaps the whole
    // generation, so another tab must reload rather than replay a tail onto
    // its old view. The engine posts this at commit time, before any reply
    // reaches the importing tab's main thread — a tab that closes in between
    // therefore cannot strand the others on the replaced record.
    this.post({ type: 'replaced', lastSeq: this.lastLocalSeq })
    return { seqs: rows.map((row) => row.seq), lastSeq: this.lastLocalSeq }
  }

  /**
   * Bring this tab's view up to the journal before a read. A write already
   * catches up under the lock; a read did not, so a second tab could keep
   * answering from a view that stopped at its own last write. The lock is the
   * same one writes take, so a read sees a committed prefix and never a row
   * another tab is in the middle of assigning.
   */
  async sync(): Promise<number> {
    if (this.closed || this.readOnlyFlag) return this.lastLocalSeq
    await this.locks.request(WRITE_LOCK, { mode: 'exclusive' }, async () => {
      if (this.closed || this.readOnlyFlag) return
      await this.catchUp()
    })
    return this.lastLocalSeq
  }

  /**
   * The events and the checkpoint bytes from one committed snapshot. The read
   * takes the write lock, so no write and no midnight sweep can land between
   * the two halves: `events.jsonl` and `state.sqlite` always describe the same
   * generation, and a second tab's committed rows are included.
   */
  async snapshot(): Promise<{
    events: readonly EventRow[]
    bytes: Uint8Array
    lastSeq: number
  }> {
    if (this.closed) throw new EngineError('engine is closed')
    if (this.readOnlyFlag) {
      throw new ReadOnlyError(this.readOnlyReasonValue ?? 'the tab is read-only')
    }
    let events: readonly EventRow[] = []
    let bytes: Uint8Array = new Uint8Array(0)
    let lastSeq = 0
    await this.locks.request(WRITE_LOCK, { mode: 'exclusive' }, async () => {
      if (this.closed) throw new EngineError('engine is closed')
      if (this.readOnlyFlag) {
        throw new ReadOnlyError(this.readOnlyReasonValue ?? 'the tab is read-only')
      }
      await this.catchUp()
      if (this.closed) throw new EngineError('engine is closed')
      events = this.viewEvents(0)
      bytes = this.exportBytes()
      lastSeq = this.lastLocalSeq
    })
    return { events, bytes, lastSeq }
  }

  /**
   * Read committed events after `afterSeq` as immutable cross-device sync
   * envelopes (ADR 0010). Local journal `seq` is never exposed as a remote key.
   */
  async exportSyncEnvelopes(afterSeq: number = 0): Promise<SyncEnvelope[]> {
    if (this.closed) throw new EngineError('engine is closed')
    let envelopes: SyncEnvelope[] = []
    await this.locks.request(WRITE_LOCK, { mode: 'exclusive' }, async () => {
      if (this.closed) throw new EngineError('engine is closed')
      if (!this.readOnlyFlag) await this.catchUp()
      envelopes = this.viewEvents(afterSeq).map((row) => toSyncEnvelope(row))
    })
    return envelopes
  }

  /**
   * Merge immutable sync envelopes from another device into the local journal
   * under the exclusive write lock (ADR 0010).
   *
   * - Deduplicates by UUIDv7 `id`.
   * - Ignores any remote `seq` and assigns fresh local contiguous `seq` values.
   * - Advances the local HLC past every received HLC timestamp.
   * - If any envelope carries `schema > SUPPORTED_SCHEMA`, enters read-only
   *   mode without applying unreadable events.
   * - If any newly merged event predates the local tail, invalidates the
   *   checkpoint, rebuilds the view deterministically in `(hlc, id)` order
   *   (falling back to `(ts, id)` for legacy events), and broadcasts `replaced`
   *   so sibling tabs reload cleanly.
   */
  async mergeEvents(envelopes: readonly SyncEnvelope[]): Promise<MergeResult> {
    if (this.closed) throw new EngineError('engine is closed')

    let notice: EngineNotice | null = null
    let result: MergeResult = {
      merged: 0,
      skippedDuplicates: 0,
      rebuilt: false,
      lastSeq: this.lastLocalSeq,
      readOnly: this.readOnlyFlag,
      hlc: this.hlcValue,
    }

    await this.locks.request(WRITE_LOCK, { mode: 'exclusive' }, async () => {
      if (this.closed) throw new EngineError('engine is closed')
      if (!this.readOnlyFlag) await this.catchUp()
      if (this.closed) throw new EngineError('engine is closed')

      for (const envelope of envelopes) assertSyncEnvelope(envelope)

      const newer = envelopes.find((env) => env.schema > SUPPORTED_SCHEMA)
      if (newer) {
        this.enterReadOnly(
          `event ${newer.id} uses schema ${newer.schema}, newer than supported ${SUPPORTED_SCHEMA}`,
        )
        result = {
          merged: 0,
          skippedDuplicates: 0,
          rebuilt: false,
          lastSeq: this.lastLocalSeq,
          readOnly: true,
          hlc: this.hlcValue,
        }
        return
      }

      if (this.readOnlyFlag) {
        throw new ReadOnlyError(this.readOnlyReasonValue ?? 'the tab is read-only')
      }

      const nowMs = this.clock()
      const existingRows = this.view.eventsAfter(0)
      const existingIds = new Set(existingRows.map((row) => row.id))
      const seenIncoming = new Set<string>()
      const newEnvelopes: SyncEnvelope[] = []
      let skippedDuplicates = 0

      for (const envelope of envelopes) {
        const rawHlc = extractHlc(envelope)
        if (rawHlc !== undefined) {
          const parsed = parseHlc(rawHlc)
          if (parsed !== null) {
            this.hlcValue = receiveHlc(this.hlcValue, parsed, nowMs)
          }
        }
        if (existingIds.has(envelope.id) || seenIncoming.has(envelope.id)) {
          skippedDuplicates += 1
          continue
        }
        seenIncoming.add(envelope.id)
        newEnvelopes.push(envelope)
      }

      if (newEnvelopes.length === 0) {
        result = {
          merged: 0,
          skippedDuplicates,
          rebuilt: false,
          lastSeq: this.lastLocalSeq,
          readOnly: false,
          hlc: this.hlcValue,
        }
        return
      }

      const comparable = (item: { readonly id: string; readonly ts: string; readonly payload: string; readonly hlc?: string | undefined }) => ({
        id: item.id,
        ts: item.ts,
        hlc: extractHlc(item),
      })

      const normalizedNew = newEnvelopes.map((env) => this.normalizeEnvelopePayload(env))
      normalizedNew.sort((a, b) => compareEventOrder(comparable(a), comparable(b)))

      const localTail =
        existingRows.length > 0 ? existingRows[existingRows.length - 1] : undefined
      const predatesTail =
        localTail !== undefined &&
        compareEventOrder(comparable(normalizedNew[0]!), comparable(localTail)) < 0

      if (!predatesTail) {
        const startSeq = this.lastLocalSeq + 1
        const rows: EventRow[] = normalizedNew.map((env, index) => ({
          seq: startSeq + index,
          id: env.id,
          ts: env.ts,
          kind: env.kind,
          payload: env.payload,
          schema: env.schema,
          ...(env.hlc !== undefined ? { hlc: env.hlc } : {}),
          ...(env.deviceId !== undefined ? { deviceId: env.deviceId } : {}),
          ...(env.originSeq !== undefined ? { originSeq: env.originSeq } : {}),
        }))
        for (const row of rows) {
          assertEventRow(row)
          this.view.validate(row)
        }
        await this.journal.append(rows, 'strict')
        this.lastLocalSeq = rows[rows.length - 1]!.seq
        this.view.applyMany(rows)
        this.reportValue = { ...this.reportValue, lastSeq: this.lastLocalSeq }
        notice = { type: 'events-appended', lastSeq: this.lastLocalSeq, remote: true }
        result = {
          merged: rows.length,
          skippedDuplicates,
          rebuilt: false,
          lastSeq: this.lastLocalSeq,
          readOnly: false,
          hlc: this.hlcValue,
        }
        return
      }

      const combined: SyncEnvelope[] = [
        ...existingRows.map((row) => toSyncEnvelope(row)),
        ...normalizedNew,
      ]
      combined.sort((a, b) => compareEventOrder(comparable(a), comparable(b)))
      const rows: EventRow[] = combined.map((env, index) => ({
        seq: index + 1,
        id: env.id,
        ts: env.ts,
        kind: env.kind,
        payload: env.payload,
        schema: env.schema,
        ...(env.hlc !== undefined ? { hlc: env.hlc } : {}),
        ...(env.deviceId !== undefined ? { deviceId: env.deviceId } : {}),
        ...(env.originSeq !== undefined ? { originSeq: env.originSeq } : {}),
      }))

      const staged = await View.open()
      let swapped = false
      try {
        for (let offset = 0; offset < rows.length; offset += BULK_BATCH) {
          const chunk = rows.slice(offset, offset + BULK_BATCH)
          for (const row of chunk) {
            assertEventRow(row)
            staged.validate(row)
          }
          staged.applyMany(chunk)
        }
        this.clearIdleCheckpoint()
        await this.journal.replaceAll(rows, 'strict')
        this.lastLocalSeq = rows[rows.length - 1]!.seq
        this.logGenerationValue += 1
        this.writesSinceCheckpoint = 0
        this.reportValue = { ...this.reportValue, lastSeq: this.lastLocalSeq }
        const previous = this.view
        this.view = staged
        swapped = true
        try {
          previous.close()
        } catch {
          // Replaced view is gone either way.
        }
      } finally {
        if (!swapped) {
          try {
            staged.close()
          } catch {
            // Stage never committed.
          }
        }
      }

      notice = { type: 'replaced', lastSeq: this.lastLocalSeq, remote: true }
      result = {
        merged: normalizedNew.length,
        skippedDuplicates,
        rebuilt: true,
        lastSeq: this.lastLocalSeq,
        readOnly: false,
        hlc: this.hlcValue,
      }
    })

    if (notice !== null) this.post(notice)
    return result
  }

  /**
   * Write a checkpoint under the lock, and only when this tab's view is ahead
   * of the stored checkpoint. The returned flag says whether anything was
   * written.
   */
  async checkpoint(): Promise<boolean> {
    if (this.closed || this.readOnlyFlag) return false
    let wrote = false
    try {
      await this.locks.request(WRITE_LOCK, { mode: 'exclusive' }, async () => {
        if (this.closed) return
        await this.catchUp()
        if (this.closed || this.readOnlyFlag) return

        let stored: Checkpoint | null = null
        try {
          stored = await this.journal.loadCheckpoint()
        } catch (error) {
          if (!(error instanceof CorruptCheckpointError)) throw error
          // The write lock is held, so nobody else can be replacing it.
          await this.journal.deleteCheckpoint()
          stored = null
        }

        if (stored !== null && stored.lastSeq >= this.lastLocalSeq) {
          // Whatever made this tab dirty is already checkpointed. Stop asking
          // again for every following write.
          this.writesSinceCheckpoint = 0
          return
        }
        if (this.lastLocalSeq === 0) {
          this.writesSinceCheckpoint = 0
          return
        }

        const bytes = this.view.export()
        await this.journal.saveCheckpoint({ lastSeq: this.lastLocalSeq, bytes })
        wrote = true
      })
    } catch (error) {
      this.clearIdleCheckpoint()
      if (error instanceof ReadOnlyError) return false
      throw error
    }
    this.clearIdleCheckpoint()
    if (wrote) this.writesSinceCheckpoint = 0
    return wrote
  }

  /** Wipe the journal and the checkpoint, and rebuild an empty view. */
  async wipe(): Promise<void> {
    if (this.closed) throw new EngineError('engine is closed')
    this.clearIdleCheckpoint()
    await this.locks.request(WRITE_LOCK, { mode: 'exclusive' }, async () => {
      if (this.closed) throw new EngineError('engine is closed')
      await this.journal.wipe()
      // Open the replacement before closing the old view: if opening fails, the
      // engine still has a view rather than none at all.
      const fresh = await View.open()
      const previous = this.view
      this.view = fresh
      previous.close()
      this.lastLocalSeq = 0
      this.logGenerationValue += 1
      this.writesSinceCheckpoint = 0
      this.readOnlyFlag = false
      this.readOnlyReasonValue = null
      this.reportValue = {
        lastSeq: 0,
        schema: SUPPORTED_SCHEMA,
        readOnly: false,
        readOnlyReason: null,
        recoveredFromCorruption: false,
        warnings: [],
      }
    })
    this.post({ type: 'wiped' })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.clearIdleCheckpoint()
    try {
      this.channel?.close()
    } catch {
      // Already closed.
    }
    this.journal.close()
    this.view.close()
  }

  /**
   * Run a caller's rule under the write lock, with the view caught up, and give
   * it a commit function: the Events it commits are validated, assigned seqs
   * and written while that same lock is still held.
   *
   * This is what makes a rule that reads, decides and writes safe against a
   * second tab. `append` alone would let two tabs both read an open backlog
   * item, both decide it is still open, and both commit a resolution; here the
   * read, the decision and the commit are one critical section. A `work` that
   * commits nothing is a read: the lock is released without a write.
   */
  async transact<T>(
    work: (commit: (inputs: readonly EventInput[]) => Promise<AppendResult>) => Promise<T>,
  ): Promise<T> {
    return this.runLocked((commitPrepared) =>
      work((inputs) => commitPrepared(this.snapshotInputs(inputs), 'strict', BULK_BATCH)),
    )
  }

  private async write(
    inputs: readonly EventInput[],
    durability: Durability,
    batchSize: number,
  ): Promise<AppendResult> {
    if (this.closed) throw new EngineError('engine is closed')
    if (this.readOnlyFlag) {
      throw new ReadOnlyError(this.readOnlyReasonValue ?? 'the tab is read-only')
    }
    // Snapshot now, before the lock: the caller can mutate an input object
    // while this tab waits for another write, and what was validated must be
    // what is committed.
    const snapshot = this.snapshotInputs(inputs)
    if (snapshot.length === 0) {
      return { seqs: [], lastSeq: this.lastLocalSeq }
    }

    return this.runLocked((commitPrepared) =>
      commitPrepared(snapshot, durability, batchSize),
    )
  }

  /**
   * The lock, the catch-up and the caller's work, with one commit function
   * bound to the held lock. Every write goes through here, so there is exactly
   * one place that knows what a commit under the lock is.
   */
  private async runLocked<T>(
    work: (
      commitPrepared: (
        snapshot: readonly EventInput[],
        durability: Durability,
        batchSize: number,
      ) => Promise<AppendResult>,
    ) => Promise<T>,
  ): Promise<T> {
    if (this.closed) throw new EngineError('engine is closed')
    if (this.readOnlyFlag) {
      throw new ReadOnlyError(this.readOnlyReasonValue ?? 'the tab is read-only')
    }

    let committed = false
    const value = await this.locks.request(WRITE_LOCK, { mode: 'exclusive' }, async () => {
      if (this.closed) throw new EngineError('engine is closed')
      // Another tab may have written (or wiped) since this tab last looked.
      // Replay its rows before validating, so a rule sees fresh state.
      await this.catchUp()
      if (this.closed) throw new EngineError('engine is closed')
      if (this.readOnlyFlag) {
        throw new ReadOnlyError(this.readOnlyReasonValue ?? 'the tab is read-only')
      }

      return work(async (snapshot, durability, batchSize) => {
        const result = await this.commitUnderLock(snapshot, durability, batchSize)
        if (result.seqs.length > 0) committed = true
        return result
      })
    })

    if (committed) {
      this.post({ type: 'events-appended', lastSeq: this.lastLocalSeq })
      this.writesSinceCheckpoint += 1
      this.armIdleCheckpoint()
      if (this.writesSinceCheckpoint >= this.checkpointEveryWrites) {
        try {
          await this.checkpoint()
        } catch (error) {
          // The write is already committed and acknowledged; a failed
          // checkpoint costs time on the next boot, not data.
          this.post({ type: 'warning', message: `checkpoint failed: ${messageOf(error)}` })
        }
      }
    }

    return value
  }

  /**
   * The commit itself. The caller holds the write lock and has caught the view
   * up; `snapshot` is already validated and copied, so nothing can change it.
   */
  private async commitUnderLock(
    snapshot: readonly EventInput[],
    durability: Durability,
    batchSize: number,
  ): Promise<AppendResult> {
    const seqs: number[] = []
    let next = this.lastLocalSeq + 1
    for (let offset = 0; offset < snapshot.length; offset += batchSize) {
      const chunk = snapshot.slice(offset, offset + batchSize)
      const madeAt = this.clock()
      const ts = new Date(madeAt).toISOString()
      const rows = chunk.map((input, index) => {
        const seq = next + index
        let hlcString: string
        if (input.hlc !== undefined) {
          const parsed = parseHlc(input.hlc)
          if (parsed !== null) {
            this.hlcValue = receiveHlc(this.hlcValue, parsed, madeAt)
            hlcString = input.hlc
          } else {
            this.hlcValue = tickHlc(this.hlcValue, madeAt)
            hlcString = formatHlc(this.hlcValue)
          }
        } else {
          this.hlcValue = tickHlc(this.hlcValue, madeAt)
          hlcString = formatHlc(this.hlcValue)
        }
        const deviceId = input.deviceId ?? this.deviceIdValue
        const originSeq = input.originSeq ?? seq
        const payload = {
          ...input.payload,
          ...(input.payload.hlc === undefined ? { hlc: hlcString } : {}),
          ...(input.payload.deviceId === undefined ? { deviceId } : {}),
          ...(input.payload.originSeq === undefined ? { originSeq } : {}),
        }
        return eventRow(
          {
            ...input,
            hlc: hlcString,
            deviceId,
            originSeq,
            payload,
          },
          seq,
          {
            id: this.makeId(madeAt),
            ts,
            schema: SUPPORTED_SCHEMA,
          },
        )
      })
      for (const row of rows) {
        // The row is what will be committed: check it, not the input it came
        // from, right before the commit.
        if (row.schema > SUPPORTED_SCHEMA) {
          throw new EngineError(
            `event schema ${row.schema} is newer than supported ${SUPPORTED_SCHEMA}`,
          )
        }
        this.view.validate(row)
      }

      await this.journal.append(rows, durability)
      this.lastLocalSeq = rows[rows.length - 1]!.seq
      next += rows.length
      for (const row of rows) seqs.push(row.seq)
      // Committed is committed: if the tab is closing, do not apply to a view
      // that is going away, and do not report the write as failed.
      if (this.closed) break
      this.view.applyMany(rows)
    }

    return { seqs, lastSeq: this.lastLocalSeq }
  }

  /**
   * Validate the caller's events and copy them, so nothing the caller does to
   * the objects afterwards can change what is written.
   */
  private snapshotInputs(inputs: readonly EventInput[]): EventInput[] {
    const snapshot: EventInput[] = []
    for (const input of inputs) {
      assertEventInput(input)
      // Only more than one tab can legitimately hold a newer schema; a caller
      // must never write one, or this tab would read-only itself.
      if (input.schema !== undefined && input.schema > SUPPORTED_SCHEMA) {
        throw new EngineError(
          `event schema ${input.schema} is newer than supported ${SUPPORTED_SCHEMA}`,
        )
      }
      snapshot.push({
        ...(input.id !== undefined ? { id: input.id } : {}),
        ...(input.ts !== undefined ? { ts: input.ts } : {}),
        ...(input.schema !== undefined ? { schema: input.schema } : {}),
        ...(input.hlc !== undefined ? { hlc: input.hlc } : {}),
        ...(input.deviceId !== undefined ? { deviceId: input.deviceId } : {}),
        ...(input.originSeq !== undefined ? { originSeq: input.originSeq } : {}),
        kind: input.kind,
        payload: structuredClone(input.payload),
      })
    }
    return snapshot
  }

  /**
   * Bring this tab's view up to the journal, under the write lock. A journal
   * that is behind the view, or whose first event is not the one this view
   * holds, was wiped and rebuilt by another tab: splice the two histories and
   * every projection from here on is a lie, so rebuild from seq 0 instead.
   */
  private async catchUp(): Promise<void> {
    const lastSeq = await this.journal.lastSeq()

    if (lastSeq < this.lastLocalSeq) {
      await this.recoverReplacedLog('the journal is behind this view')
      return
    }

    if (lastSeq > 0 && this.lastLocalSeq > 0) {
      const journalFirst = await this.journal.idAt(1)
      if (journalFirst !== this.view.idAt(1)) {
        await this.recoverReplacedLog('the journal was replaced by another tab')
        return
      }
      // A forked archive can share seq 1 (an older backup of this same log)
      // while differing from there on, with a lastSeq at or past this view's.
      // Checking only where the two histories meet — this view's last seq —
      // catches that splice; the tail beyond it is then replayed from the
      // rebuilt view, never absorbed onto the old one.
      const journalTail = await this.journal.idAt(this.lastLocalSeq)
      if (journalTail !== this.view.idAt(this.lastLocalSeq)) {
        await this.recoverReplacedLog('the journal was replaced by another tab')
        return
      }
    }

    if (lastSeq <= this.lastLocalSeq) return
    const problem = await this.replayFrom(this.lastLocalSeq, lastSeq)
    if (problem !== null) this.failReadOnly(problem)
  }

  private async recoverReplacedLog(why: string): Promise<void> {
    this.post({ type: 'warning', message: `${why}; rebuilding the view from seq 0` })
    const problem = await this.rebuildFromZero()
    if (problem !== null) this.failReadOnly(problem)
  }

  private async replayTail(): Promise<ReplayProblem | null> {
    const lastSeq = await this.journal.lastSeq()
    return this.replayFrom(this.lastLocalSeq, lastSeq)
  }

  private async replayFrom(
    startSeq: number,
    lastSeq: number,
  ): Promise<ReplayProblem | null> {
    if (lastSeq < startSeq) {
      return {
        kind: 'journal',
        reason: `journal reports seq ${lastSeq}, before this view (${startSeq})`,
      }
    }
    if (lastSeq === startSeq) return null

    let rows: EventRow[]
    try {
      rows = await this.journal.readAfter(startSeq)
    } catch (error) {
      return {
        kind: 'journal',
        reason: `could not read the journal after seq ${startSeq}: ${messageOf(error)}`,
      }
    }

    const problem = this.absorb(rows)
    if (problem !== null) return problem

    // A short read is a broken log even when every row returned is fine: the
    // journal says there is more, and assigning the next seq would step over a
    // row this tab cannot see.
    if (rows.length === 0 || rows[rows.length - 1]!.seq < lastSeq) {
      return {
        kind: 'journal',
        reason: `journal reports seq ${lastSeq} but the tail after ${startSeq} stops early`,
      }
    }
    return null
  }

  /**
   * Replace the view with an empty one and replay the whole log. The
   * replacement is opened before the old view is closed, so a failure leaves
   * this tab with a view rather than none.
   */
  private async rebuildFromZero(): Promise<ReplayProblem | null> {
    const fresh = await View.open()
    const previous = this.view
    this.view = fresh
    previous.close()
    this.lastLocalSeq = 0
    this.logGenerationValue += 1
    this.writesSinceCheckpoint = 0
    this.readOnlyFlag = false
    this.readOnlyReasonValue = null
    this.reportValue = { ...this.reportValue, readOnly: false, readOnlyReason: null }

    const lastSeq = await this.journal.lastSeq()
    return this.replayFrom(0, lastSeq)
  }

  /**
   * Apply a contiguous, supported prefix of `rows` to the view and say why the
   * rest was refused. A row the view cannot understand is never applied, so a
   * read-only tab shows the history it can trust and nothing invented.
   */
  private absorb(rows: readonly EventRow[]): ReplayProblem | null {
    let problem: ReplayProblem | null = null
    const usable: EventRow[] = []
    let expected = this.lastLocalSeq + 1

    for (const row of rows) {
      if (row.schema > SUPPORTED_SCHEMA) {
        problem = {
          kind: 'schema',
          reason: `event ${row.id} uses schema ${row.schema}, newer than supported ${SUPPORTED_SCHEMA}`,
        }
        break
      }
      if (row.seq !== expected) {
        problem = {
          kind: 'journal',
          reason: `journal has seq ${row.seq} where ${expected} was expected`,
        }
        break
      }
      try {
        assertEventRow(row)
      } catch (error) {
        problem = {
          kind: 'journal',
          reason: `event seq ${row.seq} is malformed: ${messageOf(error)}`,
        }
        break
      }
      usable.push(row)
      expected += 1
    }

    try {
      this.view.applyMany(usable)
    } catch (error) {
      return {
        kind: 'journal',
        reason: `could not apply the replayed events: ${messageOf(error)}`,
      }
    }
    if (usable.length > 0) {
      this.lastLocalSeq = usable[usable.length - 1]!.seq
      this.syncHlcFromRows(usable)
    }
    return problem
  }

  private syncHlcFromView(): void {
    this.syncHlcFromRows(this.view.eventsAfter(0))
  }

  private syncHlcFromRows(rows: readonly EventRow[]): void {
    const nowMs = this.clock()
    for (const row of rows) {
      const rawHlc = extractHlc(row)
      if (rawHlc === undefined) continue
      const parsed = parseHlc(rawHlc)
      if (parsed === null) continue
      this.hlcValue = receiveHlc(this.hlcValue, parsed, nowMs)
    }
  }

  private normalizeEnvelopePayload(envelope: SyncEnvelope): SyncEnvelope {
    const needsMeta =
      envelope.hlc !== undefined ||
      envelope.deviceId !== undefined ||
      envelope.originSeq !== undefined
    if (!needsMeta) return envelope
    const parsed = JSON.parse(envelope.payload) as Record<string, unknown>
    let changed = false
    if (envelope.hlc !== undefined && parsed.hlc === undefined) {
      parsed.hlc = envelope.hlc
      changed = true
    }
    if (envelope.deviceId !== undefined && parsed.deviceId === undefined) {
      parsed.deviceId = envelope.deviceId
      changed = true
    }
    if (envelope.originSeq !== undefined && parsed.originSeq === undefined) {
      parsed.originSeq = envelope.originSeq
      changed = true
    }
    if (!changed) return envelope
    return { ...envelope, payload: JSON.stringify(parsed) }
  }

  private failReadOnly(problem: ReplayProblem): never {
    this.enterReadOnly(problem.reason)
    throw new ReadOnlyError(problem.reason)
  }

  private enterReadOnly(reason: string): void {
    if (this.readOnlyFlag) return
    this.readOnlyFlag = true
    this.readOnlyReasonValue = reason
    this.reportValue = {
      ...this.reportValue,
      readOnly: true,
      readOnlyReason: reason,
    }
    this.post({ type: 'read-only', reason })
  }

  private clearIdleCheckpoint(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private armIdleCheckpoint(): void {
    if (!(this.checkpointIdleMs > 0)) return
    this.clearIdleCheckpoint()
    const timer = setTimeout(() => {
      this.idleTimer = null
      if (this.closed) return
      void this.checkpoint().catch((error: unknown) => {
        this.post({ type: 'warning', message: `checkpoint failed: ${messageOf(error)}` })
      })
    }, this.checkpointIdleMs)
    // Never keep a Node process alive just to checkpoint an idle tab.
    const handle = timer as unknown as { unref?: () => void }
    handle.unref?.()
    this.idleTimer = timer
  }

  private post(notice: EngineNotice): void {
    if (this.closed) return
    try {
      this.channel?.postMessage(notice)
    } catch {
      // A BroadcastChannel closed under a finishing write is a notice nobody
      // can receive, not a data problem.
    }
    this.notify?.(notice)
  }
}
