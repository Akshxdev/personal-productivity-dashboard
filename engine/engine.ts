import {
  SUPPORTED_SCHEMA,
  assertEventInput,
  assertEventRow,
  eventRow,
} from '../core/events'
import type { EventInput, EventRow } from '../core/events'
import { uuidv7 } from '../core/ids'
import { View } from './view'
import type {
  ChannelFactory,
  ChannelLike,
  Clock,
  Durability,
  IdFactory,
  Journal,
  LockManagerLike,
} from './ports'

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

export class EngineError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EngineError'
  }
}

/** The tab met an event from a newer build, or found the log broken. */
export class ReadOnlyError extends EngineError {
  constructor(reason: string) {
    super(`read-only: ${reason}`)
    this.name = 'ReadOnlyError'
  }
}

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
  | { readonly type: 'events-appended'; readonly lastSeq: number }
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
}

export interface AppendResult {
  readonly seqs: readonly number[]
  readonly lastSeq: number
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function defaultId(timestampMs: number): string {
  return uuidv7(timestampMs, (bytes) => globalThis.crypto.getRandomValues(bytes))
}

/**
 * The engine owns the view, the journal and the write lock. It is deliberately
 * not a singleton and holds no browser globals of its own: the worker supplies
 * the lock manager, the channel and the journal, which is what lets the tests
 * drive two "tabs" in one process.
 *
 * Boot: load the checkpoint, replay the tail, serve a projection.
 * Write: lock, replay what the other tabs wrote, validate, assign
 * `seq = last + 1`, commit, apply, release, broadcast `events-appended`.
 */
export class Engine {
  private reportValue: BootReport
  private lastLocalSeq: number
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
    let view: View | null = null

    const stored = await journal.loadCheckpoint()
    if (stored) {
      try {
        view = await View.open(stored.bytes)
        if (!view.isUsable()) {
          throw new Error('checkpoint has no v2 events table')
        }
        const check = view.quickCheck()
        if (!check.ok) {
          throw new Error(`PRAGMA quick_check failed: ${check.detail}`)
        }
        if (view.count() !== stored.lastSeq || view.maxSeq() !== stored.lastSeq) {
          throw new Error(
            `checkpoint holds ${view.count()} rows up to seq ${view.maxSeq()} but claims seq ${stored.lastSeq}`,
          )
        }
      } catch (error) {
        recoveredFromCorruption = true
        try {
          view?.close()
        } catch {
          // The broken file may already be unusable.
        }
        view = null
        warnings.push(`checkpoint discarded: ${messageOf(error)}`)
        await journal.deleteCheckpoint()
      }
    }

    if (!view) view = await View.open()

    const engine = new Engine(journal, options.locks, view, options)
    const lastSeq = await journal.lastSeq()

    if (engine.lastLocalSeq > lastSeq) {
      engine.enterReadOnly(
        `checkpoint seq ${engine.lastLocalSeq} is ahead of the journal (${lastSeq})`,
      )
    } else if (lastSeq > engine.lastLocalSeq) {
      const rows = await journal.readAfter(engine.lastLocalSeq)
      const problem = engine.absorb(rows)
      if (problem) engine.enterReadOnly(problem)
      else if (rows.length === 0) {
        engine.enterReadOnly(
          `journal reports seq ${lastSeq} but returned no rows after ${engine.lastLocalSeq}`,
        )
      }
    }

    engine.reportValue = {
      lastSeq,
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

  get supportedSchema(): number {
    return SUPPORTED_SCHEMA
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
   * Write a checkpoint under the lock, and only when this tab's view is ahead
   * of the stored checkpoint. The returned flag says whether anything was
   * written.
   */
  async checkpoint(): Promise<boolean> {
    if (this.closed || this.readOnlyFlag) return false
    let wrote = false
    try {
      await this.locks.request(WRITE_LOCK, { mode: 'exclusive' }, async () => {
        await this.catchUp()
        if (this.readOnlyFlag) return
        const stored = await this.journal.loadCheckpoint()
        if (stored !== null && stored.lastSeq >= this.lastLocalSeq) return
        if (this.lastLocalSeq === 0) return
        const bytes = this.view.export()
        await this.journal.saveCheckpoint({ lastSeq: this.lastLocalSeq, bytes })
        wrote = true
      })
    } catch (error) {
      if (error instanceof ReadOnlyError) return false
      throw error
    }
    if (wrote) this.writesSinceCheckpoint = 0
    return wrote
  }

  /** Wipe the journal and the checkpoint, and rebuild an empty view. */
  async wipe(): Promise<void> {
    if (this.closed) throw new EngineError('engine is closed')
    await this.locks.request(WRITE_LOCK, { mode: 'exclusive' }, async () => {
      await this.journal.wipe()
      this.view.close()
      this.view = await View.open()
      this.lastLocalSeq = 0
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
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    this.channel?.close()
    this.journal.close()
    this.view.close()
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
    for (const input of inputs) {
      assertEventInput(input)
      // Only more than one tab can legitimately hold a newer schema; a caller
      // must never write one, or this tab would read-only itself.
      if (input.schema !== undefined && input.schema > SUPPORTED_SCHEMA) {
        throw new EngineError(
          `event schema ${input.schema} is newer than supported ${SUPPORTED_SCHEMA}`,
        )
      }
    }
    if (inputs.length === 0) {
      return { seqs: [], lastSeq: this.lastLocalSeq }
    }

    const seqs: number[] = []
    await this.locks.request(WRITE_LOCK, { mode: 'exclusive' }, async () => {
      // Another tab may have written since this tab last looked. Replay its
      // rows before validating, so a rule sees fresh state.
      await this.catchUp()
      if (this.readOnlyFlag) {
        throw new ReadOnlyError(this.readOnlyReasonValue ?? 'the tab is read-only')
      }

      let next = this.lastLocalSeq + 1
      for (let offset = 0; offset < inputs.length; offset += batchSize) {
        const chunk = inputs.slice(offset, offset + batchSize)
        const madeAt = this.clock()
        const ts = new Date(madeAt).toISOString()
        const rows = chunk.map((input, index) =>
          eventRow(input, next + index, {
            id: this.makeId(madeAt),
            ts,
            schema: SUPPORTED_SCHEMA,
          }),
        )
        for (const row of rows) this.view.validate(row)
        await this.journal.append(rows, durability)
        this.view.applyMany(rows)
        this.lastLocalSeq = rows[rows.length - 1]!.seq
        next += rows.length
        for (const row of rows) seqs.push(row.seq)
      }
    })

    this.post({ type: 'events-appended', lastSeq: this.lastLocalSeq })

    this.writesSinceCheckpoint += 1
    this.armIdleCheckpoint()
    if (this.writesSinceCheckpoint >= this.checkpointEveryWrites) {
      try {
        await this.checkpoint()
      } catch (error) {
        // The write is already committed and acknowledged; a failed checkpoint
        // costs time on the next boot, not data.
        this.post({ type: 'warning', message: `checkpoint failed: ${messageOf(error)}` })
      }
    }

    return { seqs, lastSeq: this.lastLocalSeq }
  }

  private async catchUp(): Promise<void> {
    const lastSeq = await this.journal.lastSeq()
    if (lastSeq <= this.lastLocalSeq) return
    const rows = await this.journal.readAfter(this.lastLocalSeq)
    const problem = this.absorb(rows)
    if (problem) {
      this.enterReadOnly(problem)
      throw new ReadOnlyError(problem)
    }
    if (rows.length === 0 || rows[rows.length - 1]!.seq < lastSeq) {
      const reason = `journal reports seq ${lastSeq} but the tail stops early`
      this.enterReadOnly(reason)
      throw new ReadOnlyError(reason)
    }
  }

  /**
   * Apply a contiguous, supported prefix of `rows` to the view and say why the
   * rest was refused. A row the view cannot understand is never applied, so a
   * read-only tab shows the history it can trust and nothing invented.
   */
  private absorb(rows: readonly EventRow[]): string | null {
    let problem: string | null = null
    const usable: EventRow[] = []
    let expected = this.lastLocalSeq + 1

    for (const row of rows) {
      if (row.schema > SUPPORTED_SCHEMA) {
        problem = `event ${row.id} uses schema ${row.schema}, newer than supported ${SUPPORTED_SCHEMA}`
        break
      }
      if (row.seq !== expected) {
        problem = `journal has seq ${row.seq} where ${expected} was expected`
        break
      }
      try {
        assertEventRow(row)
      } catch (error) {
        problem = `event seq ${row.seq} is malformed: ${messageOf(error)}`
        break
      }
      usable.push(row)
      expected += 1
    }

    this.view.applyMany(usable)
    if (usable.length > 0) {
      this.lastLocalSeq = usable[usable.length - 1]!.seq
    }
    return problem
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

  private armIdleCheckpoint(): void {
    if (!(this.checkpointIdleMs > 0)) return
    if (this.idleTimer !== null) clearTimeout(this.idleTimer)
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
    this.channel?.postMessage(notice)
    this.notify?.(notice)
  }
}
