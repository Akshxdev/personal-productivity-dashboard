import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Engine } from '../engine/engine'
import { startWorker, type WorkerScope } from '../engine/worker'
import type { EngineRequest, EngineResponse } from '../engine/protocol'
import { MemorySyncStore, type PersistedSyncState } from '../engine/sync/store'
import { SyncRuntime, defaultDeviceInfo, sanitizeDeviceName } from '../engine/sync/runtime'
import {
  advanceWatermark,
  buildPairingLink,
  deriveSyncKeys,
  encryptChunk,
  fromBase64Url,
  toBase64Url,
} from '../engine/sync/crypto'
import { isSafeDeviceId, pruneDepartedDevices } from '../engine/sync/device-info'
import { disableWebMcpBridge, enableWebMcpBridge, WEBMCP_OPT_IN_KEY, writeWebMcpOptIn } from '../src/webmcp'
import { buildArchive, readArchive } from '../src/storage/archive'
import type { EventRow } from '../core/events'
import type {
  SyncDeleteRemoteResult,
  SyncEnableResult,
  SyncPairResult,
  SyncRotateKeyResult,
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
  vi.unstubAllGlobals()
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

async function postEncryptedRawChunk(
  relay: FakeRelayHub,
  secretB64Url: string,
  deviceId: string,
  chunkSeq: number,
  plaintext: string | Uint8Array,
): Promise<void> {
  const keys = await deriveSyncKeys(fromBase64Url(secretB64Url))
  const bytes = typeof plaintext === 'string' ? new TextEncoder().encode(plaintext) : plaintext
  const encrypted = await encryptChunk({
    encKey: keys.encKey,
    mailboxId: keys.mailboxId,
    deviceId,
    chunkSeq,
    plaintext: bytes,
  })
  const response = await relay.fetch(
    `${relay.origin}/api/sync/v1/mailboxes/${encodeURIComponent(keys.mailboxId)}/chunks`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${keys.authToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(encrypted),
    },
  )
  expect(response.status).toBe(201)
}

async function postEncryptedChunk(
  relay: FakeRelayHub,
  secretB64Url: string,
  deviceId: string,
  chunkSeq: number,
  payload: unknown,
): Promise<void> {
  await postEncryptedRawChunk(relay, secretB64Url, deviceId, chunkSeq, JSON.stringify(payload))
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
    await rig.call<SyncStatusSnapshot>({ type: 'sync-status' })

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
    expect(enabled.status.cursor).toBe(2)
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
    expect(syncedStatus.cursor).toBe(2)

    // Relay received identical chunkSeq/iv/ciphertext and returned 200 duplicate: true
    const postCalls = relay.fetchCalls.filter((c) => c.method === 'POST')
    expect(postCalls.length).toBeGreaterThanOrEqual(2)
    expect(postCalls[postCalls.length - 1]!.status).toBe(200)
    const resentBody = JSON.parse(postCalls[postCalls.length - 1]!.bodyText!)
    expect(resentBody.deviceId).toBe(firstEnvelope.deviceId)
    expect(resentBody.chunkSeq).toBe(firstEnvelope.chunkSeq)
    expect(resentBody.iv).toBe(firstEnvelope.iv)
    expect(resentBody.ciphertext).toBe(firstEnvelope.ciphertext)

    // Only the durable event chunk (plus the enable hello chunk) exists in relay SQLite
    const db = relay.getMailboxDb(enabled.mailboxId)!
    expect((db.prepare('SELECT COUNT(*) AS n FROM chunks').get() as { n: number }).n).toBe(2)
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
    expect(s2.cursor).toBe(3)

    // Truncate relay DB back to cursor 1
    relay.rollbackMailbox(enabled.mailboxId, 1)

    const warned = await devA.call<SyncStatusSnapshot>({ type: 'sync-now' })
    expect(warned.state).toBe('rollback-warning')
    expect(warned.cursor).toBe(3) // Never lowers high-water mark
    expect(warned.rollbackReasons).toEqual([
      { kind: 'cursor_regression', expected: 3, observed: 1 },
    ])

    // Stops auto-pushing while rollback-warning is active
    relay.resetCallLog()
    await devA.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 660, endMin: 720, title: 'Blocked while warned' },
    })
    const blocked = await devA.call<SyncStatusSnapshot>({ type: 'sync-now' })
    expect(blocked.state).toBe('rollback-warning')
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
    await devB.waitForStatus((s) => s.cursor === 3, 'Device B observes initialized mailbox')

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
    const afterResurrectAttempt = await devB.call<SyncStatusSnapshot>({ type: 'sync-now' })
    expect(afterResurrectAttempt.state).toBe('deleted')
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
    await dev.call<SyncStatusSnapshot>({ type: 'sync-status' })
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
    expect(syncedB.cursor).toBe(3)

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
      expected: 3,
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
        removedByPeer: false,
        masterSecret: null,
        mailboxId: null,
        deviceId: engineB.deviceId,
        deviceName: 'Test browser',
        pendingHello: false,
        devices: {},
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
      expect(second.cursor).toBe(3)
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
        removedByPeer: false,
        masterSecret: null,
        mailboxId: null,
        deviceId: engineA.deviceId,
        deviceName: 'Test browser',
        pendingHello: false,
        devices: {},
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
    expect(syncedA.cursor).toBe(4)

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
    let blockedOnce = false
    const fetchStarted = new Promise<void>((resolve) => {
      relay.interceptFetch = async (_req, next) => {
        if (blockedOnce) return next()
        blockedOnce = true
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
    expect(beforeDisable?.chunkSeq).toBe(2)
    expect(beforeDisable?.watermark.serverCursor).toBe(2)

    await dev.call({ type: 'sync-disable' })
    relay.resetCallLog()

    const resumed = await dev.call<SyncStatusSnapshot>({ type: 'sync-resume' })
    expect(resumed.state).toBe('synced')
    expect(resumed.enabled).toBe(true)
    expect(resumed.deviceId).toBe(enabled.status.deviceId)
    expect(resumed.cursor).toBe(2)

    const afterResume = await syncStore.load()
    expect(afterResume?.chunkSeq).toBe(2)
    expect(afterResume?.watermark.serverCursor).toBe(2)
    expect(relay.fetchCalls.filter((c) => c.method === 'POST')).toHaveLength(0)

    // Unpaired device refuses sync-resume cleanly
    const unpaired = await bootWorkerRig({ relay, debounceMs: 60_000 })
    await expect(unpaired.call({ type: 'sync-resume' })).rejects.toThrow(/not paired/i)
  })
})

describe('sync device presence: friendly naming helpers', () => {
  it('derives browser and platform labels without permission-gated APIs and falls back safely', () => {
    const cases = [
      {
        ua: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        expected: { name: 'Chrome on Linux', platform: 'desktop' },
      },
      {
        ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
        expected: { name: 'Safari on iPhone', platform: 'mobile' },
      },
      {
        ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:131.0) Gecko/20100101 Firefox/131.0',
        expected: { name: 'Firefox on macOS', platform: 'desktop' },
      },
      {
        ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
        expected: { name: 'Edge on Windows', platform: 'desktop' },
      },
    ]
    for (const item of cases) {
      vi.stubGlobal('navigator', { userAgent: item.ua })
      expect(defaultDeviceInfo()).toEqual(item.expected)
    }
    vi.stubGlobal('navigator', undefined)
    expect(defaultDeviceInfo()).toEqual({ name: 'Browser', platform: 'unknown' })
  })

  it('sanitizes C0/C1, bidi/format control characters, whitespace, length, and empty names', () => {
    expect(sanitizeDeviceName('  Work\t\nLaptop\u0000  ')).toBe('Work Laptop')
    expect(sanitizeDeviceName('  \u0000 \u007f ')).toBe('')
    expect(sanitizeDeviceName('A\u0085B\u200BC\u202ED\u2066E\uFEFF')).toBe('ABCDE')
    expect(sanitizeDeviceName('\u0080\u009f\u200B\u202E\u2066\uFEFF')).toBe('')
    expect(sanitizeDeviceName('X'.repeat(100))).toHaveLength(64)
  })
})

describe('sync device presence: hello/left, naming & resilience', () => {
  it('newly paired read-only device emits device_hello after initial pull and appears on Peer A with zero task edits', async () => {
    const relay = new FakeRelayHub()
    const devA = await bootWorkerRig({ relay, debounceMs: 60_000 })
    await devA.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 540, endMin: 600, title: 'Existing plan' },
    })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })
    expect(enabled.status.deviceName).toBeTruthy()
    expect(enabled.status.peerCount).toBe(1)
    expect(enabled.status.devices).toHaveLength(1)
    expect(enabled.status.devices[0]).toMatchObject({
      deviceId: enabled.status.deviceId,
      isCurrent: true,
      leftAt: null,
    })
    const sizeBeforeA = devA.store.bySeq.size
    const startCalls = relay.fetchCalls.length

    const devB = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const pairedB = await devB.call<SyncPairResult>({
      type: 'sync-pair',
      secret: enabled.masterSecretB64Url,
    })
    expect(pairedB.merged).toBe(1)
    expect(pairedB.status.state).toBe('synced')
    expect(pairedB.status.peerCount).toBe(2)
    expect(pairedB.status.devices[0]).toMatchObject({
      deviceId: pairedB.status.deviceId,
      isCurrent: true,
    })
    expect(
      pairedB.status.devices.some(
        (d) => d.deviceId === enabled.status.deviceId && d.name === enabled.status.deviceName,
      ),
    ).toBe(true)
    const pairCalls = relay.fetchCalls.slice(startCalls)
    const firstGet = pairCalls.findIndex((c) => c.method === 'GET')
    const firstPost = pairCalls.findIndex((c) => c.method === 'POST')
    expect(firstGet).toBeGreaterThanOrEqual(0)
    expect(firstPost).toBeGreaterThan(firstGet)

    const statusA = await devA.waitForStatus(
      (s) =>
        s.peerCount === 2 &&
        s.devices.some((d) => d.deviceId === pairedB.status.deviceId && !d.isCurrent),
      'Peer A sees newly paired B',
    )
    expect(statusA.devices[0]).toMatchObject({
      deviceId: enabled.status.deviceId,
      isCurrent: true,
    })
    expect(statusA.devices[1]).toMatchObject({
      deviceId: pairedB.status.deviceId,
      name: pairedB.status.deviceName,
      leftAt: null,
      isCurrent: false,
    })
    expect(devA.store.bySeq.size).toBe(sizeBeforeA)
    expect(devB.store.bySeq.size).toBe(1)

    const rawChunks = JSON.stringify(
      relay.getMailboxDb(enabled.mailboxId)!.prepare('SELECT * FROM chunks').all(),
    )
    expect(rawChunks).not.toContain('Existing plan')
    expect(rawChunks).not.toContain(pairedB.status.deviceName ?? '___never___')
  })

  it('validates renameDevice, persists locally, and propagates encrypted hello online and after offline reconnect', async () => {
    const relay = new FakeRelayHub()
    const devA = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })
    const devB = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const pairedB = await devB.call<SyncPairResult>({
      type: 'sync-pair',
      secret: enabled.masterSecretB64Url,
    })
    await devA.waitForStatus((s) => s.peerCount === 2, 'A paired with B')
    const bId = pairedB.status.deviceId!

    const beforeName = enabled.status.deviceName!
    await expect(devA.call({ type: 'sync-rename-device', name: ' \u0000 ' })).rejects.toThrow(
      /empty/i,
    )
    await expect(devA.call({ type: 'sync-rename-device', name: '' })).rejects.toThrow()
    expect((await devA.call<SyncStatusSnapshot>({ type: 'sync-status' })).deviceName).toBe(beforeName)

    const renamed = await devA.call<SyncStatusSnapshot>({
      type: 'sync-rename-device',
      name: '  Study   Laptop  ',
    })
    expect(renamed.deviceName).toBe('Study Laptop')
    expect(renamed.devices[0]).toMatchObject({
      deviceId: renamed.deviceId,
      name: 'Study Laptop',
      isCurrent: true,
    })
    expect((await devA.syncStore.load())?.deviceName).toBe('Study Laptop')
    await devB.waitForStatus(
      (s) => s.devices.some((d) => d.deviceId === renamed.deviceId && d.name === 'Study Laptop'),
      'B receives A rename',
    )

    const rawChunks = JSON.stringify(
      relay.getMailboxDb(enabled.mailboxId)!.prepare('SELECT * FROM chunks').all(),
    )
    expect(rawChunks).not.toContain('Study Laptop')

    await devB.call({ type: 'sync-online', online: false })
    const offlineRenamed = await devB.call<SyncStatusSnapshot>({
      type: 'sync-rename-device',
      name: 'Field Phone',
    })
    expect(offlineRenamed.deviceName).toBe('Field Phone')
    expect(offlineRenamed.devices[0]).toMatchObject({ name: 'Field Phone', isCurrent: true })
    const persistedOffline = await devB.syncStore.load()
    expect(persistedOffline?.deviceName).toBe('Field Phone')
    expect(persistedOffline?.pendingHello).toBe(true)
    const staleA = await devA.call<SyncStatusSnapshot>({ type: 'sync-status' })
    expect(staleA.devices.find((d) => d.deviceId === bId)?.name).not.toBe('Field Phone')

    await devB.call({ type: 'sync-online', online: true })
    const updatedA = await devA.waitForStatus(
      (s) => s.devices.some((d) => d.deviceId === bId && d.name === 'Field Phone'),
      'A receives offline rename after reconnect',
    )
    expect(updatedA.devices.find((d) => d.deviceId === bId)?.name).toBe('Field Phone')
    expect((await devB.syncStore.load())?.pendingHello).toBe(false)
  })

  it('makes an unpaired rename observable without inventing devices or peers and carries the name into enable', async () => {
    const relay = new FakeRelayHub()
    const dev = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const renamed = await dev.call<SyncStatusSnapshot>({
      type: 'sync-rename-device',
      name: 'Prepair Laptop',
    })
    expect(renamed.deviceName).toBe('Prepair Laptop')
    expect(renamed.devices).toEqual([])
    expect(renamed.peerCount).toBe(0)
    expect(renamed.paired).toBe(false)
    const enabled = await dev.call<SyncEnableResult>({ type: 'sync-enable-new' })
    expect(enabled.status.deviceName).toBe('Prepair Laptop')
  })

  it('shows a pre-upgrade peer sending event chunks without device_hello as Paired device', async () => {
    const relay = new FakeRelayHub()
    const devA = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })
    const legacyId = 'legacydevice0001'
    await postEncryptedChunk(relay, enabled.masterSecretB64Url, legacyId, 1, [
      {
        id: '01900000-0000-7000-8000-000000000201',
        ts: new Date(FIXED_NOW).toISOString(),
        kind: 'block.created',
        payload: JSON.stringify({
          dayKey: '2026-12-10',
          blockId: 'legacy-block',
          startMin: 540,
          endMin: 600,
          title: 'Legacy block',
        }),
        schema: 1,
      },
    ])
    const status = await devA.call<SyncStatusSnapshot>({ type: 'sync-now' })
    expect(status.devices.some((d) => d.deviceId === legacyId)).toBe(true)
    expect(status.devices.find((d) => d.deviceId === legacyId)).toMatchObject({
      name: 'Paired device',
      platform: 'unknown',
      hasEvents: true,
      isCurrent: false,
      leftAt: null,
    })
    expect(status.peerCount).toBe(2)
    const day = await devA.call<HttpReply<{ blocks: Array<{ title: string }> }>>({
      type: 'request',
      method: 'GET',
      path: '/api/day/2026-12-10',
    })
    expect(day.body.blocks.some((b) => b.title === 'Legacy block')).toBe(true)
  })

  it('emits best-effort device_left on explicit unlink, preserves history, skips left on disable/delete, and offline unlink resets locally', async () => {
    const relay = new FakeRelayHub()
    const devA = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })
    const devB = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const pairedB = await devB.call<SyncPairResult>({
      type: 'sync-pair',
      secret: enabled.masterSecretB64Url,
    })
    const bId = pairedB.status.deviceId!
    await devB.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 540, endMin: 600, title: 'From B before unlink' },
    })
    await devB.call({ type: 'sync-now' })
    await devA.waitForStatus(
      (s) => s.peerCount === 2 && s.devices.some((d) => d.deviceId === bId),
      'A sees B before unlink',
    )
    await waitFor(
      async () => {
        const res = await devA.call<HttpReply<{ blocks: Array<{ title: string }> }>>({
          type: 'request',
          method: 'GET',
          path: '/api/day/2026-12-10',
        })
        return res.body.blocks.map((b) => b.title)
      },
      (titles) => titles.includes('From B before unlink'),
      'A receives B historical event',
    )

    const unlinked = await devB.call<SyncStatusSnapshot>({ type: 'sync-unlink' })
    expect(unlinked.paired).toBe(false)
    expect(unlinked.devices).toEqual([])
    expect(unlinked.peerCount).toBe(0)
    expect(devB.store.bySeq.size).toBe(1)
    const afterLeftA = await devA.waitForStatus(
      (s) => s.peerCount === 1 && !s.devices.some((d) => d.deviceId === bId),
      'A drops B after device_left',
    )
    expect(afterLeftA.devices).toHaveLength(1)
    expect(afterLeftA.devices[0]?.isCurrent).toBe(true)
    const dayA = await devA.call<HttpReply<{ blocks: Array<{ title: string }> }>>({
      type: 'request',
      method: 'GET',
      path: '/api/day/2026-12-10',
    })
    expect(dayA.body.blocks.map((b) => b.title)).toContain('From B before unlink')

    relay.resetCallLog()
    await devA.call({ type: 'sync-disable' })
    await devA.call<SyncStatusSnapshot>({ type: 'sync-status' })
    expect(relay.fetchCalls.filter((c) => c.method === 'POST')).toHaveLength(0)

    const devC = await bootWorkerRig({ relay, debounceMs: 60_000 })
    await devC.call<SyncPairResult>({ type: 'sync-pair', secret: enabled.masterSecretB64Url })
    await devC.call({ type: 'sync-online', online: false })
    relay.resetCallLog()
    const offlineUnlinked = await devC.call<SyncStatusSnapshot>({ type: 'sync-unlink' })
    expect(offlineUnlinked.paired).toBe(false)
    expect(offlineUnlinked.state).toBe('off')
    expect((await devC.syncStore.load())?.masterSecret).toBeNull()
    expect(relay.fetchCalls.filter((c) => c.method === 'POST')).toHaveLength(0)

    const devD = await bootWorkerRig({ relay, debounceMs: 60_000 })
    await devD.call<SyncEnableResult>({ type: 'sync-enable-new' })
    relay.resetCallLog()
    const deleted = await devD.call<SyncDeleteRemoteResult>({
      type: 'sync-delete-remote-and-unlink',
    })
    expect(deleted.remoteDeleted).toBe(true)
    expect(relay.fetchCalls.filter((c) => c.method === 'POST')).toHaveLength(0)
  })

  it('does not send device_left when disabled and still wipes locally when the presence POST fails', async () => {
    const relay = new FakeRelayHub()
    const devDisabled = await bootWorkerRig({ relay, debounceMs: 60_000 })
    await devDisabled.call<SyncEnableResult>({ type: 'sync-enable-new' })
    await devDisabled.call({ type: 'sync-disable' })
    relay.resetCallLog()
    const disabledUnlink = await devDisabled.call<SyncStatusSnapshot>({ type: 'sync-unlink' })
    expect(disabledUnlink.paired).toBe(false)
    expect(disabledUnlink.state).toBe('off')
    expect((await devDisabled.syncStore.load())?.masterSecret).toBeNull()
    expect(relay.fetchCalls.filter((c) => c.method === 'POST')).toHaveLength(0)

    const devFailing = await bootWorkerRig({ relay, debounceMs: 60_000 })
    await devFailing.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 540, endMin: 600, title: 'Survives failed left' },
    })
    await devFailing.call<SyncEnableResult>({ type: 'sync-enable-new' })
    relay.nextFetchError = new TypeError('relay down during device_left')
    const failedUnlink = await devFailing.call<SyncStatusSnapshot>({ type: 'sync-unlink' })
    expect(failedUnlink.paired).toBe(false)
    expect(failedUnlink.state).toBe('off')
    expect(devFailing.store.bySeq.size).toBe(1)
    expect((await devFailing.syncStore.load())?.masterSecret).toBeNull()
  })

  it('emits best-effort device_left for the old deviceId on local wipe while enabled/online', async () => {
    const relay = new FakeRelayHub()
    const devA = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })
    const devB = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const pairedB = await devB.call<SyncPairResult>({
      type: 'sync-pair',
      secret: enabled.masterSecretB64Url,
    })
    const oldBId = pairedB.status.deviceId!
    await devA.waitForStatus(
      (s) => s.peerCount === 2 && s.devices.some((d) => d.deviceId === oldBId),
      'A sees B before wipe',
    )

    await devB.call({ type: 'wipe' })
    const afterWipeB = await devB.call<SyncStatusSnapshot>({ type: 'sync-status' })
    expect(afterWipeB.deviceId).not.toBe(oldBId)
    expect(afterWipeB.paired).toBe(true)
    const afterWipeA = await devA.waitForStatus(
      (s) => !s.devices.some((d) => d.deviceId === oldBId),
      'A drops old B after wipe device_left',
    )
    expect(afterWipeA.peerCount).toBe(1)
    expect(afterWipeA.devices).toHaveLength(1)
  })

  it('ignores spoofed deviceId and malformed control payloads without breaking event sync', async () => {
    const relay = new FakeRelayHub()
    const devA = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })
    const devB = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const pairedB = await devB.call<SyncPairResult>({
      type: 'sync-pair',
      secret: enabled.masterSecretB64Url,
    })
    const activePeerId = pairedB.status.deviceId!
    await devA.waitForStatus(
      (s) =>
        s.peerCount === 2 &&
        s.devices.some((d) => d.deviceId === activePeerId && d.leftAt === null),
      'A sees active B before spoof attempts',
    )
    const peerId = 'maliciouspeer001'
    const seenAt = new Date(FIXED_NOW).toISOString()
    await postEncryptedChunk(relay, enabled.masterSecretB64Url, peerId, 1, {
      kind: 'device_hello',
      v: 1,
      deviceId: 'someoneelse0001',
      name: 'Spoofed',
      platform: 'desktop',
      seenAt,
    })
    await postEncryptedChunk(relay, enabled.masterSecretB64Url, peerId, 2, {
      kind: 'device_hello',
      v: 2,
      deviceId: peerId,
      name: 'Bad version',
      platform: 'desktop',
      seenAt,
    })
    await postEncryptedChunk(relay, enabled.masterSecretB64Url, peerId, 3, {
      kind: 'device_hello',
      v: 1,
      deviceId: peerId,
      name: ' \u0000 ',
      platform: 'desktop',
      seenAt,
    })
    await postEncryptedChunk(relay, enabled.masterSecretB64Url, peerId, 4, {
      kind: 'device_left',
      v: 1,
      deviceId: activePeerId,
      leftAt: seenAt,
    })
    await postEncryptedChunk(relay, enabled.masterSecretB64Url, activePeerId, 2, [
      {
        id: '01900000-0000-7000-8000-000000000202',
        ts: seenAt,
        kind: 'block.created',
        payload: JSON.stringify({
          dayKey: '2026-12-10',
          blockId: 'clean-block',
          startMin: 600,
          endMin: 660,
          title: 'Survives malformed control',
        }),
        schema: 1,
      },
    ])
    const status = await devA.call<SyncStatusSnapshot>({ type: 'sync-now' })
    expect(status.state).toBe('synced')
    expect(status.cursor).toBe(7)
    expect(status.devices.some((d) => d.deviceId === peerId)).toBe(false)
    expect(status.devices.some((d) => d.name === 'Spoofed')).toBe(false)
    expect(
      status.devices.some(
        (d) => d.deviceId === activePeerId && d.leftAt === null && d.isCurrent === false,
      ),
    ).toBe(true)
    expect(status.peerCount).toBe(2)
    const day = await devA.call<HttpReply<{ blocks: Array<{ title: string }> }>>({
      type: 'request',
      method: 'GET',
      path: '/api/day/2026-12-10',
    })
    expect(day.body.blocks.some((b) => b.title === 'Survives malformed control')).toBe(true)
  })

  it('rethrows corrupted JSON event chunks instead of silently skipping and advancing the cursor', async () => {
    const relay = new FakeRelayHub()
    const devA = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })
    await postEncryptedRawChunk(
      relay,
      enabled.masterSecretB64Url,
      'badjsonpeer0001',
      1,
      '{not valid json',
    )
    const status = await devA.call<SyncStatusSnapshot>({ type: 'sync-now' })
    expect(status.state).toBe('error')
    expect(status.lastError).toBeTruthy()
    expect(status.cursor).toBe(1)
    expect((await devA.syncStore.load())?.pulledCursor).toBe(1)
  })

  it('clamps future seenAt to now + 5 minutes and never regresses lastActiveAt', async () => {
    const relay = new FakeRelayHub()
    const devA = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })
    const peerId = 'futureclock0001'
    const clamped = new Date(FIXED_NOW + 5 * 60_000).toISOString()
    await postEncryptedChunk(relay, enabled.masterSecretB64Url, peerId, 1, {
      kind: 'device_hello',
      v: 1,
      deviceId: peerId,
      name: 'Future Clock',
      platform: 'desktop',
      seenAt: '2099-01-01T00:00:00.000Z',
    })
    let status = await devA.call<SyncStatusSnapshot>({ type: 'sync-now' })
    expect(status.devices.find((d) => d.deviceId === peerId)).toMatchObject({
      lastActiveAt: clamped,
      firstSeenAt: clamped,
    })

    await postEncryptedChunk(relay, enabled.masterSecretB64Url, peerId, 2, [
      {
        id: '01900000-0000-7000-8000-000000000203',
        ts: new Date(FIXED_NOW).toISOString(),
        kind: 'block.created',
        payload: JSON.stringify({
          dayKey: '2026-12-10',
          blockId: 'future-peer-block',
          startMin: 600,
          endMin: 660,
          title: 'Later event does not regress activity',
        }),
        schema: 1,
      },
    ])
    status = await devA.call<SyncStatusSnapshot>({ type: 'sync-now' })
    expect(status.devices.find((d) => d.deviceId === peerId)?.lastActiveAt).toBe(clamped)
  })

  it('does not let a stale device_hello resurrect a left peer', async () => {
    const relay = new FakeRelayHub()
    const devA = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })
    const peerId = 'stalehello0001'
    const t0 = FIXED_NOW
    const t1 = FIXED_NOW + 1_000
    const t2 = FIXED_NOW + 2_000
    await postEncryptedChunk(relay, enabled.masterSecretB64Url, peerId, 1, {
      kind: 'device_hello',
      v: 1,
      deviceId: peerId,
      name: 'Stale Peer',
      platform: 'desktop',
      seenAt: new Date(t0).toISOString(),
    })
    await postEncryptedChunk(relay, enabled.masterSecretB64Url, peerId, 2, {
      kind: 'device_left',
      v: 1,
      deviceId: peerId,
      leftAt: new Date(t1).toISOString(),
    })
    await postEncryptedChunk(relay, enabled.masterSecretB64Url, peerId, 3, {
      kind: 'device_hello',
      v: 1,
      deviceId: peerId,
      name: 'Stale Resurrection',
      platform: 'desktop',
      seenAt: new Date(t0).toISOString(),
    })
    let status = await devA.call<SyncStatusSnapshot>({ type: 'sync-now' })
    expect(status.devices.some((d) => d.deviceId === peerId)).toBe(false)
    expect(status.peerCount).toBe(1)
    const persisted = await devA.syncStore.load()
    expect(persisted?.devices[peerId]).toMatchObject({
      name: 'Stale Peer',
      leftAt: new Date(t1).toISOString(),
    })

    await postEncryptedChunk(relay, enabled.masterSecretB64Url, peerId, 4, {
      kind: 'device_hello',
      v: 1,
      deviceId: peerId,
      name: 'Returned Peer',
      platform: 'desktop',
      seenAt: new Date(t2).toISOString(),
    })
    status = await devA.call<SyncStatusSnapshot>({ type: 'sync-now' })
    expect(status.devices.find((d) => d.deviceId === peerId)).toMatchObject({
      name: 'Returned Peer',
      leftAt: null,
    })
    expect(status.peerCount).toBe(2)
  })

  it('never routes control chunks into events, Activity Log, SQLite replay, or archive data', async () => {
    const relay = new FakeRelayHub()
    const devA = await bootWorkerRig({ relay, debounceMs: 60_000 })
    await devA.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 540, endMin: 600, title: 'Only real task' },
    })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })
    const devB = await bootWorkerRig({ relay, debounceMs: 60_000 })
    await devB.call<SyncPairResult>({ type: 'sync-pair', secret: enabled.masterSecretB64Url })
    await devA.waitForStatus((s) => s.peerCount === 2, 'A sees B')
    const renamed = await devB.call<SyncStatusSnapshot>({
      type: 'sync-rename-device',
      name: 'ChunkProbeName',
    })
    await devA.waitForStatus(
      (s) => s.devices.some((d) => d.name === 'ChunkProbeName'),
      'A sees rename marker',
    )
    expect(renamed.deviceName).toBe('ChunkProbeName')

    const events = await devA.call<
      HttpReply<{ events: Array<{ kind: string; payload: string }>; count: number }>
    >({ type: 'request', method: 'GET', path: '/api/events' })
    expect(events.body.count).toBe(1)
    expect(events.body.events).toHaveLength(1)
    expect(events.body.events[0]!.kind).toBe('block.created')
    const eventsJson = JSON.stringify(events.body.events)
    expect(eventsJson).not.toContain('device_hello')
    expect(eventsJson).not.toContain('device_left')
    expect(eventsJson).not.toContain('ChunkProbeName')

    const log = await devA.call<HttpReply<{ entries: Array<{ sentence: string }> }>>({
      type: 'request',
      method: 'GET',
      path: '/api/day/2026-12-10/log',
    })
    expect(JSON.stringify(log.body)).not.toContain('ChunkProbeName')
    expect(JSON.stringify(log.body)).not.toContain('device_hello')

    const snapshot = await devA.call<
      HttpReply<{ events: unknown[]; count: number; bytes: Uint8Array }>
    >({ type: 'request', method: 'GET', path: '/api/snapshot' })
    expect(snapshot.body.count).toBe(1)
    expect(snapshot.body.events).toHaveLength(1)
    const sqliteText = new TextDecoder().decode(snapshot.body.bytes)
    expect(sqliteText).not.toContain('ChunkProbeName')
    expect(sqliteText).not.toContain('device_hello')
    expect(sqliteText).not.toContain('device_left')

    const archiveBytes = await buildArchive({
      events: snapshot.body.events as EventRow[],
      stateBytes: snapshot.body.bytes,
      exportedAt: new Date(FIXED_NOW),
    })
    const archiveText = new TextDecoder().decode(archiveBytes)
    expect(archiveText).not.toContain('ChunkProbeName')
    expect(archiveText).not.toContain('device_hello')
    expect(archiveText).not.toContain('device_left')
    const parsedArchive = await readArchive(archiveBytes)
    expect(parsedArchive.manifest.eventCount).toBe(1)
    expect(parsedArchive.events).toHaveLength(1)
    expect(parsedArchive.events[0]!.kind).toBe('block.created')
  })

  it('normalizes legacy persisted state missing deviceName/devices without losing state', async () => {
    const legacy = {
      version: 1,
      enabled: true,
      deleted: false,
      masterSecret: new Uint8Array(32).fill(7),
      mailboxId: 'mailbox_legacy_abcdefghijklmnop',
      deviceId: 'legacydevice0001',
      lastPushedSeq: 3,
      chunkSeq: 2,
      watermark: { serverCursor: 5, peers: { legacydevice0001: 2, oldpeer000001: 4 } },
      pulledCursor: 5,
      inFlightChunk: null,
      syncedEventIds: ['event-1'],
      pendingCount: 1,
      lastSyncedAt: '2026-12-10T09:00:00.000Z',
      lastError: null,
      rollbackReasons: [],
    }
    const store = new MemorySyncStore(legacy as unknown as PersistedSyncState)
    const loaded = await store.load()
    expect(loaded).not.toBeNull()
    expect(loaded!.enabled).toBe(true)
    expect(loaded!.deviceId).toBe('legacydevice0001')
    expect(loaded!.lastPushedSeq).toBe(3)
    expect(loaded!.chunkSeq).toBe(2)
    expect(loaded!.watermark).toEqual(legacy.watermark)
    expect(loaded!.pulledCursor).toBe(5)
    expect(loaded!.syncedEventIds).toEqual(['event-1'])
    expect(loaded!.pendingCount).toBe(1)
    expect(loaded!.deviceName).toBeTruthy()
    expect(loaded!.pendingHello).toBe(false)
    expect(loaded!.devices.legacydevice0001).toMatchObject({
      deviceId: 'legacydevice0001',
      name: loaded!.deviceName,
      leftAt: null,
    })
    expect(loaded!.devices.oldpeer000001).toMatchObject({
      deviceId: 'oldpeer000001',
      name: 'Paired device',
      platform: 'unknown',
      leftAt: null,
      hasEvents: true,
    })
  })

  it('keeps malformed persisted leftAt marked left, filters short legacy watermark peers, and preserves lastSyncedAt verbatim', async () => {
    const raw = {
      version: 1,
      enabled: true,
      deleted: false,
      masterSecret: new Uint8Array(32).fill(5),
      mailboxId: 'mailbox_legacy_abcdefghijklmnop',
      deviceId: 'legacydevice0001',
      deviceName: 'Legacy device',
      pendingHello: false,
      devices: {
        legacydevice0001: {
          deviceId: 'legacydevice0001',
          name: 'Legacy device',
          platform: 'desktop',
          firstSeenAt: '2026-12-10T09:00:00.000Z',
          lastActiveAt: '2026-12-10T09:00:00.000Z',
          leftAt: null,
        },
        peerleft000001: {
          deviceId: 'peerleft000001',
          name: 'Left peer',
          platform: 'mobile',
          firstSeenAt: '2026-12-10T09:00:00.000Z',
          lastActiveAt: '2026-12-10T09:00:00.000Z',
          leftAt: 'not-a-timestamp',
        },
      },
      lastPushedSeq: 0,
      chunkSeq: 0,
      watermark: {
        serverCursor: 0,
        peers: { short: 1, '  abc  ': 2, peerleft000001: 3 },
      },
      pulledCursor: 0,
      inFlightChunk: null,
      syncedEventIds: [],
      pendingCount: 0,
      lastSyncedAt: 'legacy timestamp kept verbatim',
      lastError: null,
      rollbackReasons: [],
    }
    const loaded = await new MemorySyncStore(raw as unknown as PersistedSyncState).load()
    expect(loaded).not.toBeNull()
    expect(loaded!.lastSyncedAt).toBe('legacy timestamp kept verbatim')
    expect(loaded!.watermark.peers).toEqual({ peerleft000001: 3 })
    expect(loaded!.devices.peerleft000001?.leftAt).toBe(new Date(FIXED_NOW).toISOString())
    expect(loaded!.devices.peerleft000001?.leftAt).not.toBeNull()
  })

  it('enable, pair, and rename preserve monotonic cursor and per-peer watermarks', async () => {
    const relay = new FakeRelayHub()
    const devA = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })
    const aId = enabled.status.deviceId!
    const storeA1 = await devA.syncStore.load()
    expect(storeA1?.watermark.serverCursor).toBe(1)
    expect(storeA1?.watermark.peers[aId]).toBe(1)

    const devB = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const pairedB = await devB.call<SyncPairResult>({
      type: 'sync-pair',
      secret: enabled.masterSecretB64Url,
    })
    const bId = pairedB.status.deviceId!
    const storeB1 = await devB.syncStore.load()
    expect(storeB1?.watermark.serverCursor).toBe(2)
    expect(storeB1?.watermark.peers[aId]).toBe(1)
    expect(storeB1?.watermark.peers[bId]).toBe(1)

    const statusA1 = await devA.waitForStatus((s) => s.peerCount === 2, 'A pulled B hello')
    expect(statusA1.cursor).toBe(2)
    const storeA2 = await devA.syncStore.load()
    expect(storeA2?.watermark.serverCursor).toBe(2)
    expect(storeA2?.watermark.peers[bId]).toBe(1)

    const renamedB = await devB.call<SyncStatusSnapshot>({
      type: 'sync-rename-device',
      name: 'Renamed B',
    })
    expect(renamedB.cursor).toBe(3)
    const statusA2 = await devA.waitForStatus(
      (s) => s.devices.some((d) => d.deviceId === bId && d.name === 'Renamed B'),
      'A pulled B rename hello',
    )
    expect(statusA2.cursor).toBe(3)
    expect(statusA2.cursor).toBeGreaterThanOrEqual(statusA1.cursor)
    expect(statusA2.rollbackReasons).toEqual([])
    const storeA3 = await devA.syncStore.load()
    expect(storeA3?.watermark.serverCursor).toBe(3)
    expect(storeA3?.watermark.peers[bId]).toBeGreaterThanOrEqual(2)
  })

  it('rejects reserved Object.prototype deviceId keys and bounds departed tombstones', async () => {
    expect(isSafeDeviceId('__proto__')).toBe(false)
    expect(isSafeDeviceId('constructor')).toBe(false)
    expect(isSafeDeviceId('prototype')).toBe(false)
    expect(isSafeDeviceId('toString')).toBe(false)
    expect(isSafeDeviceId('hasOwnProperty')).toBe(false)
    expect(isSafeDeviceId('device_safe_01')).toBe(true)

    const wm = advanceWatermark(
      { serverCursor: 1, peers: {} },
      { serverCursor: 2, peers: { constructor: 9, toString: 4, peer_valid_01: 3 } },
    )
    expect(Object.getPrototypeOf(wm.peers)).toBeNull()
    expect(wm.peers.peer_valid_01).toBe(3)
    expect(wm.peers.constructor).toBeUndefined()
    expect(wm.peers.toString).toBeUndefined()

    const devices: Record<string, { deviceId: string; lastActiveAt: string; leftAt: string | null }> = {}
    devices['own_device_01'] = {
      deviceId: 'own_device_01',
      lastActiveAt: '2026-12-22T10:00:00.000Z',
      leftAt: null,
    }
    devices['active_peer_01'] = {
      deviceId: 'active_peer_01',
      lastActiveAt: '2026-12-21T10:00:00.000Z',
      leftAt: null,
    }
    for (let i = 0; i < 60; i += 1) {
      const id = `departed_${String(i).padStart(4, '0')}`
      devices[id] = {
        deviceId: id,
        lastActiveAt: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString(),
        leftAt: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString(),
      }
    }
    const pruned = pruneDepartedDevices(devices, 'own_device_01')
    expect(Object.getPrototypeOf(pruned)).toBeNull()
    expect(pruned.own_device_01).toBeDefined()
    expect(pruned.active_peer_01).toBeDefined()
    expect(Object.keys(pruned).filter((id) => id.startsWith('departed_')).length).toBe(50)
    expect(pruned.departed_0059).toBeDefined()
    expect(pruned.departed_0000).toBeUndefined()

    const poisoned: Record<string, unknown> = {
      version: 1,
      enabled: false,
      deleted: false,
      masterSecret: null,
      mailboxId: null,
      deviceId: 'constructor',
      devices: {
        constructor: { deviceId: 'constructor', name: 'Bad', platform: 'desktop' },
        toString: { deviceId: 'toString', name: 'Bad2', platform: 'desktop' },
      },
      watermark: {
        serverCursor: 1,
        peers: { constructor: 5, toString: 2, good_peer_001: 4 },
      },
    }
    const loaded = await new MemorySyncStore(poisoned as unknown as PersistedSyncState).load()
    expect(loaded).not.toBeNull()
    expect(isSafeDeviceId(loaded!.deviceId)).toBe(true)
    expect(Object.getPrototypeOf(loaded!.watermark.peers)).toBeNull()
    expect(Object.keys(loaded!.watermark.peers)).toEqual(['good_peer_001'])
    expect(Object.getPrototypeOf(loaded!.devices)).toBeNull()
    expect(Object.hasOwn(loaded!.devices, 'constructor')).toBe(false)
    expect(Object.hasOwn(loaded!.devices, 'toString')).toBe(false)
  })
})

describe('sync device removal & key rotation', () => {
  it('Peer A removes Peer B: A and C drop B; B auto-unlinks with removedByPeer and keeps all local events', async () => {
    const relay = new FakeRelayHub()
    const devA = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })
    const devB = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const pairedB = await devB.call<SyncPairResult>({
      type: 'sync-pair',
      secret: enabled.masterSecretB64Url,
    })
    const devC = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const pairedC = await devC.call<SyncPairResult>({
      type: 'sync-pair',
      secret: enabled.masterSecretB64Url,
    })
    const bId = pairedB.status.deviceId!
    const cId = pairedC.status.deviceId!
    await devA.waitForStatus(
      (s) => s.peerCount === 3 && s.devices.some((d) => d.deviceId === bId),
      'A sees B and C',
    )
    await devC.waitForStatus((s) => s.peerCount === 3, 'C sees A/B/C')

    await devB.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 540, endMin: 600, title: 'B local history' },
    })
    await devB.call({ type: 'sync-now' })
    await waitFor(
      async () => {
        const res = await devA.call<HttpReply<{ blocks: Array<{ title: string }> }>>({
          type: 'request',
          method: 'GET',
          path: '/api/day/2026-12-10',
        })
        return res.body.blocks.map((b) => b.title)
      },
      (titles) => titles.includes('B local history'),
      'A receives B event',
    )
    const bStoreSizeBefore = devB.store.bySeq.size

    const statusA = await devA.call<SyncStatusSnapshot>({
      type: 'sync-remove-device',
      targetDeviceId: bId,
    })
    expect(statusA.devices.some((d) => d.deviceId === bId)).toBe(false)
    expect(statusA.peerCount).toBe(2)
    expect(statusA.devices.some((d) => d.deviceId === cId && !d.isCurrent)).toBe(true)
    expect((await devA.syncStore.load())?.devices[bId]?.leftAt).not.toBeNull()

    const statusC = await devC.waitForStatus(
      (s) => s.peerCount === 2 && !s.devices.some((d) => d.deviceId === bId),
      'C drops B after device_remove',
    )
    expect(statusC.devices.some((d) => d.deviceId === cId && d.isCurrent)).toBe(true)

    const statusB = await devB.waitForStatus(
      (s) => s.removedByPeer === true,
      'B auto-unlinks after peer removal',
    )
    expect(statusB.enabled).toBe(false)
    expect(statusB.paired).toBe(false)
    expect(statusB.mailboxId).toBeNull()
    expect(statusB.removedByPeer).toBe(true)
    expect(statusB.state).toBe('off')
    const storedB = await devB.syncStore.load()
    expect(storedB?.masterSecret).toBeNull()
    expect(storedB?.enabled).toBe(false)
    expect(storedB?.removedByPeer).toBe(true)

    // Local schedule/events survive intact on B and on A (and were not wiped).
    expect(devB.store.bySeq.size).toBe(bStoreSizeBefore)
    const dayB = await devB.call<HttpReply<{ blocks: Array<{ title: string }> }>>({
      type: 'request',
      method: 'GET',
      path: '/api/day/2026-12-10',
    })
    expect(dayB.body.blocks.map((b) => b.title)).toContain('B local history')
    const dayA = await devA.call<HttpReply<{ blocks: Array<{ title: string }> }>>({
      type: 'request',
      method: 'GET',
      path: '/api/day/2026-12-10',
    })
    expect(dayA.body.blocks.map((b) => b.title)).toContain('B local history')

    const freshStatusB = await devB.call<SyncStatusSnapshot>({ type: 'sync-status' })
    expect(freshStatusB.removedByPeer).toBe(true)
  })

  it('rejects spoofed, reserved-key, self-targeting, and untimestamped device_remove controls safely', async () => {
    const relay = new FakeRelayHub()
    const devA = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })
    const devB = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const pairedB = await devB.call<SyncPairResult>({
      type: 'sync-pair',
      secret: enabled.masterSecretB64Url,
    })
    const activePeerId = pairedB.status.deviceId!
    await devA.waitForStatus(
      (s) => s.peerCount === 2 && s.devices.some((d) => d.deviceId === activePeerId),
      'A sees B before spoof attempts',
    )
    const peerId = 'maliciouspeer001'
    const removedAt = new Date(FIXED_NOW).toISOString()
    await postEncryptedChunk(relay, enabled.masterSecretB64Url, peerId, 1, {
      kind: 'device_remove',
      v: 1,
      deviceId: activePeerId,
      targetDeviceId: activePeerId,
      removedAt,
    })
    await postEncryptedChunk(relay, enabled.masterSecretB64Url, peerId, 2, {
      kind: 'device_remove',
      v: 1,
      deviceId: peerId,
      targetDeviceId: '__proto__',
      removedAt,
    })
    await postEncryptedChunk(relay, enabled.masterSecretB64Url, peerId, 3, {
      kind: 'device_remove',
      v: 1,
      deviceId: peerId,
      targetDeviceId: 'constructor',
      removedAt,
    })
    await postEncryptedChunk(relay, enabled.masterSecretB64Url, peerId, 4, {
      kind: 'device_remove',
      v: 1,
      deviceId: peerId,
      targetDeviceId: peerId,
      removedAt,
    })
    await postEncryptedChunk(relay, enabled.masterSecretB64Url, peerId, 5, {
      kind: 'device_remove',
      v: 1,
      deviceId: peerId,
      targetDeviceId: activePeerId,
    })
    await postEncryptedChunk(relay, enabled.masterSecretB64Url, peerId, 6, {
      kind: 'device_remove',
      v: 2,
      deviceId: peerId,
      targetDeviceId: activePeerId,
      removedAt,
    })
    const status = await devA.call<SyncStatusSnapshot>({ type: 'sync-now' })
    expect(status.state).toBe('synced')
    expect(status.cursor).toBe(8)
    expect(status.removedByPeer).toBeUndefined()
    expect(status.devices.some((d) => d.deviceId === peerId)).toBe(false)
    expect(status.devices.some((d) => d.deviceId === activePeerId && d.leftAt === null)).toBe(true)
    expect(status.peerCount).toBe(2)
  })

  it('removeDevice and rotateKey reject invalid, unpaired, self, disabled, and offline calls cleanly', async () => {
    const relay = new FakeRelayHub()
    const dev = await bootWorkerRig({ relay, debounceMs: 60_000 })
    await expect(
      dev.call({ type: 'sync-remove-device', targetDeviceId: 'somepeer00001' }),
    ).rejects.toThrow(/not paired/i)
    await expect(dev.call({ type: 'sync-rotate-key' })).rejects.toThrow(/not paired/i)

    const enabled = await dev.call<SyncEnableResult>({ type: 'sync-enable-new' })
    const selfId = enabled.status.deviceId!
    await expect(
      dev.call({ type: 'sync-remove-device', targetDeviceId: selfId }),
    ).rejects.toThrow('Cannot remove the current device; use Unlink instead.')
    await expect(
      dev.call({ type: 'sync-remove-device', targetDeviceId: '__proto__' }),
    ).rejects.toThrow(/Invalid device ID/i)

    const devB = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const pairedB = await devB.call<SyncPairResult>({
      type: 'sync-pair',
      secret: enabled.masterSecretB64Url,
    })
    const bId = pairedB.status.deviceId!
    await dev.call({ type: 'sync-online', online: false })
    await expect(
      dev.call({ type: 'sync-remove-device', targetDeviceId: bId }),
    ).rejects.toThrow('Reconnect to the relay to remove a device.')
    await expect(dev.call({ type: 'sync-rotate-key' })).rejects.toThrow(
      'Reconnect to the relay before rotating your Sync Key.',
    )
    await dev.call({ type: 'sync-online', online: true })
    await dev.call({ type: 'sync-disable' })
    await expect(
      dev.call({ type: 'sync-remove-device', targetDeviceId: bId }),
    ).rejects.toThrow(/disabled/i)
  })

  it('rotateKey uploads all local events + device_hello to a new mailbox, deletes old mailbox, and lets a new peer restore history', async () => {
    const relay = new FakeRelayHub()
    const devA = await bootWorkerRig({ relay, debounceMs: 60_000 })
    await devA.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 540, endMin: 600, title: 'Before enable' },
    })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })
    const oldMailboxId = enabled.mailboxId
    const oldDeviceId = enabled.status.deviceId!
    await devA.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 600, endMin: 660, title: 'After enable' },
    })
    await devA.call({ type: 'sync-now' })
    const devB = await bootWorkerRig({ relay, debounceMs: 60_000 })
    await devB.call<SyncPairResult>({
      type: 'sync-pair',
      secret: enabled.masterSecretB64Url,
    })
    await devA.waitForStatus((s) => s.peerCount === 2, 'A sees B before rotation')
    await devB.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 660, endMin: 720, title: 'From B before rotation' },
    })
    await devB.call({ type: 'sync-now' })
    await waitFor(
      async () => {
        const res = await devA.call<HttpReply<{ blocks: Array<{ title: string }> }>>({
          type: 'request',
          method: 'GET',
          path: '/api/day/2026-12-10',
        })
        return res.body.blocks.map((b) => b.title)
      },
      (titles) => titles.includes('From B before rotation'),
      'A pulls B event before rotation',
    )
    await devA.call({ type: 'sync-now' })
    const oldSecret = (await devA.syncStore.load())!.masterSecret
    expect(oldSecret).not.toBeNull()

    const rotated = await devA.call<SyncRotateKeyResult>({ type: 'sync-rotate-key' })
    expect(rotated.oldMailboxDeleted).toBe(true)
    expect(rotated.mailboxId).not.toBe(oldMailboxId)
    expect(rotated.recoveryPhrase.split(' ')).toHaveLength(24)
    expect(rotated.status.state).toBe('synced')
    expect(rotated.status.enabled).toBe(true)
    expect(rotated.status.paired).toBe(true)
    expect(rotated.status.mailboxId).toBe(rotated.mailboxId)
    expect(rotated.status.deviceId).not.toBe(oldDeviceId)
    expect(rotated.status.pendingCount).toBe(0)
    expect(rotated.status.lastError).toBeNull()
    expect(rotated.status.devices).toHaveLength(1)
    expect(rotated.status.devices[0]).toMatchObject({
      deviceId: rotated.status.deviceId,
      isCurrent: true,
    })

    const afterStore = await devA.syncStore.load()
    expect(afterStore?.mailboxId).toBe(rotated.mailboxId)
    expect(afterStore?.deviceId).toBe(rotated.status.deviceId)
    expect(afterStore?.enabled).toBe(true)
    expect(afterStore?.deleted).toBe(false)
    expect(afterStore?.removedByPeer).toBe(false)
    expect(afterStore?.masterSecret).not.toBeNull()
    expect(toBase64Url(afterStore!.masterSecret!)).toBe(rotated.masterSecretB64Url)
    expect(toBase64Url(oldSecret!)).toBe(enabled.masterSecretB64Url)
    expect(afterStore?.lastPushedSeq).toBe(3)
    expect(afterStore?.chunkSeq).toBe(2)
    expect(afterStore?.inFlightChunk).toBeNull()

    const newDb = relay.getMailboxDb(rotated.mailboxId)
    expect(newDb).not.toBeNull()
    expect((newDb!.prepare('SELECT COUNT(*) AS n FROM chunks').get() as { n: number }).n).toBe(
      afterStore!.chunkSeq,
    )
    const newRaw = JSON.stringify(newDb!.prepare('SELECT * FROM chunks').all())
    for (const title of ['Before enable', 'After enable', 'From B before rotation']) {
      expect(newRaw).not.toContain(title)
    }
    const oldDb = relay.getMailboxDb(oldMailboxId)!
    expect((oldDb.prepare('SELECT COUNT(*) AS n FROM chunks').get() as { n: number }).n).toBe(0)
    const oldDeleted = oldDb
      .prepare("SELECT value FROM meta WHERE key = 'deleted'")
      .get() as { value?: string } | undefined
    expect(oldDeleted?.value).toBe('1')

    const deletedB = await devB.waitForStatus(
      (s) => s.state === 'deleted' && s.deleted === true,
      'B sees old mailbox deleted',
    )
    expect(deletedB.enabled).toBe(false)
    relay.resetCallLog()
    await devB.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 720, endMin: 780, title: 'Must not sync after rotation' },
    })
    const afterWriteStatus = await devB.call<SyncStatusSnapshot>({ type: 'sync-now' })
    expect(afterWriteStatus.state).toBe('deleted')
    expect(relay.fetchCalls).toHaveLength(0)

    const devC = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const pairedC = await devC.call<SyncPairResult>({
      type: 'sync-pair',
      secret: rotated.recoveryPhrase,
    })
    expect(pairedC.status.mailboxId).toBe(rotated.mailboxId)
    expect(pairedC.merged).toBe(3)
    const dayC = await devC.call<HttpReply<{ blocks: Array<{ title: string }> }>>({
      type: 'request',
      method: 'GET',
      path: '/api/day/2026-12-10',
    })
    expect(dayC.body.blocks.map((b) => b.title).sort()).toEqual([
      'After enable',
      'Before enable',
      'From B before rotation',
    ])
  })

  it('rotateKey failure safety: upload failure keeps old mailbox/pairing intact; old mailbox DELETE failure reports false and still rotates', async () => {
    const relay = new FakeRelayHub()
    const devA = await bootWorkerRig({ relay, debounceMs: 60_000 })
    await devA.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 540, endMin: 600, title: 'Keep old mailbox' },
    })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })
    const oldMailboxId = enabled.mailboxId
    const oldDeviceId = enabled.status.deviceId!
    const devB = await bootWorkerRig({ relay, debounceMs: 60_000 })
    await devB.call<SyncPairResult>({
      type: 'sync-pair',
      secret: enabled.masterSecretB64Url,
    })
    await devA.waitForStatus((s) => s.peerCount === 2, 'A sees B before failed rotation')

    let newPosts = 0
    relay.interceptFetch = async (req, next) => {
      if (req.method === 'POST' && req.url.includes('/chunks') && !req.url.includes(oldMailboxId)) {
        newPosts += 1
        if (newPosts === 2) {
          return new Response(JSON.stringify({ error: 'simulated_upload_failure' }), {
            status: 503,
          })
        }
      }
      return next()
    }
    await expect(devA.call({ type: 'sync-rotate-key' })).rejects.toThrow(
      /Could not rotate Sync Key/i,
    )
    relay.interceptFetch = null
    expect(newPosts).toBe(2)

    const oldDb = relay.getMailboxDb(oldMailboxId)!
    expect(
      (oldDb.prepare('SELECT COUNT(*) AS n FROM chunks').get() as { n: number }).n,
    ).toBeGreaterThanOrEqual(1)
    const oldDeleted = oldDb
      .prepare("SELECT value FROM meta WHERE key = 'deleted'")
      .get() as { value?: string } | undefined
    expect(oldDeleted).toBeUndefined()

    const afterFailStore = await devA.syncStore.load()
    expect(afterFailStore?.mailboxId).toBe(oldMailboxId)
    expect(afterFailStore?.deviceId).toBe(oldDeviceId)
    expect(afterFailStore?.enabled).toBe(true)
    expect(afterFailStore?.masterSecret).not.toBeNull()
    expect(toBase64Url(afterFailStore!.masterSecret!)).toBe(enabled.masterSecretB64Url)
    const statusAfterFail = await devA.call<SyncStatusSnapshot>({ type: 'sync-status' })
    expect(statusAfterFail.paired).toBe(true)
    expect(statusAfterFail.enabled).toBe(true)
    expect(statusAfterFail.mailboxId).toBe(oldMailboxId)
    expect(statusAfterFail.deviceId).toBe(oldDeviceId)

    await devA.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: {
        day: '2026-12-10',
        startMin: 600,
        endMin: 660,
        title: 'After failed rotation still old',
      },
    })
    await devA.call({ type: 'sync-now' })
    await devB.call({ type: 'sync-now' })
    const dayB = await devB.call<HttpReply<{ blocks: Array<{ title: string }> }>>({
      type: 'request',
      method: 'GET',
      path: '/api/day/2026-12-10',
    })
    expect(dayB.body.blocks.map((b) => b.title)).toContain('After failed rotation still old')
    expect(dayB.body.blocks.map((b) => b.title)).toContain('Keep old mailbox')

    relay.interceptFetch = async (req, next) => {
      if (req.method === 'DELETE' && req.url.includes(oldMailboxId)) {
        return new Response(JSON.stringify({ error: 'delete_failed' }), { status: 500 })
      }
      return next()
    }
    const rotated = await devA.call<SyncRotateKeyResult>({ type: 'sync-rotate-key' })
    relay.interceptFetch = null
    expect(rotated.oldMailboxDeleted).toBe(false)
    expect(rotated.status.mailboxId).toBe(rotated.mailboxId)
    expect(rotated.status.state).toBe('synced')
    expect(rotated.status.enabled).toBe(true)
    const newDb = relay.getMailboxDb(rotated.mailboxId)
    expect(newDb).not.toBeNull()
    expect(
      (newDb!.prepare('SELECT COUNT(*) AS n FROM chunks').get() as { n: number }).n,
    ).toBeGreaterThanOrEqual(2)
    expect(
      (oldDb.prepare('SELECT COUNT(*) AS n FROM chunks').get() as { n: number }).n,
    ).toBeGreaterThanOrEqual(1)
  })

  it('re-pairing or enabling new sync clears removedByPeer back to false and legacy records default it false', async () => {
    const legacy = {
      version: 1,
      enabled: false,
      deleted: false,
      masterSecret: null,
      mailboxId: null,
      deviceId: 'legacydevice0001',
      deviceName: 'Legacy',
      pendingHello: false,
      devices: {},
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
    }
    const legacyLoaded = await new MemorySyncStore(
      legacy as unknown as PersistedSyncState,
    ).load()
    expect(legacyLoaded?.removedByPeer).toBe(false)
    const trueLoaded = await new MemorySyncStore({
      ...legacy,
      removedByPeer: true,
    } as unknown as PersistedSyncState).load()
    expect(trueLoaded?.removedByPeer).toBe(true)

    const relay = new FakeRelayHub()
    const devA = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })
    const devB = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const pairedB = await devB.call<SyncPairResult>({
      type: 'sync-pair',
      secret: enabled.masterSecretB64Url,
    })
    const bId = pairedB.status.deviceId!
    await devA.waitForStatus((s) => s.peerCount === 2, 'A sees B')
    await devA.call({ type: 'sync-remove-device', targetDeviceId: bId })
    const removedB = await devB.waitForStatus(
      (s) => s.removedByPeer === true,
      'B removedByPeer',
    )
    expect(removedB.removedByPeer).toBe(true)

    const repaired = await devB.call<SyncPairResult>({
      type: 'sync-pair',
      secret: enabled.masterSecretB64Url,
    })
    expect(repaired.status.removedByPeer).toBeUndefined()
    expect((await devB.syncStore.load())?.removedByPeer).toBe(false)

    const bId2 = repaired.status.deviceId!
    await devA.waitForStatus(
      (s) => s.devices.some((d) => d.deviceId === bId2),
      'A sees repaired B',
    )
    await devA.call({ type: 'sync-remove-device', targetDeviceId: bId2 })
    await devB.waitForStatus(
      (s) => s.removedByPeer === true && s.deviceId === null,
      'B removed again',
    )
    const enabledAgain = await devB.call<SyncEnableResult>({ type: 'sync-enable-new' })
    expect(enabledAgain.status.removedByPeer).toBeUndefined()
    expect((await devB.syncStore.load())?.removedByPeer).toBe(false)
  })

  it('removeDevice flushes a pre-existing inFlightChunk before sending device_remove', async () => {
    const relay = new FakeRelayHub()
    const devA = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })
    const devB = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const pairedB = await devB.call<SyncPairResult>({
      type: 'sync-pair',
      secret: enabled.masterSecretB64Url,
    })
    const bId = pairedB.status.deviceId!
    await devA.waitForStatus((s) => s.peerCount === 2, 'A sees B')
    await devB.call({ type: 'sync-online', online: false })

    await devA.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 540, endMin: 600, title: 'Pending before remove' },
    })
    relay.dropNextPostResponse = true
    await devA.call({ type: 'sync-now' })
    const priorFlight = (await devA.syncStore.load())?.inFlightChunk
    expect(priorFlight).toBeTruthy()
    expect(priorFlight!.eventIds).toHaveLength(1)
    relay.resetCallLog()

    const statusA = await devA.call<SyncStatusSnapshot>({
      type: 'sync-remove-device',
      targetDeviceId: bId,
    })
    expect(statusA.peerCount).toBe(1)
    expect(statusA.devices.some((d) => d.deviceId === bId)).toBe(false)
    const posts = relay.fetchCalls.filter((c) => c.method === 'POST')
    expect(posts).toHaveLength(2)
    const firstBody = JSON.parse(posts[0]!.bodyText!)
    const secondBody = JSON.parse(posts[1]!.bodyText!)
    expect(firstBody.deviceId).toBe(priorFlight!.deviceId)
    expect(firstBody.chunkSeq).toBe(priorFlight!.chunkSeq)
    expect(firstBody.iv).toBe(priorFlight!.iv)
    expect(firstBody.ciphertext).toBe(priorFlight!.ciphertext)
    expect(posts[0]!.status).toBe(200)
    expect(secondBody.chunkSeq).toBe(priorFlight!.chunkSeq + 1)
    expect(posts[1]!.status).toBe(201)
    expect((await devA.syncStore.load())?.inFlightChunk).toBeNull()

    await devB.call({ type: 'sync-online', online: true })
    const removedB = await devB.waitForStatus(
      (s) => s.removedByPeer === true,
      'B auto-unlinks after prior event + removal',
    )
    expect(removedB.removedByPeer).toBe(true)
    const dayB = await devB.call<HttpReply<{ blocks: Array<{ title: string }> }>>({
      type: 'request',
      method: 'GET',
      path: '/api/day/2026-12-10',
    })
    expect(dayB.body.blocks.map((b) => b.title)).toContain('Pending before remove')
  })

  it('merges same-page event chunks before auto-unlinking on self-targeting device_remove and preserves deviceName', async () => {
    const relay = new FakeRelayHub()
    const devA = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })
    const aId = enabled.status.deviceId!
    const devB = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const pairedB = await devB.call<SyncPairResult>({
      type: 'sync-pair',
      secret: enabled.masterSecretB64Url,
    })
    const bId = pairedB.status.deviceId!
    const bName = pairedB.status.deviceName!
    await devB.call({ type: 'sync-online', online: false })
    const removedAt = new Date(FIXED_NOW).toISOString()

    await postEncryptedChunk(relay, enabled.masterSecretB64Url, aId, 2, [
      {
        id: '01900000-0000-7000-8000-000000000301',
        ts: removedAt,
        kind: 'block.created',
        payload: JSON.stringify({
          dayKey: '2026-12-10',
          blockId: 'same-page-block',
          startMin: 540,
          endMin: 600,
          title: 'Same page remote event',
        }),
        schema: 1,
      },
    ])
    await postEncryptedChunk(relay, enabled.masterSecretB64Url, aId, 3, {
      kind: 'device_remove',
      v: 1,
      deviceId: aId,
      targetDeviceId: bId,
      removedAt,
    })
    const sizeBefore = devB.store.bySeq.size
    await devB.call({ type: 'sync-online', online: true })
    const statusB = await devB.waitForStatus(
      (s) => s.removedByPeer === true,
      'B auto-unlinks after same-page event + remove',
    )
    expect(statusB.deviceId).not.toBe(bId)
    expect(statusB.deviceName).toBe(bName)
    expect(statusB.enabled).toBe(false)
    expect(statusB.paired).toBe(false)
    expect(statusB.state).toBe('off')
    expect(devB.store.bySeq.size).toBe(sizeBefore + 1)
    const dayB = await devB.call<HttpReply<{ blocks: Array<{ title: string }> }>>({
      type: 'request',
      method: 'GET',
      path: '/api/day/2026-12-10',
    })
    expect(dayB.body.blocks.map((b) => b.title)).toContain('Same page remote event')
    const persisted = await devB.syncStore.load()
    expect(persisted?.removedByPeer).toBe(true)
    expect(persisted?.deviceName).toBe(bName)
    expect(persisted?.deviceId).not.toBe(bId)
  })

  it('rotateKey persist failure leaves in-memory refs and old mailbox intact and never deletes old mailbox', async () => {
    const relay = new FakeRelayHub()
    const syncStore = new MemorySyncStore()
    const devA = await bootWorkerRig({ relay, syncStore, debounceMs: 60_000 })
    await devA.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 540, endMin: 600, title: 'Persist fail event' },
    })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })
    const oldMailboxId = enabled.mailboxId
    const oldDeviceId = enabled.status.deviceId!
    const devB = await bootWorkerRig({ relay, debounceMs: 60_000 })
    await devB.call<SyncPairResult>({
      type: 'sync-pair',
      secret: enabled.masterSecretB64Url,
    })
    await devA.waitForStatus((s) => s.peerCount === 2, 'A sees B')
    await devA.call({ type: 'sync-now' })
    const oldDb = relay.getMailboxDb(oldMailboxId)!
    const chunksBefore = (oldDb.prepare('SELECT COUNT(*) AS n FROM chunks').get() as { n: number }).n
    relay.resetCallLog()
    const saveSpy = vi
      .spyOn(syncStore, 'save')
      .mockRejectedValueOnce(new Error('simulated persist failure'))

    await expect(devA.call({ type: 'sync-rotate-key' })).rejects.toThrow(
      /Could not save rotated Sync Key state/i,
    )
    saveSpy.mockRestore()
    expect(relay.fetchCalls.filter((c) => c.method === 'DELETE')).toHaveLength(0)

    const status = await devA.call<SyncStatusSnapshot>({ type: 'sync-status' })
    expect(status.mailboxId).toBe(oldMailboxId)
    expect(status.deviceId).toBe(oldDeviceId)
    expect(status.paired).toBe(true)
    expect(status.enabled).toBe(true)
    const secrets = await devA.call<SyncSecretsExport>({ type: 'sync-export-secrets' })
    expect(secrets.masterSecretB64Url).toBe(enabled.masterSecretB64Url)
    expect(secrets.mailboxId).toBe(oldMailboxId)
    const stored = await devA.syncStore.load()
    expect(stored?.mailboxId).toBe(oldMailboxId)
    expect(stored?.deviceId).toBe(oldDeviceId)
    expect(stored?.masterSecret).not.toBeNull()
    expect(toBase64Url(stored!.masterSecret!)).toBe(enabled.masterSecretB64Url)
    const oldDeleted = oldDb
      .prepare("SELECT value FROM meta WHERE key = 'deleted'")
      .get() as { value?: string } | undefined
    expect(oldDeleted).toBeUndefined()
    expect(
      (oldDb.prepare('SELECT COUNT(*) AS n FROM chunks').get() as { n: number }).n,
    ).toBe(chunksBefore)
  })

  it('rotateKey pushes a replaced log after a concurrent onLocalReplaced mid-upload', async () => {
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
        createWebSocket: relay.createWebSocket,
        relayBaseUrl: `${relay.origin}/api/sync`,
        now: () => FIXED_NOW,
        debounceMs: 60_000,
      },
      {
        version: 1,
        enabled: false,
        deleted: false,
        removedByPeer: false,
        masterSecret: null,
        mailboxId: null,
        deviceId: engineA.deviceId,
        deviceName: 'Test browser',
        pendingHello: false,
        devices: {},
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
      await engineA.appendMany([
        {
          id: '01900000-0000-7000-8000-000000000401',
          ts: new Date(FIXED_NOW).toISOString(),
          kind: 'block.created',
          payload: {
            dayKey: '2026-12-10',
            blockId: 'before-replace',
            startMin: 540,
            endMin: 600,
            title: 'Before replace',
          },
          schema: 1,
        },
      ])
      const enabled = await runtimeA.enableNew()
      const oldMailboxId = enabled.mailboxId
      let triggered = false
      relay.interceptFetch = async (req, next) => {
        if (
          !triggered &&
          req.method === 'POST' &&
          req.url.includes('/chunks') &&
          !req.url.includes(oldMailboxId)
        ) {
          triggered = true
          await engineA.replaceAll([
            {
              id: '01900000-0000-7000-8000-000000000402',
              ts: new Date(FIXED_NOW + 1_000).toISOString(),
              kind: 'block.created',
              payload: {
                dayKey: '2026-12-10',
                blockId: 'replaced-block',
                startMin: 600,
                endMin: 660,
                title: 'Replaced log event',
              },
              schema: 1,
            },
          ])
          runtimeA.onLocalReplaced()
        }
        return next()
      }
      const rotated = await runtimeA.rotateKey()
      relay.interceptFetch = null
      expect(triggered).toBe(true)
      expect(rotated.oldMailboxDeleted).toBe(true)
      expect(rotated.status.pendingCount).toBe(0)
      const newDb = relay.getMailboxDb(rotated.mailboxId)
      expect(newDb).not.toBeNull()
      expect(
        (newDb!.prepare('SELECT COUNT(*) AS n FROM chunks').get() as { n: number }).n,
      ).toBeGreaterThanOrEqual(3)

      const devC = await bootWorkerRig({ relay, debounceMs: 60_000 })
      const pairedC = await devC.call<SyncPairResult>({
        type: 'sync-pair',
        secret: rotated.masterSecretB64Url,
      })
      expect(pairedC.merged).toBeGreaterThanOrEqual(2)
      const dayC = await devC.call<HttpReply<{ blocks: Array<{ title: string }> }>>({
        type: 'request',
        method: 'GET',
        path: '/api/day/2026-12-10',
      })
      const titles = dayC.body.blocks.map((b) => b.title)
      expect(titles).toContain('Replaced log event')
    } finally {
      relay.interceptFetch = null
      runtimeA.close()
    }
  })

  it('rotateKey rejects disabled and rollback-warning states, and removeDevice rejects HTTP 410 cleanly', async () => {
    const relay = new FakeRelayHub()
    const devA = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })
    await devA.call({ type: 'sync-disable' })
    await expect(devA.call({ type: 'sync-rotate-key' })).rejects.toThrow(/disabled/i)
    await devA.call({ type: 'sync-resume' })

    await devA.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 540, endMin: 600, title: 'Before rollback' },
    })
    await devA.call({ type: 'sync-now' })
    relay.rollbackMailbox(enabled.mailboxId, 1)
    const warned = await devA.call<SyncStatusSnapshot>({ type: 'sync-now' })
    expect(warned.state).toBe('rollback-warning')
    await expect(devA.call({ type: 'sync-rotate-key' })).rejects.toThrow(/rollback warning/i)

    const relay2 = new FakeRelayHub()
    const devB = await bootWorkerRig({ relay: relay2, debounceMs: 60_000 })
    const enabledB = await devB.call<SyncEnableResult>({ type: 'sync-enable-new' })
    const devC = await bootWorkerRig({ relay: relay2, debounceMs: 60_000 })
    const pairedC = await devC.call<SyncPairResult>({
      type: 'sync-pair',
      secret: enabledB.masterSecretB64Url,
    })
    const cId = pairedC.status.deviceId!
    await devB.waitForStatus((s) => s.peerCount === 2, 'B sees C')
    relay2.interceptFetch = async (req, next) => {
      if (req.method === 'POST' && req.url.includes('/chunks')) {
        return new Response(JSON.stringify({ error: 'mailbox_deleted', deleted: true }), {
          status: 410,
        })
      }
      return next()
    }
    await expect(
      devB.call({ type: 'sync-remove-device', targetDeviceId: cId }),
    ).rejects.toThrow('This synced mailbox was deleted on another device.')
    relay2.interceptFetch = null
    const statusB = await devB.call<SyncStatusSnapshot>({ type: 'sync-status' })
    expect(statusB.deleted).toBe(true)
    expect(statusB.state).toBe('deleted')
    expect((await devB.syncStore.load())?.devices[cId]?.leftAt).toBeNull()
  })

  it('rotateKey ignores mid-rotation visibility/online reconnects so deleting the old mailbox cannot mark the new state deleted', async () => {
    const relay = new FakeRelayHub()
    const devA = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })
    await devA.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 600, endMin: 660, title: 'Rotation WS guard' },
    })
    await devA.call({ type: 'sync-now' })

    let triggeredVisibility = false
    relay.interceptFetch = async (req, next) => {
      if (
        !triggeredVisibility &&
        req.method === 'POST' &&
        req.url.includes('/chunks') &&
        !req.url.includes(enabled.mailboxId)
      ) {
        triggeredVisibility = true
        await devA.call({ type: 'sync-visibility', visible: true })
        await devA.call({ type: 'sync-online', online: true })
      }
      return next()
    }

    try {
      const rotated = await devA.call<SyncRotateKeyResult>({ type: 'sync-rotate-key' })
      expect(triggeredVisibility).toBe(true)
      expect(rotated.oldMailboxDeleted).toBe(true)
      expect(rotated.status.deleted).toBe(false)
      expect(rotated.status.state).toBe('synced')
      expect(rotated.status.mailboxId).toBe(rotated.mailboxId)
      expect(rotated.mailboxId).not.toBe(enabled.mailboxId)

      const afterStatus = await devA.call<SyncStatusSnapshot>({ type: 'sync-status' })
      expect(afterStatus.deleted).toBe(false)
      expect(afterStatus.state).toBe('synced')
      expect(afterStatus.mailboxId).toBe(rotated.mailboxId)
    } finally {
      relay.interceptFetch = null
    }
  })

  it('enforces the 3-device cap on pair without merging remote data, and frees slots on removeDevice and unlink', async () => {
    const relay = new FakeRelayHub()
    const devA = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const enabled = await devA.call<SyncEnableResult>({ type: 'sync-enable-new' })
    await devA.call({
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 540, endMin: 600, title: 'Three-device limit block' },
    })
    await devA.call({ type: 'sync-now' })

    const devB = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const pairedB = await devB.call<SyncPairResult>({
      type: 'sync-pair',
      secret: enabled.masterSecretB64Url,
    })
    expect(pairedB.status.paired).toBe(true)

    const devC = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const pairedC = await devC.call<SyncPairResult>({
      type: 'sync-pair',
      secret: enabled.masterSecretB64Url,
    })
    expect(pairedC.status.paired).toBe(true)
    const cId = pairedC.status.deviceId!
    await devA.waitForStatus((s) => s.peerCount === 3, 'A sees 3 active devices')

    // 4th device is rejected BEFORE merging remote events or mutating local state
    const devD = await bootWorkerRig({ relay, debounceMs: 60_000 })
    await expect(
      devD.call({ type: 'sync-pair', secret: enabled.masterSecretB64Url }),
    ).rejects.toThrow(/already has 3 paired devices/i)
    const statusD = await devD.call<SyncStatusSnapshot>({ type: 'sync-status' })
    expect(statusD.paired).toBe(false)
    const dayD = await devD.call<HttpReply<{ blocks: Array<{ title: string }> }>>({
      type: 'request',
      method: 'GET',
      path: '/api/day/2026-12-10',
    })
    expect(dayD.body.blocks).toHaveLength(0)

    // Remove Device C -> frees slot on relay immediately -> Device D can pair cleanly
    await devA.call({ type: 'sync-remove-device', targetDeviceId: cId })
    const pairedD = await devD.call<SyncPairResult>({
      type: 'sync-pair',
      secret: enabled.masterSecretB64Url,
    })
    expect(pairedD.status.paired).toBe(true)
    const dayDAfter = await devD.call<HttpReply<{ blocks: Array<{ title: string }> }>>({
      type: 'request',
      method: 'GET',
      path: '/api/day/2026-12-10',
    })
    expect(dayDAfter.body.blocks.map((b) => b.title)).toContain('Three-device limit block')

    // Device B unlinks -> frees slot -> Device E can pair cleanly
    await devB.call({ type: 'sync-unlink' })
    const devE = await bootWorkerRig({ relay, debounceMs: 60_000 })
    const pairedE = await devE.call<SyncPairResult>({
      type: 'sync-pair',
      secret: enabled.masterSecretB64Url,
    })
    expect(pairedE.status.paired).toBe(true)

    // Offline 4th device pairs while offline, then comes online -> unlinks cleanly without merging remote data
    const devF = await bootWorkerRig({ relay, debounceMs: 60_000 })
    await devF.call({ type: 'sync-online', online: false })
    await devF.call({ type: 'sync-pair', secret: enabled.masterSecretB64Url })
    const afterOnlineF = await devF.call<SyncStatusSnapshot>({ type: 'sync-online', online: true })
    expect(afterOnlineF.paired).toBe(false)
    expect(afterOnlineF.lastError).toMatch(/already has 3 paired devices/i)
    const dayF = await devF.call<HttpReply<{ blocks: Array<{ title: string }> }>>({
      type: 'request',
      method: 'GET',
      path: '/api/day/2026-12-10',
    })
    expect(dayF.body.blocks).toHaveLength(0)

    // removeDevice fails honestly if relay slot DELETE fails (does not falsely drop peer locally)
    const eId = pairedE.status.deviceId!
    await devA.waitForStatus((s) => s.devices.some((d) => d.deviceId === eId), 'A sees E')
    relay.interceptFetch = async (req, next) => {
      if (req.method === 'DELETE' && req.url.includes(`/devices/${encodeURIComponent(eId)}`)) {
        return new Response(JSON.stringify({ error: 'temporary_failure' }), { status: 503 })
      }
      return next()
    }
    try {
      await expect(
        devA.call({ type: 'sync-remove-device', targetDeviceId: eId }),
      ).rejects.toThrow(/freeing its relay slot failed/i)
      const statusAAfter = await devA.call<SyncStatusSnapshot>({ type: 'sync-status' })
      expect(statusAAfter.devices.some((d) => d.deviceId === eId && d.leftAt === null)).toBe(true)
    } finally {
      relay.interceptFetch = null
    }
  })
})
