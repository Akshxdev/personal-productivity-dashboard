import initSqlJs from 'sql.js'
import type { Database } from 'sql.js'
import type { EventInput } from '../../core/events'
import { uuidv7 } from '../../core/ids'
import { Engine } from '../../engine/engine'
import type { EngineNotice, EngineOptions } from '../../engine/engine'
import type {
  ChannelLike,
  IdFactory,
  Journal,
  LockManagerLike,
} from '../../engine/ports'
import { MemoryJournal, type MemoryStore } from './memory-journal'

/**
 * Shared setup for the engine tests: a boot helper, Web Locks when the runtime
 * has them (with a per-name FIFO fallback for Node 22), and the two ways a test
 * builds a deliberately broken checkpoint. Keeping it here means the tests
 * read as the rule they prove.
 */

export const FIXED_NOW = Date.parse('2026-12-10T09:00:00.000Z')

export const makeId: IdFactory = (timestampMs) =>
  uuidv7(timestampMs, (bytes) => crypto.getRandomValues(bytes))

/**
 * A strict FIFO exclusive lock per name for runtimes without `navigator.locks`
 * (Node 22 in CI). Each request chains onto the previous tail, so callbacks for
 * one name never interleave; a rejected callback still releases the lock, and
 * the map entry is removed once the last queued caller finishes.
 */
export function createMemoryLocks(): LockManagerLike {
  const tails = new Map<string, Promise<void>>()
  return {
    async request<T>(
      name: string,
      _options: { mode: 'exclusive' },
      callback: () => Promise<T>,
    ): Promise<T> {
      const previous = tails.get(name) ?? Promise.resolve()
      let release!: () => void
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      const tail = previous.then(() => held)
      tails.set(name, tail)
      await previous
      try {
        return await callback()
      } finally {
        release()
        if (tails.get(name) === tail) tails.delete(name)
      }
    },
  }
}

const memoryLocks = createMemoryLocks()

export const locks: LockManagerLike = {
  async request<T>(
    name: string,
    options: { mode: 'exclusive' },
    callback: () => Promise<T>,
  ): Promise<T> {
    if (
      typeof navigator !== 'undefined' &&
      typeof navigator.locks?.request === 'function'
    ) {
      let value: T | undefined
      await navigator.locks.request(name, options, async () => {
        value = await callback()
      })
      return value as T
    }
    return memoryLocks.request(name, options, callback)
  },
}

export interface BootOverrides {
  readonly checkpointEveryWrites?: number
  readonly checkpointIdleMs?: number
  readonly notify?: (notice: EngineNotice) => void
  readonly journal?: Journal
  readonly locks?: LockManagerLike
  readonly channel?: (name: string) => ChannelLike
}

const openEngines: Engine[] = []

export function track(engine: Engine): Engine {
  openEngines.push(engine)
  return engine
}

export function closeEngines(): void {
  for (const engine of openEngines.splice(0)) engine.close()
}

export async function boot(
  store: MemoryStore,
  overrides: BootOverrides = {},
): Promise<Engine> {
  const options: EngineOptions = {
    journal: overrides.journal ?? new MemoryJournal(store),
    locks: overrides.locks ?? locks,
    clock: () => FIXED_NOW,
    makeId,
    // Each engine gets its own channel, as a tab would.
    channel: overrides.channel ?? ((name) => new BroadcastChannel(name)),
    // Tests drive checkpoints explicitly; a 60 s timer would only add flake.
    checkpointIdleMs: overrides.checkpointIdleMs ?? 0,
    ...(overrides.checkpointEveryWrites !== undefined
      ? { checkpointEveryWrites: overrides.checkpointEveryWrites }
      : {}),
    ...(overrides.notify !== undefined ? { notify: overrides.notify } : {}),
  }
  return track(await Engine.boot(options))
}

export function makeInput(index: number, id?: string): EventInput {
  const input: {
    kind: string
    payload: { dayKey: string; index: number }
    id?: string
  } = {
    kind: 'note.written',
    payload: { dayKey: '2026-12-10', index },
  }
  if (id !== undefined) input.id = id
  return input
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Open a checkpoint, run SQL against it, and return the new bytes. */
export async function editCheckpoint(
  bytes: Uint8Array,
  mutate: (db: Database) => void,
): Promise<Uint8Array> {
  const SQL = await initSqlJs()
  const db = new SQL.Database(bytes)
  try {
    mutate(db)
    return db.export()
  } finally {
    db.close()
  }
}

/**
 * Seed `count` events, write a checkpoint, and return the checkpoint bytes and
 * the projection hash that replaying the journal must reproduce.
 */
export async function seedCheckpoint(
  store: MemoryStore,
  count: number,
  overrides: BootOverrides = {},
): Promise<{ hash: string; bytes: Uint8Array }> {
  const engine = await boot(store, overrides)
  for (let index = 0; index < count; index += 1) {
    await engine.append(makeInput(index))
  }
  if (!(await engine.checkpoint())) {
    throw new Error('seedCheckpoint: the engine did not write a checkpoint')
  }
  const stored = store.checkpoint
  if (!stored) throw new Error('seedCheckpoint: the store has no checkpoint')
  const hash = await engine.projectionHash()
  engine.close()
  return { hash, bytes: stored.bytes }
}

/**
 * Break the `blocks_day_start` index so it disagrees with its table while the
 * file still opens and `PRAGMA quick_check` still says `ok`. This is the case
 * `PRAGMA integrity_check` exists for: quick_check never compares index entries
 * with table rows.
 */
export async function corruptIndexKey(bytes: Uint8Array): Promise<{
  bytes: Uint8Array
  quickCheckOk: boolean
  integrityCheckOk: boolean
}> {
  const SQL = await initSqlJs()
  const db = new SQL.Database(bytes)
  let out: Uint8Array
  let pageStart: number
  let pageSize: number
  try {
    db.run(
      "INSERT INTO blocks (id, day, start_min, end_min, title) VALUES ('probe', '2026-12-10', 0, 30, 'probe')",
    )
    const root = Number(
      db.exec("SELECT rootpage FROM sqlite_master WHERE name = 'blocks_day_start'")[0]
        ?.values[0]?.[0],
    )
    pageSize = Number(db.exec('PRAGMA page_size')[0]?.values[0]?.[0])
    out = db.export()
    pageStart = (root - 1) * pageSize
  } finally {
    db.close()
  }

  const needle = new TextEncoder().encode('2026-12-10')
  let offset = -1
  for (let i = 0; i + needle.length <= pageSize && offset < 0; i += 1) {
    let match = true
    for (let k = 0; k < needle.length; k += 1) {
      if (out[pageStart + i + k] !== needle[k]) {
        match = false
        break
      }
    }
    if (match) offset = i
  }
  if (offset < 0) throw new Error('the probe row is not on the index page')

  const patched = new Uint8Array(out)
  // Same key length, different day: ordering still holds, the content does not.
  patched[pageStart + offset + needle.length - 1] = 0x31

  const check = new SQL.Database(patched)
  const passes = (sql: string): boolean => {
    try {
      const result = check.exec(sql)
      const values = result[0]?.values ?? []
      return values.length === 1 && values[0]?.[0] === 'ok'
    } catch {
      return false
    }
  }
  const quickCheckOk = passes('PRAGMA quick_check')
  const integrityCheckOk = passes('PRAGMA integrity_check')
  check.close()
  return { bytes: patched, quickCheckOk, integrityCheckOk }
}
