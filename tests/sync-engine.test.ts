import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Engine } from '../engine/engine'
import { startWorker, type WorkerScope } from '../engine/worker'
import type { EngineRequest, EngineResponse } from '../engine/protocol'
import { MemorySyncStore } from '../engine/sync/store'
import { SyncRuntime } from '../engine/sync/runtime'
import { buildPairingLink, fromBase64Url } from '../engine/sync/crypto'
import { disableWebMcpBridge, enableWebMcpBridge, WEBMCP_OPT_IN_KEY, writeWebMcpOptIn } from '../src/webmcp'
import type {
  SyncDeleteRemoteResult,
  SyncEnableResult,
  SyncPairResult,
  SyncSecretsExport,
  SyncStatusSnapshot,
} from '../core/sync-types'
import { MemoryJournal, createStore, type MemoryStore } from './support/memory-journal'
import { closeEngines, FIXED_NOW, locks, makeId, sleep, track } from './support/harness'
import { FakeRelayHub } from './support/sync-relay-adapter'

type RequestWithoutId<T> = T extends unknown ? Omit<T, 'requestId'> : never
type EngineCallInput = RequestWithoutId<EngineRequest>

interface WorkerRig {
  readonly store: MemoryStore
  readonly syncStore: MemorySyncStore
  readonly responses: EngineResponse[]
  readonly statusHistory: SyncStatusSnapshot[]
  send(req: EngineRequest): void
  call<T = unknown>(req: EngineCallInput): Promise<T>
  waitForStatus(predicate: (status: SyncStatusSnapshot) => boolean, label: string): Promise<SyncStatusSnapshot>
  close(): void
}

let reqCounter = 1
const openRigs: WorkerRig[] = []

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(FIXED_NOW)
})

afterEach(() => {
  for (const rig of openRigs.splice(0)) rig.close()
  closeEngines()
  vi.useRealTimers()
})

interface BootRigOptions {
  readonly relay: FakeRelayHub
  readonly store?: MemoryStore
  readonly syncStore?: MemorySyncStore
  readonly now?: () => number
  readonly debounceMs?: number
  readonly baseBackoffMs?: number
  readonly maxBackoffMs?: number
  readonly online?: boolean
  readonly visible?: boolean
  readonly setTimeout?: typeof globalThis.setTimeout
  readonly clearTimeout?: typeof globalThis.clearTimeout
}

async function bootWorkerRig(options: BootRigOptions): Promise<WorkerRig> {
  const store = options.store ?? createStore()
  const syncStore = options.syncStore ?? new MemorySyncStore()
  const responses: EngineResponse[] = []
  const statusHistory: SyncStatusSnapshot[] = []
  const listeners: Array<(event: MessageEvent) => void> = []
  let engineRef: Engine | null = null

  const scope: WorkerScope = {
    postMessage(message: unknown) {
      const msg = message as EngineResponse
      responses.push(msg)
      if (msg.type === 'sync-status') {
        statusHistory.push(msg.status)
      }
    },
    addEventListener(_type, listener) {
      listeners.push(listener)
    },
  }

  startWorker(
    scope,
    async (post) => {
      const existing = await syncStore.load()
      const engine = await Engine.boot({
        journal: new MemoryJournal(store),
        locks,
        clock: options.now ?? (() => FIXED_NOW),
        makeId,
        notify: (notice) => post(notice),
        checkpointIdleMs: 0,
        ...(existing?.deviceId ? { deviceId: existing.deviceId } : {}),
      })
      engineRef = track(engine)
      return engine
    },
    {
      syncStore,
      fetch: options.relay.fetch,
      createWebSocket: options.relay.createWebSocket,
      relayBaseUrl: `${options.relay.origin}/api/sync`,
      now: options.now ?? (() => FIXED_NOW),
      debounceMs: options.debounceMs ?? 2000,
      baseBackoffMs: options.baseBackoffMs ?? 1000,
      maxBackoffMs: options.maxBackoffMs ?? 30_000,
      ...(options.setTimeout ? { setTimeout: options.setTimeout } : {}),
      ...(options.clearTimeout ? { clearTimeout: options.clearTimeout } : {}),
      ...(options.online !== undefined ? { online: options.online } : {}),
      ...(options.visible !== undefined ? { visible: options.visible } : {}),
    },
  )

  const send = (req: EngineRequest): void => {
    for (const listener of listeners) listener({ data: req } as MessageEvent)
  }

  const deadline = performance.now() + 5_000
  while (!responses.some((r) => r.type === 'ready')) {
    if (performance.now() > deadline) throw new Error('worker did not reach ready')
    await sleep(5)
  }

  const call = async <T = unknown>(req: EngineCallInput): Promise<T> => {
    const requestId = `t${reqCounter++}`
    send({ ...req, requestId } as EngineRequest)
    const waitDeadline = performance.now() + 5_000
    while (performance.now() < waitDeadline) {
      const reply = responses.find((r) => 'requestId' in r && r.requestId === requestId)
      if (reply) {
        if (reply.type === 'error') throw new Error(reply.error)
        if (reply.type === 'result') {
          if (reply.status !== undefined) {
            return { status: reply.status, body: reply.body } as T
          }
          return reply.value as T
        }
      }
      await sleep(5)
    }
    throw new Error(`worker did not answer ${req.type} (${requestId})`)
  }

  const waitForStatus = async (
    predicate: (status: SyncStatusSnapshot) => boolean,
    label: string,
  ): Promise<SyncStatusSnapshot> => {
    const waitDeadline = performance.now() + 5_000
    while (performance.now() < waitDeadline) {
      const match = [...statusHistory].reverse().find(predicate)
      if (match) return match
      await sleep(10)
    }
    throw new Error(
      `timed out waiting for sync status (${label}); last=${JSON.stringify(statusHistory.at(-1))}`,
    )
  }

  const rig: WorkerRig = {
    store,
    syncStore,
    responses,
    statusHistory,
    send,
    call,
    waitForStatus,
    close() {
      engineRef?.close()
    },
  }
  openRigs.push(rig)
  return rig
}

interface HttpReply<T = any> {
  status: number
  body: T
}

async function waitFor<T>(
  fn: () => Promise<T> | T,
  predicate: (value: T) => boolean,
  label: string,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = performance.now() + timeoutMs
  let last: T | undefined
  while (performance.now() < deadline) {
    last = await fn()
    if (predicate(last)) return last
    await sleep(10)
  }
  throw new Error(`timed out waiting for ${label}; last=${JSON.stringify(last)}`)
}

/** Deterministic fake timer harness for testing debounce & exponential backoff without real sleeps. */
function createManualTimers() {
  let nextId = 1
  const timers = new Map<number, { fn: () => void; delay: number; at: number }>()
  let nowMs = FIXED_NOW

  const setTimeoutFn = ((fn: () => void, delay = 0) => {
    const id = nextId++
    timers.set(id, { fn, delay, at: nowMs + delay })
    return id as unknown as ReturnType<typeof setTimeout>
  }) as unknown as typeof globalThis.setTimeout

  const clearTimeoutFn = ((handle: ReturnType<typeof setTimeout>) => {
    timers.delete(handle as unknown as number)
  }) as unknown as typeof globalThis.clearTimeout

  const recordedDelays = () => [...timers.values()].map((t) => t.delay)

  const advanceBy = async (ms: number): Promise<void> => {
    const target = nowMs + ms
    while (true) {
      let earliestId: number | null = null
      let earliestAt = Infinity
      for (const [id, entry] of timers) {
        if (entry.at <= target && entry.at < earliestAt) {
          earliestId = id
          earliestAt = entry.at
        }
      }
      if (earliestId === null) break
      const entry = timers.get(earliestId)!
      timers.delete(earliestId)
      nowMs = entry.at
      entry.fn()
      await sleep(10)
    }
    nowMs = target
  }

  return {
    now: () => nowMs,
    setTimeout: setTimeoutFn,
    clearTimeout: clearTimeoutFn,
    recordedDelays,
    advanceBy,
    pendingCount: () => timers.size,
  }
}

describe('sync engine: strict opt-in', () => {
  it('makes ZERO fetch or WebSocket calls on boot, writes, visibility, and WebMCP calls when off', async () => {
    const relay = new FakeRelayHub()
    const rig = await bootWorkerRig({ relay })

    const status = await rig.call<SyncStatusSnapshot>({ type: 'sync-status' })
    expect(status.state).toBe('off')
    expect(status.enabled).toBe(false)
    expect(status.paired).toBe(false)
    expect(status.mailboxId).toBeNull()
    expect(status.pendingCount).toBe(0)
    expect(status.cursor).toBe(0)

    await rig.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 540, endMin: 600, title: 'Local only' },
    })

    await rig.call({
      type: 'webmcp-call',
      name: 'create_block',
      args: { day: '2026-12-10', startMin: 600, endMin: 660, title: 'Agent local only' },
    })

    await rig.call({ type: 'sync-visibility', visible: true })
    await rig.call({ type: 'sync-online', online: true })

    await sleep(30)
    expect(relay.fetchCalls).toHaveLength(0)
    expect(relay.wsCalls).toHaveLength(0)
    expect(rig.store.bySeq.size).toBe(2)
  })
})

describe('sync engine: enable, export, pair & convergence', () => {
  it('enables sync on Device A, pushes local + WebMCP agent writes with zero plaintext on relay, and Device B pairs via #sync= link and 24-word recovery phrase', async () => {
    const relay = new FakeRelayHub()
    const devA = await bootWorkerRig({ relay })

    // Create both human and agent writes before enabling sync
    const humanRes = await devA.call<HttpReply>({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 540, endMin: 600, title: 'Human planning block' },
    })
    expect(humanRes.status).toBe(201)
    const agentRes = await devA.call<{ ok: boolean; status: number; result?: unknown; error?: unknown }>({
      type: 'webmcp-call',
      name: 'create_block',
      args: { day: '2026-12-10', startMin: 600, endMin: 660, title: 'Agent scheduled block' },
    })
    expect(agentRes.ok).toBe(true)

    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })
    expect(enabled.status.state).toBe('synced')
    expect(enabled.status.enabled).toBe(true)
    expect(enabled.status.paired).toBe(true)
    expect(enabled.status.mailboxId).toBe(enabled.mailboxId)
    expect(enabled.status.pendingCount).toBe(0)
    expect(enabled.status.cursor).toBe(1)
    expect(enabled.recoveryPhrase.split(' ')).toHaveLength(24)

    // Export matches enable output
    const exported = await devA.call<SyncSecretsExport>({ type: 'sync-export-secrets' })
    expect(exported.mailboxId).toBe(enabled.mailboxId)
    expect(exported.masterSecretB64Url).toBe(enabled.masterSecretB64Url)
    expect(exported.recoveryPhrase).toBe(enabled.recoveryPhrase)

    // WebSocket uses Sec-WebSocket-Protocol, never ?token= in URL
    expect(relay.wsCalls.length).toBeGreaterThanOrEqual(1)
    for (const wsCall of relay.wsCalls) {
      expect(wsCall.url).not.toContain('token=')
      expect(wsCall.protocols[0]).toBe('ppboard-sync-v1')
      expect(wsCall.protocols[1]).toMatch(/^auth\.[A-Za-z0-9_-]+$/)
    }

    // Relay SQLite contains ZERO plaintext
    const db = relay.getMailboxDb(enabled.mailboxId)
    expect(db).not.toBeNull()
    const rawChunks = JSON.stringify(db!.prepare('SELECT * FROM chunks').all())
    expect(rawChunks).not.toContain('Human planning block')
    expect(rawChunks).not.toContain('Agent scheduled block')

    // Device B pairs via #sync= link fragment
    const link = buildPairingLink('https://ppboard.test/sync', fromBase64Url(enabled.masterSecretB64Url))
    const devB = await bootWorkerRig({ relay })
    const pairedB = await devB.call<SyncPairResult>({ type: 'sync-pair', secret: link })
    expect(pairedB.merged).toBe(2)
    expect(pairedB.readOnly).toBe(false)
    expect(pairedB.status.state).toBe('synced')
    expect(pairedB.status.deviceId).not.toBe(enabled.status.deviceId)

    // Verify both blocks and actor: 'agent' provenance survived on Device B
    const dayB = await devB.call<HttpReply<{ blocks: Array<{ title: string }> }>>({
      type: 'request',
      method: 'GET',
      path: '/api/day/2026-12-10',
    })
    expect(dayB.body.blocks.map((b) => b.title).sort()).toEqual([
      'Agent scheduled block',
      'Human planning block',
    ])

    const logB = await devB.call<HttpReply<{ entries: Array<{ actor?: string; sentence: string }> }>>({
      type: 'request',
      method: 'GET',
      path: '/api/day/2026-12-10/log',
    })
    expect(logB.body.entries.some((e) => e.actor === 'agent')).toBe(true)
    expect(logB.body.entries.some((e) => e.actor !== 'agent')).toBe(true)

    // Device C pairs via 24-word recovery phrase
    const devC = await bootWorkerRig({ relay })
    const pairedC = await devC.call<SyncPairResult>({
      type: 'sync-pair',
      secret: enabled.recoveryPhrase,
    })
    expect(pairedC.merged).toBe(2)
    expect(pairedC.status.mailboxId).toBe(enabled.mailboxId)
  })
})

describe('sync engine: debounced push, live WebSocket cursor & WebMCP independence', () => {
  it('debounces rapid local & WebMCP writes (~2s) and pulls live via WebSocket cursor notice', async () => {
    const relay = new FakeRelayHub()
    const timers = createManualTimers()
    const devA = await bootWorkerRig({
      relay,
      now: timers.now,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
      debounceMs: 2000,
    })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })

    const devB = await bootWorkerRig({ relay })
    await devB.call<SyncPairResult>({ type: 'sync-pair', secret: enabled.masterSecretB64Url })
    relay.resetCallLog()

    // Two writes inside the 2s debounce window -> NO immediate POST
    await devA.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 540, endMin: 600, title: 'Debounced 1' },
    })
    await timers.advanceBy(1000)
    const agentRes2 = await devA.call<{ ok: boolean }>({
      type: 'webmcp-call',
      name: 'create_block',
      args: { day: '2026-12-10', startMin: 660, endMin: 720, title: 'Debounced agent 2' },
    })
    expect(agentRes2.ok).toBe(true)
    expect(relay.fetchCalls.filter((c) => c.method === 'POST')).toHaveLength(0)

    // Wait 1500ms (still < 2000ms after second write) -> STILL no POST
    await timers.advanceBy(1500)
    expect(relay.fetchCalls.filter((c) => c.method === 'POST')).toHaveLength(0)

    // Cross the 2000ms mark after second write -> ONE batched POST pushed
    await timers.advanceBy(600)
    expect(relay.fetchCalls.filter((c) => c.method === 'POST')).toHaveLength(1)

    // Device B receives live WS cursor notice and pulls automatically
    await waitFor(
      async () => {
        const res = await devB.call<HttpReply<{ blocks: Array<{ title: string }> }>>({
          type: 'request',
          method: 'GET',
          path: '/api/day/2026-12-10',
        })
        return res.body.blocks.map((b) => b.title)
      },
      (titles) => titles.includes('Debounced 1') && titles.includes('Debounced agent 2'),
      'Device B live WS pull',
    )

    const logB = await devB.call<HttpReply<{ entries: Array<{ actor?: string; sentence: string }> }>>({
      type: 'request',
      method: 'GET',
      path: '/api/day/2026-12-10/log',
    })
    expect(logB.body.entries.some((e) => e.actor === 'agent')).toBe(true)
  })

  it('keeps Sync and its live WebSocket running when WebMCP is disabled', async () => {
    const relay = new FakeRelayHub()
    const storageMap = new Map<string, string>()
    const fakeStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, v)
      },
      removeItem: (k: string) => {
        storageMap.delete(k)
      },
      clear: () => storageMap.clear(),
      key: () => null,
      length: 0,
    } as Storage

    const devA = await bootWorkerRig({ relay, debounceMs: 50 })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })
    const devB = await bootWorkerRig({ relay, debounceMs: 50 })
    await devB.call<SyncPairResult>({ type: 'sync-pair', secret: enabled.masterSecretB64Url })

    // Turn WebMCP on then explicitly disable it
    writeWebMcpOptIn(true, fakeStorage)
    expect(fakeStorage.getItem(WEBMCP_OPT_IN_KEY)).toBe('true')
    await enableWebMcpBridge({ port: null })
    disableWebMcpBridge()
    writeWebMcpOptIn(false, fakeStorage)

    // Sync WS sockets remain open and operational
    expect(relay.activeSockets().length).toBeGreaterThanOrEqual(2)

    await devA.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 780, endMin: 840, title: 'After WebMCP off' },
    })

    await waitFor(
      async () => {
        const res = await devB.call<HttpReply<{ blocks: Array<{ title: string }> }>>({
          type: 'request',
          method: 'GET',
          path: '/api/day/2026-12-10',
        })
        return res.body.blocks.map((b) => b.title)
      },
      (titles) => titles.includes('After WebMCP off'),
      'Sync continues after WebMCP disabled',
    )
  })
})

describe('sync engine: offline queue, idempotent retry & concurrent push', () => {
  it('queues writes offline durably, resends exact in-flight chunk on dropped response (200 duplicate), and avoids duplicates', async () => {
    const relay = new FakeRelayHub()
    const syncStoreA = new MemorySyncStore()
    const storeA = createStore()
    const devA = await bootWorkerRig({ relay, store: storeA, syncStore: syncStoreA, debounceMs: 50 })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })

    // Simulate network drop AFTER relay commits the POST
    relay.dropNextPostResponse = true
    await devA.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 540, endMin: 600, title: 'In-flight durable' },
    })

    const offlineStatus = await devA.call<SyncStatusSnapshot>({ type: 'sync-now' })
    expect(offlineStatus.state).toBe('offline')
    expect(offlineStatus.pendingCount).toBe(1)

    // Verify inFlightChunk is durably persisted in syncStore
    const savedMidFlight = await syncStoreA.load()
    expect(savedMidFlight?.inFlightChunk).not.toBeNull()
    const firstEnvelope = savedMidFlight!.inFlightChunk!
    devA.close()

    // Reload Device A from persisted syncStore & event journal
    const devAReloaded = await bootWorkerRig({ relay, store: storeA, syncStore: syncStoreA, debounceMs: 50 })
    const syncedStatus = await devAReloaded.waitForStatus(
      (s) => s.state === 'synced' && s.pendingCount === 0,
      'reloaded device retries in-flight chunk',
    )
    expect(syncedStatus.cursor).toBe(1)

    // Relay received identical chunkSeq/iv/ciphertext and returned 200 duplicate: true
    const postCalls = relay.fetchCalls.filter((c) => c.method === 'POST')
    expect(postCalls.length).toBeGreaterThanOrEqual(2)
    expect(postCalls[postCalls.length - 1]!.status).toBe(200)
    const resentBody = JSON.parse(postCalls[postCalls.length - 1]!.bodyText!)
    expect(resentBody.deviceId).toBe(firstEnvelope.deviceId)
    expect(resentBody.chunkSeq).toBe(firstEnvelope.chunkSeq)
    expect(resentBody.iv).toBe(firstEnvelope.iv)
    expect(resentBody.ciphertext).toBe(firstEnvelope.ciphertext)

    // Only 1 chunk row exists in relay SQLite
    const db = relay.getMailboxDb(enabled.mailboxId)!
    expect((db.prepare('SELECT COUNT(*) AS n FROM chunks').get() as { n: number }).n).toBe(1)
  })

  it('does not skip a peer chunk committed at cursor 1 when own push lands at cursor 2', async () => {
    const relay = new FakeRelayHub()
    const devA = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })

    const devB = await bootWorkerRig({ relay, debounceMs: 60_000 })
    await devB.call<SyncPairResult>({ type: 'sync-pair', secret: enabled.masterSecretB64Url })

    // Both write offline
    await devA.call({ type: 'sync-online', online: false })
    await devB.call({ type: 'sync-online', online: false })

    await devB.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 540, endMin: 600, title: 'Peer first cursor' },
    })
    await devA.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 600, endMin: 660, title: 'Self second cursor' },
    })

    // Device B pushes first (cursor 1)
    await devB.call({ type: 'sync-online', online: true })
    // Device A comes back online and syncs (pulls cursor 1, pushes cursor 2)
    await devA.call({ type: 'sync-online', online: true })

    // Device B pulls cursor 2 via syncNow
    await devB.call({ type: 'sync-now' })

    const dayA = await devA.call<HttpReply<{ blocks: Array<{ title: string }> }>>({
      type: 'request',
      method: 'GET',
      path: '/api/day/2026-12-10',
    })
    const dayB = await devB.call<HttpReply<{ blocks: Array<{ title: string }> }>>({
      type: 'request',
      method: 'GET',
      path: '/api/day/2026-12-10',
    })
    expect(dayA.body.blocks.map((b) => b.title).sort()).toEqual([
      'Peer first cursor',
      'Self second cursor',
    ])
    expect(dayB.body.blocks.map((b) => b.title).sort()).toEqual([
      'Peer first cursor',
      'Self second cursor',
    ])
  })
})

describe('sync engine: rollback detection & remote deletion', () => {
  it('surfaces rollback-warning when server cursor regresses below previously observed watermark', async () => {
    const relay = new FakeRelayHub()
    const devA = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })

    await devA.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 540, endMin: 600, title: 'Chunk 1' },
    })
    await devA.call({ type: 'sync-now' })

    await devA.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 600, endMin: 660, title: 'Chunk 2' },
    })
    const s2 = await devA.call<SyncStatusSnapshot>({ type: 'sync-now' })
    expect(s2.cursor).toBe(2)

    // Truncate relay DB back to cursor 1
    relay.rollbackMailbox(enabled.mailboxId, 1)

    const warned = await devA.call<SyncStatusSnapshot>({ type: 'sync-now' })
    expect(warned.state).toBe('rollback-warning')
    expect(warned.cursor).toBe(2) // Never lowers high-water mark
    expect(warned.rollbackReasons).toEqual([
      { kind: 'cursor_regression', expected: 2, observed: 1 },
    ])

    // Stops auto-pushing while rollback-warning is active
    relay.resetCallLog()
    await devA.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 660, endMin: 720, title: 'Blocked while warned' },
    })
    await sleep(40)
    expect(relay.fetchCalls).toHaveLength(0)
  })

  it('handles WS { type: deleted } and HTTP 410 by stopping cleanly, marking deleted, and never resurrecting', async () => {
    const relay = new FakeRelayHub()
    const devA = await bootWorkerRig({ relay, debounceMs: 50 })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })

    const devB = await bootWorkerRig({ relay, debounceMs: 50 })
    await devB.call<SyncPairResult>({ type: 'sync-pair', secret: enabled.masterSecretB64Url })

    // Push at least one chunk so the remote mailbox is initialized on the relay
    await devA.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 480, endMin: 540, title: 'Init mailbox' },
    })
    await devA.call({ type: 'sync-now' })
    await devB.waitForStatus((s) => s.cursor === 1, 'Device B observes initialized mailbox')

    // Device A deletes remote mailbox and unlinks locally
    const delResult = await devA.call<SyncDeleteRemoteResult>({
      type: 'sync-delete-remote-and-unlink',
    })
    expect(delResult.remoteDeleted).toBe(true)
    expect(delResult.status.state).toBe('off')
    expect(delResult.status.paired).toBe(false)

    // Device B receives WS { type: 'deleted' } -> marks deleted & stops retrying
    const deletedB = await devB.waitForStatus((s) => s.state === 'deleted', 'Device B sees deleted')
    expect(deletedB.deleted).toBe(true)
    expect(deletedB.enabled).toBe(false)

    relay.resetCallLog()
    await devB.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 540, endMin: 600, title: 'Must not resurrect' },
    })
    await devB.call({ type: 'sync-now' })
    await sleep(40)
    expect(relay.fetchCalls).toHaveLength(0)

    // Also test HTTP 410 discovery on a third device that was offline during DELETE
    const devC = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const pairedC = await devC.call<SyncPairResult>({
      type: 'sync-pair',
      secret: enabled.masterSecretB64Url,
    })
    expect(pairedC.status.state).toBe('deleted')
    expect(pairedC.status.deleted).toBe(true)
  })
})

describe('sync engine: disable, unlink, fresh deviceId & bounded backoff', () => {
  it('disable keeps local data and pairing intact; unlink clears sync state and leaves local data; re-pair generates fresh deviceId', async () => {
    const relay = new FakeRelayHub()
    const dev = await bootWorkerRig({ relay, debounceMs: 60_000 })

    await dev.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 540, endMin: 600, title: 'Keep me' },
    })
    const enabled = await dev.call<SyncEnableResult>({ type: 'sync-enable-new' })
    const firstDeviceId = enabled.status.deviceId

    // Disable -> off, paired still true, local data intact, zero network calls on writes
    const disabled = await dev.call<SyncStatusSnapshot>({ type: 'sync-disable' })
    expect(disabled.state).toBe('off')
    expect(disabled.enabled).toBe(false)
    expect(disabled.paired).toBe(true)
    relay.resetCallLog()
    await dev.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 600, endMin: 660, title: 'Written while disabled' },
    })
    await dev.call({ type: 'sync-now' })
    await sleep(30)
    expect(relay.fetchCalls).toHaveLength(0)

    // Unlink -> clears keys/pairing, leaves local data intact, rotates deviceId
    const unlinked = await dev.call<SyncStatusSnapshot>({ type: 'sync-unlink' })
    expect(unlinked.state).toBe('off')
    expect(unlinked.paired).toBe(false)
    expect(unlinked.mailboxId).toBeNull()
    expect(dev.store.bySeq.size).toBe(2)

    // Re-pair with the same secret -> fresh deviceId (never reuses deterministic IV!)
    const repaired = await dev.call<SyncPairResult>({
      type: 'sync-pair',
      secret: enabled.masterSecretB64Url,
    })
    expect(repaired.status.deviceId).not.toBe(firstDeviceId)
    expect(repaired.status.state).toBe('synced')
  })

  it('uses bounded exponential backoff on WebSocket disconnect and rejects malformed pairing secrets cleanly', async () => {
    const relay = new FakeRelayHub()
    const timers = createManualTimers()
    const dev = await bootWorkerRig({
      relay,
      now: timers.now,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
      baseBackoffMs: 1000,
      maxBackoffMs: 4000,
      debounceMs: 60_000,
    })
    const enabled = await dev.call<SyncEnableResult>({ type: 'sync-enable-new' })

    // Malformed secret rejects without disturbing existing pairing
    await expect(dev.call({ type: 'sync-pair', secret: 'not a valid key' })).rejects.toThrow()
    const stillPaired = await dev.call<SyncStatusSnapshot>({ type: 'sync-status' })
    expect(stillPaired.mailboxId).toBe(enabled.mailboxId)
    expect(stillPaired.state).toBe('synced')

    // Drop sockets -> backoff grows 1000 -> 2000 -> 4000 (capped at maxBackoffMs)
    relay.offline = true
    relay.dropAllSockets(1006, 'drop 1')
    await sleep(20)
    expect(timers.recordedDelays()).toContain(1000)

    await timers.advanceBy(1000)
    await sleep(20)
    expect(timers.recordedDelays()).toContain(2000)

    await timers.advanceBy(2000)
    await sleep(20)
    expect(timers.recordedDelays()).toContain(4000)

    await timers.advanceBy(4000)
    await sleep(20)
    // Capped at 4000
    expect(Math.max(...timers.recordedDelays())).toBe(4000)
  })

  it('detects peer chunkSeq regression even if server cursor is higher than before', async () => {
    const relay = new FakeRelayHub()
    const devA = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })

    const devB = await bootWorkerRig({ relay, debounceMs: 60_000 })
    await devB.call<SyncPairResult>({ type: 'sync-pair', secret: enabled.masterSecretB64Url })

    await devA.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 540, endMin: 600, title: 'Peer chunk 1' },
    })
    await devA.call({ type: 'sync-now' })
    const syncedB = await devB.call<SyncStatusSnapshot>({ type: 'sync-now' })
    expect(syncedB.cursor).toBe(1)

    // Tamper relay DB: simulate a new cursor carrying a regressed chunkSeq=1 for devA
    const db = relay.getMailboxDb(enabled.mailboxId)!
    const row = db
      .prepare('SELECT device_id, chunk_seq, iv, ciphertext, codec, v, bytes, created_at FROM chunks WHERE cursor = 1')
      .get() as {
      device_id: string
      chunk_seq: number
      iv: string
      ciphertext: string
      codec: string
      v: number
      bytes: number
      created_at: number
    }
    db.prepare('DELETE FROM chunks WHERE cursor = 1').run()
    db.prepare(
      'INSERT INTO chunks (cursor, device_id, chunk_seq, iv, ciphertext, codec, v, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(5, row.device_id, row.chunk_seq, row.iv, row.ciphertext, row.codec, row.v, row.bytes, row.created_at)

    const warnedB = await devB.call<SyncStatusSnapshot>({ type: 'sync-now' })
    expect(warnedB.state).toBe('rollback-warning')
    expect(warnedB.rollbackReasons[0]).toMatchObject({
      kind: 'peer_seq_regression',
      deviceId: enabled.status.deviceId,
      expected: 2,
      observed: 1,
    })
  })

  it('rotates deviceId on local wipe so deterministic chunk IVs never repeat', async () => {
    const relay = new FakeRelayHub()
    const syncStore = new MemorySyncStore()
    const dev = await bootWorkerRig({ relay, syncStore, debounceMs: 60_000 })
    const enabled = await dev.call<SyncEnableResult>({ type: 'sync-enable-new' })
    const beforeWipeDeviceId = enabled.status.deviceId

    await dev.call({ type: 'wipe' })
    const afterWipeStatus = await dev.call<SyncStatusSnapshot>({ type: 'sync-status' })
    expect(afterWipeStatus.deviceId).not.toBe(beforeWipeDeviceId)
    expect((await syncStore.load())?.deviceId).toBe(afterWipeStatus.deviceId)
  })
})

describe('sync engine: review regressions', () => {
  it('leaves pulledCursor unchanged when mergeEvents fails so retry delivers all events', async () => {
    const relay = new FakeRelayHub()
    const devA = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })

    await devA.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 540, endMin: 600, title: 'Must not be skipped' },
    })
    await devA.call({ type: 'sync-now' })

    const storeB = createStore()
    const syncStoreB = new MemorySyncStore()
    const engineB = track(
      await Engine.boot({
        journal: new MemoryJournal(storeB),
        locks,
        clock: () => FIXED_NOW,
        makeId,
        checkpointIdleMs: 0,
      }),
    )

    const realMerge = engineB.mergeEvents.bind(engineB)
    let failOnce = true
    vi.spyOn(engineB, 'mergeEvents').mockImplementation(async (envelopes) => {
      if (failOnce) {
        failOnce = false
        throw new Error('simulated local merge failure')
      }
      return realMerge(envelopes)
    })

    const runtimeB = new SyncRuntime(
      {
        engine: engineB,
        store: syncStoreB,
        emitStatus: () => undefined,
        fetch: relay.fetch,
        createWebSocket: relay.createWebSocket,
        relayBaseUrl: `${relay.origin}/api/sync`,
        now: () => FIXED_NOW,
        debounceMs: 60_000,
      },
      (await syncStoreB.load()) ?? {
        version: 1,
        enabled: false,
        deleted: false,
        masterSecret: null,
        mailboxId: null,
        deviceId: engineB.deviceId,
        lastPushedSeq: 0,
        chunkSeq: 0,
        watermark: { serverCursor: 0, peers: {} },
        pulledCursor: 0,
        inFlightChunk: null,
        syncedEventIds: [],
        pendingCount: 0,
        lastSyncedAt: null,
        lastError: null,
        rollbackReasons: [],
      },
    )
    try {
      const first = await runtimeB.pairWithSecret(enabled.masterSecretB64Url)
      expect(first.status.state).toBe('error')
      const afterFail = await syncStoreB.load()
      expect(afterFail?.pulledCursor).toBe(0)
      expect(afterFail?.watermark.serverCursor).toBe(0)

      const second = await runtimeB.syncNow()
      expect(second.state).toBe('synced')
      expect(second.cursor).toBe(1)
      expect(storeB.bySeq.size).toBe(1)
    } finally {
      runtimeB.close()
    }
  })

  it('does not skip a mid-push local write when pushAll finishes', async () => {
    const relay = new FakeRelayHub()
    const storeA = createStore()
    const syncStoreA = new MemorySyncStore()
    const engineA = track(
      await Engine.boot({
        journal: new MemoryJournal(storeA),
        locks,
        clock: () => FIXED_NOW,
        makeId,
        checkpointIdleMs: 0,
      }),
    )
    const runtimeA = new SyncRuntime(
      {
        engine: engineA,
        store: syncStoreA,
        emitStatus: () => undefined,
        fetch: relay.fetch,
        // Omit live WS echo so this test isolates a single pushAll() cycle deterministically.
        createWebSocket: () => ({
          readyState: 1,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          send: () => undefined,
          close: () => undefined,
        }),
        relayBaseUrl: `${relay.origin}/api/sync`,
        now: () => FIXED_NOW,
        debounceMs: 60_000,
      },
      {
        version: 1,
        enabled: false,
        deleted: false,
        masterSecret: null,
        mailboxId: null,
        deviceId: engineA.deviceId,
        lastPushedSeq: 0,
        chunkSeq: 0,
        watermark: { serverCursor: 0, peers: {} },
        pulledCursor: 0,
        inFlightChunk: null,
        syncedEventIds: [],
        pendingCount: 0,
        lastSyncedAt: null,
        lastError: null,
        rollbackReasons: [],
      },
    )

    try {
      const enabled = await runtimeA.enableNew()
      await engineA.appendMany([
        {
          id: '01900000-0000-7000-8000-000000000101',
          ts: new Date(FIXED_NOW).toISOString(),
          kind: 'block.created',
          payload: { dayKey: '2026-12-10', blockId: 'b1', startMin: 540, endMin: 600, title: 'Batch 1' },
          schema: 1,
        },
      ])

      let injected = false
      relay.interceptFetch = async (req, next) => {
        const res = await next()
        if (!injected && req.method === 'POST') {
          injected = true
          // Commit a new write AFTER batch 1 was exported and POSTed, BEFORE pushAll finishes.
          await engineA.appendMany([
            {
              id: '01900000-0000-7000-8000-000000000102',
              ts: new Date(FIXED_NOW + 1000).toISOString(),
              kind: 'block.created',
              payload: { dayKey: '2026-12-10', blockId: 'b2', startMin: 600, endMin: 660, title: 'Mid-push write' },
              schema: 1,
            },
          ])
        }
        return res
      }

      const afterFirst = await runtimeA.syncNow()
      relay.interceptFetch = null

      const midState = await syncStoreA.load()
      expect(midState?.lastPushedSeq).toBe(1)
      expect(afterFirst.pendingCount).toBe(1)

      const afterSecond = await runtimeA.syncNow()
      expect(afterSecond.pendingCount).toBe(0)
      expect((await syncStoreA.load())?.lastPushedSeq).toBe(2)

      const devB = await bootWorkerRig({ relay, debounceMs: 60_000 })
      const pairedB = await devB.call<SyncPairResult>({ type: 'sync-pair', secret: enabled.masterSecretB64Url })
      expect(pairedB.merged).toBe(2)
    } finally {
      runtimeA.close()
    }
  })

  it('does not trigger rollback-warning on 200 duplicate retry after a concurrent peer push', async () => {
    const relay = new FakeRelayHub()
    const syncStoreA = new MemorySyncStore()
    const devA = await bootWorkerRig({ relay, syncStore: syncStoreA, debounceMs: 60_000 })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })

    const devB = await bootWorkerRig({ relay, debounceMs: 60_000 })
    await devB.call<SyncPairResult>({ type: 'sync-pair', secret: enabled.masterSecretB64Url })

    // A uploads chunk 1 (committed at cursor 1), but response is dropped
    relay.dropNextPostResponse = true
    await devA.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 540, endMin: 600, title: 'A chunk 1' },
    })
    const offlineA = await devA.call<SyncStatusSnapshot>({ type: 'sync-now' })
    expect(offlineA.state).toBe('offline')

    // Peer B pushes cursor 2 before A retries chunk 1
    await devB.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 600, endMin: 660, title: 'B chunk 2' },
    })
    await devB.call({ type: 'sync-now' })

    // A syncs again: pulls cursor 2 (watermark -> 2), then retries chunk 1 (200 duplicate, cursor: 1, latestCursor: 2)
    const syncedA = await devA.call<SyncStatusSnapshot>({ type: 'sync-now' })
    expect(syncedA.state).toBe('synced')
    expect(syncedA.rollbackReasons).toEqual([])
    expect(syncedA.cursor).toBe(2)

    const duplicatePost = relay.fetchCalls.filter((c) => c.method === 'POST' && c.status === 200)
    expect(duplicatePost.length).toBeGreaterThanOrEqual(1)
  })

  it('does not let an in-flight pull/push clobber unlink() or pairWithSecret()', async () => {
    const relay = new FakeRelayHub()
    const devA = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })

    await devA.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 540, endMin: 600, title: 'Pending remote' },
    })
    await devA.call({ type: 'sync-now' })

    let releaseFetch!: () => void
    const fetchStarted = new Promise<void>((resolve) => {
      relay.interceptFetch = async (_req, next) => {
        resolve()
        await new Promise<void>((done) => {
          releaseFetch = done
        })
        return next()
      }
    })

    const staleSync = devA.call<SyncStatusSnapshot>({ type: 'sync-now' })
    await fetchStarted

    const unlinked = await devA.call<SyncStatusSnapshot>({ type: 'sync-unlink' })
    expect(unlinked.paired).toBe(false)
    expect(unlinked.mailboxId).toBeNull()

    releaseFetch()
    await staleSync
    await sleep(20)

    const after = await devA.call<SyncStatusSnapshot>({ type: 'sync-status' })
    expect(after.state).toBe('off')
    expect(after.paired).toBe(false)
    expect(after.mailboxId).toBeNull()
    expect(enabled.mailboxId).toBeTruthy()
  })

  it('resume preserves deviceId, watermark, chunkSeq and avoids re-uploading old events', async () => {
    const relay = new FakeRelayHub()
    const syncStore = new MemorySyncStore()
    const dev = await bootWorkerRig({ relay, syncStore, debounceMs: 60_000 })

    await dev.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 540, endMin: 600, title: 'Before pause' },
    })
    const enabled = await dev.call<SyncEnableResult>({ type: 'sync-enable-new' })
    const beforeDisable = await syncStore.load()
    expect(beforeDisable?.chunkSeq).toBe(1)
    expect(beforeDisable?.watermark.serverCursor).toBe(1)

    await dev.call({ type: 'sync-disable' })
    relay.resetCallLog()

    const resumed = await dev.call<SyncStatusSnapshot>({ type: 'sync-resume' })
    expect(resumed.state).toBe('synced')
    expect(resumed.enabled).toBe(true)
    expect(resumed.deviceId).toBe(enabled.status.deviceId)
    expect(resumed.cursor).toBe(1)

    const afterResume = await syncStore.load()
    expect(afterResume?.chunkSeq).toBe(1)
    expect(afterResume?.watermark.serverCursor).toBe(1)
    expect(relay.fetchCalls.filter((c) => c.method === 'POST')).toHaveLength(0)

    // Unpaired device refuses sync-resume cleanly
    const unpaired = await bootWorkerRig({ relay, debounceMs: 60_000 })
    await expect(unpaired.call({ type: 'sync-resume' })).rejects.toThrow(/not paired/i)
  })
})
