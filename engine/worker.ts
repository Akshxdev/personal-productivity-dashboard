import { Engine } from './engine'
import { openJournal } from './journal'
import { createRouter, serialQueue } from './router.mjs'
import type { EngineRequest, EngineResponse } from './protocol'
import type { SyncStatusSnapshot } from '../core/sync-types'
import {
  MemorySyncStore,
  createDefaultSyncState,
  deviceStatusFromPersisted,
  newLocalDeviceId,
  openSyncStore,
  type PersistedSyncState,
  type SyncStore,
} from './sync/store'
import { sanitizeDeviceName } from './sync/device-info'
import type { SyncRuntime, SyncWebSocketLike } from './sync/runtime'

/** The part of the router the worker drives. */
interface Router {
  handle(request: {
    readonly method: string
    readonly path: string
    readonly body?: unknown
    readonly actor?: 'agent'
  }): Promise<{
    readonly status: number
    readonly body: unknown
    readonly transfer?: readonly Transferable[]
  }>
  close(): void
}

/**
 * The data worker. It is the only place that touches IndexedDB, the Web Lock
 * and the BroadcastChannel; everything below it is injectable, which is what
 * lets a test drive `startWorker` with a fake port.
 *
 * Boot is asynchronous: requests that arrive before `ready` are queued, so a
 * page can post an append the moment the worker starts. If boot fails, both the
 * queued requests and every later one are answered with an error: nothing may
 * wait forever for a reply that cannot come.
 */
export interface WorkerScope {
  postMessage(message: unknown, transfer?: readonly Transferable[]): void
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void
}

export interface WorkerOptions {
  readonly syncStore?: SyncStore
  readonly fetch?: typeof globalThis.fetch
  readonly createWebSocket?: (url: string, protocols: string[]) => SyncWebSocketLike
  readonly relayBaseUrl?: string
  readonly now?: () => number
  readonly setTimeout?: typeof globalThis.setTimeout
  readonly clearTimeout?: typeof globalThis.clearTimeout
  readonly debounceMs?: number
  readonly baseBackoffMs?: number
  readonly maxBackoffMs?: number
  readonly visible?: boolean
  readonly online?: boolean
}

function offStatusOf(state: PersistedSyncState): SyncStatusSnapshot {
  const paired = state.masterSecret !== null
  const deviceFields = deviceStatusFromPersisted(state)
  return {
    state: state.deleted
      ? 'deleted'
      : state.rollbackReasons.length > 0
        ? 'rollback-warning'
        : 'off',
    enabled: state.enabled,
    paired,
    deviceId: paired ? state.deviceId : null,
    deviceName: deviceFields.deviceName,
    devices: deviceFields.devices,
    mailboxId: paired ? state.mailboxId : null,
    pendingCount: state.pendingCount,
    lastSyncedAt: state.lastSyncedAt,
    cursor: state.watermark.serverCursor,
    peerCount: deviceFields.peerCount,
    lastError: state.lastError,
    rollbackReasons: state.rollbackReasons.map((r) => ({ ...r })),
    deleted: state.deleted,
    ...(state.removedByPeer ? { removedByPeer: true } : {}),
  }
}

async function resolveDefaultSyncStore(): Promise<SyncStore> {
  try {
    return await openSyncStore()
  } catch {
    return new MemorySyncStore()
  }
}

function isSyncRequest(request: EngineRequest): boolean {
  return request.type.startsWith('sync-')
}

function syncControlRejection(
  state: PersistedSyncState,
  action: 'remove' | 'rotate',
): string | null {
  if (state.deleted) {
    return action === 'remove'
      ? 'Remote mailbox was deleted; unlink before removing devices'
      : 'Remote mailbox was deleted; unlink before rotating your Sync Key'
  }
  if (state.masterSecret === null) return 'Sync is not paired on this device'
  return null
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function requestIdOf(request: unknown): string {
  if (typeof request !== 'object' || request === null) return ''
  const value = (request as { requestId?: unknown }).requestId
  return typeof value === 'string' ? value : ''
}

function bootJournal(
  post: (response: EngineResponse) => void,
  deviceId?: string,
): Promise<Engine> {
  return openJournal().then((journal) =>
    Engine.boot({
      journal,
      locks: navigator.locks,
      channel: (name) => new BroadcastChannel(name),
      notify: (notice) => post(notice),
      ...(deviceId ? { deviceId } : {}),
    }),
  )
}

export function startWorker(
  scope: WorkerScope,
  bootEngine?: (post: (response: EngineResponse) => void) => Promise<Engine>,
  workerOptions: WorkerOptions = {},
): void {
  let engine: Engine | null = null
  let bootFailure: string | null = null
  let router: Promise<Router> | null = null
  let webmcpTools: Promise<typeof import('./webmcp-tools')> | null = null
  let syncStore: SyncStore | null = workerOptions.syncStore ?? null
  let syncState: PersistedSyncState = createDefaultSyncState()
  let syncRuntimePromise: Promise<SyncRuntime> | null = null
  let syncRuntime: SyncRuntime | null = null
  let syncVisible = workerOptions.visible ?? true
  let syncOnline =
    workerOptions.online ??
    (typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean'
      ? navigator.onLine
      : true)
  const queued: EngineRequest[] = []

  function emitSyncStatus(status: SyncStatusSnapshot): void {
    post({ type: 'sync-status', status })
  }

  /**
   * Lazily load the sync runtime chunk (crypto, compression, BIP-39, HTTP,
   * WebSocket) only when Sync is enabled or explicitly operated by the user.
   */
  function ensureSyncRuntime(running: Engine): Promise<SyncRuntime> {
    if (!syncRuntimePromise) {
      const loading = (async () => {
        const store = syncStore ?? (await resolveDefaultSyncStore())
        syncStore = store
        const { createSyncRuntime } = await import('./sync/runtime')
        const runtime = await createSyncRuntime(
          {
            engine: running,
            store,
            emitStatus: (status) => {
              emitSyncStatus(status)
            },
            ...(workerOptions.fetch ? { fetch: workerOptions.fetch } : {}),
            ...(workerOptions.createWebSocket ? { createWebSocket: workerOptions.createWebSocket } : {}),
            ...(workerOptions.relayBaseUrl !== undefined ? { relayBaseUrl: workerOptions.relayBaseUrl } : {}),
            ...(workerOptions.now ? { now: workerOptions.now } : {}),
            ...(workerOptions.setTimeout ? { setTimeout: workerOptions.setTimeout } : {}),
            ...(workerOptions.clearTimeout ? { clearTimeout: workerOptions.clearTimeout } : {}),
            ...(workerOptions.debounceMs !== undefined ? { debounceMs: workerOptions.debounceMs } : {}),
            ...(workerOptions.baseBackoffMs !== undefined ? { baseBackoffMs: workerOptions.baseBackoffMs } : {}),
            ...(workerOptions.maxBackoffMs !== undefined ? { maxBackoffMs: workerOptions.maxBackoffMs } : {}),
            visible: syncVisible,
            online: syncOnline,
          },
          syncState,
        )
        syncRuntime = runtime
        return runtime
      })()
      syncRuntimePromise = loading
      loading.catch(() => {
        if (syncRuntimePromise === loading) {
          syncRuntimePromise = null
          syncRuntime = null
        }
      })
    }
    return syncRuntimePromise
  }

  async function refreshSyncStoreState(): Promise<PersistedSyncState> {
    const store = syncStore ?? (await resolveDefaultSyncStore())
    syncStore = store
    try {
      const loaded = await store.load()
      if (loaded) {
        syncState = loaded
        return loaded
      }
      await store.save(syncState)
    } catch {
      // Degraded storage: keep in-memory state so worker still opens cleanly.
    }
    return syncState
  }

  async function persistSyncState(next: PersistedSyncState): Promise<void> {
    syncState = next
    if (!syncStore) return
    try {
      await syncStore.save(next)
    } catch {
      // Ignore storage refusal in degraded mode.
    }
  }

  /**
   * The WebMCP registry is a lazy ES-module worker chunk: it is imported only
   * when an agent asks for tools or calls one, so the verbose schemas and
   * dispatcher never join the page's classic IIFE entry bundle (ADR 0008).
   */
  function webmcpToolsFor(): Promise<typeof import('./webmcp-tools')> {
    if (!webmcpTools) {
      const loading = import('./webmcp-tools')
      webmcpTools = loading
      loading.catch(() => {
        if (webmcpTools === loading) webmcpTools = null
      })
    }
    return webmcpTools
  }

  /**
   * The router is built on first use, not at boot: a page that only asks the
   * engine for counts never pays for the service-shaped replay. Building it
   * twice is impossible; the promise is shared.
   */
  function routerFor(running: Engine): Promise<Router> {
    if (!router) {
      const created = createRouter({ engine: running }).then(
        (made) => made as Router,
      )
      router = created
      created.catch(() => {
        // Only forget the one that failed: a router built after a wipe must not
        // be dropped by an earlier build that was still failing.
        if (router === created) router = null
      })
    }
    return router
  }

  /**
   * Drop the router, and with it the service-shaped mirror it replays from the
   * record. A write-locked engine operation — a wipe, or a replace — leaves that
   * mirror describing a history that no longer exists, so it is closed rather
   * than asked to catch up. The next request builds a new one.
   */
  function resetRouter(): void {
    const current = router
    router = null
    void current?.then((created) => created.close()).catch(() => undefined)
  }

  function post(
    response: EngineResponse,
    transfer?: readonly Transferable[],
  ): void {
    try {
      if (transfer) scope.postMessage(response, transfer)
      else scope.postMessage(response)
    } catch {
      // The port is gone; nobody can receive an answer anyway.
    }
  }

  function fail(requestId: string, error: string, readOnly: boolean): void {
    post({ type: 'error', requestId, error, readOnly })
  }

  async function handle(request: EngineRequest): Promise<void> {
    const running = engine
    if (!running) {
      fail(
        requestIdOf(request),
        bootFailure ?? 'the data worker has not finished booting',
        false,
      )
      return
    }
    try {
      switch (request.type) {
        case 'append': {
          const result = await running.appendMany(request.events)
          post({ type: 'result', requestId: request.requestId, value: result })
          return
        }
        case 'append-bulk': {
          const result = await running.appendBulk(request.events)
          post({ type: 'result', requestId: request.requestId, value: result })
          return
        }
        case 'count': {
          post({
            type: 'result',
            requestId: request.requestId,
            value: {
              count: await running.count(),
              lastSeq: await running.maxSeq(),
              projectionCount: running.projectionCount(),
            },
          })
          return
        }
        case 'max-seq': {
          post({
            type: 'result',
            requestId: request.requestId,
            value: { lastSeq: await running.maxSeq(), viewLastSeq: running.lastSeq },
          })
          return
        }
        case 'projection': {
          post({
            type: 'result',
            requestId: request.requestId,
            value: {
              hash: await running.projectionHash(),
              count: running.projectionCount(),
              lastSeq: running.lastSeq,
            },
          })
          return
        }
        case 'checkpoint': {
          post({
            type: 'result',
            requestId: request.requestId,
            value: { wrote: await running.checkpoint(), lastSeq: running.lastSeq },
          })
          return
        }
        case 'wipe': {
          await running.wipe()
          // The mirror replayed the record the wipe just deleted. Serving it
          // would answer with data the engine has thrown away.
          resetRouter()
          if (syncRuntime) {
            await syncRuntime.onWipe()
          } else {
            const freshDeviceId = newLocalDeviceId()
            running.setDeviceId(freshDeviceId)
            await persistSyncState({
              ...syncState,
              deviceId: freshDeviceId,
              removedByPeer: false,
              lastPushedSeq: 0,
              chunkSeq: 0,
              inFlightChunk: null,
              pendingCount: 0,
              syncedEventIds: [],
            })
            emitSyncStatus(offStatusOf(syncState))
          }
          post({
            type: 'result',
            requestId: request.requestId,
            value: { lastSeq: running.lastSeq },
          })
          return
        }
        case 'export-bytes': {
          const bytes = running.exportBytes()
          post(
            {
              type: 'result',
              requestId: request.requestId,
              value: {
                bytes,
                size: bytes.byteLength,
                lastSeq: running.lastSeq,
                count: running.projectionCount(),
              },
            },
            [bytes.buffer as ArrayBuffer],
          )
          return
        }
        case 'request': {
          const surface = await routerFor(running)
          const reply = await surface.handle({
            method: request.method,
            path: request.path,
            ...(request.body !== undefined ? { body: request.body } : {}),
          })
          post(
            {
              type: 'result',
              requestId: request.requestId,
              status: reply.status,
              body: reply.body,
            },
            reply.transfer,
          )
          return
        }
        case 'webmcp-list': {
          const tools = await webmcpToolsFor()
          post({
            type: 'result',
            requestId: request.requestId,
            value: { tools: tools.listWebMcpTools() },
          })
          return
        }
        case 'webmcp-call': {
          const tools = await webmcpToolsFor()
          // Build the service-shaped mirror only when a valid call reaches
          // the router: an unknown tool or bad arguments must not pay for (or
          // depend on) opening it. The surface forwards the agent actor so
          // WebMCP writes stay tagged in their event payloads.
          const surface = {
            handle: async (next: {
              readonly method: string
              readonly path: string
              readonly body?: unknown
              readonly actor?: 'agent'
            }) =>
              (await routerFor(running)).handle({
                method: next.method,
                path: next.path,
                ...(next.body !== undefined ? { body: next.body } : {}),
                ...(next.actor !== undefined ? { actor: next.actor } : {}),
              }),
          }
          const result = await tools.callWebMcpTool(surface, {
            name: request.name,
            ...(request.args !== undefined ? { args: request.args } : {}),
            ...(request.confirmed !== undefined ? { confirmed: request.confirmed } : {}),
          })
          post({ type: 'result', requestId: request.requestId, value: result })
          return
        }
        case 'sync-status': {
          const value = syncRuntime ? syncRuntime.getStatus() : offStatusOf(syncState)
          post({ type: 'result', requestId: request.requestId, value })
          return
        }
        case 'sync-enable-new': {
          const runtime = await ensureSyncRuntime(running)
          const value = await runtime.enableNew()
          post({ type: 'result', requestId: request.requestId, value })
          return
        }
        case 'sync-pair': {
          const runtime = await ensureSyncRuntime(running)
          const value = await runtime.pairWithSecret(request.secret)
          post({ type: 'result', requestId: request.requestId, value })
          return
        }
        case 'sync-export-secrets': {
          const runtime = await ensureSyncRuntime(running)
          const value = await runtime.exportSecrets()
          post({ type: 'result', requestId: request.requestId, value })
          return
        }
        case 'sync-now': {
          if (!syncRuntime && (!syncState.enabled || syncState.masterSecret === null)) {
            post({ type: 'result', requestId: request.requestId, value: offStatusOf(syncState) })
            return
          }
          const runtime = await ensureSyncRuntime(running)
          const value = await runtime.syncNow()
          post({ type: 'result', requestId: request.requestId, value })
          return
        }
        case 'sync-disable': {
          if (syncRuntime) {
            const value = await syncRuntime.disable()
            post({ type: 'result', requestId: request.requestId, value })
            return
          }
          await persistSyncState({ ...syncState, enabled: false })
          const status = offStatusOf(syncState)
          emitSyncStatus(status)
          post({ type: 'result', requestId: request.requestId, value: status })
          return
        }
        case 'sync-resume': {
          if (!syncRuntime && syncState.masterSecret === null) {
            fail(request.requestId, 'Sync is not paired on this device', running.readOnly)
            return
          }
          if (!syncRuntime && syncState.deleted) {
            fail(request.requestId, 'Remote mailbox was deleted; unlink before re-enabling sync', running.readOnly)
            return
          }
          const runtime = await ensureSyncRuntime(running)
          const value = await runtime.resume()
          post({ type: 'result', requestId: request.requestId, value })
          return
        }
        case 'sync-unlink': {
          if (syncRuntime) {
            const value = await syncRuntime.unlink()
            post({ type: 'result', requestId: request.requestId, value })
            return
          }
          const freshDeviceId = newLocalDeviceId()
          running.setDeviceId(freshDeviceId)
          await persistSyncState(
            createDefaultSyncState(freshDeviceId, {
              deviceName: syncState.deviceName,
              now: new Date(workerOptions.now ? workerOptions.now() : Date.now()).toISOString(),
            }),
          )
          const status = offStatusOf(syncState)
          emitSyncStatus(status)
          post({ type: 'result', requestId: request.requestId, value: status })
          return
        }
        case 'sync-rename-device': {
          if (syncRuntime || syncState.masterSecret !== null) {
            const runtime = await ensureSyncRuntime(running)
            const value = await runtime.renameDevice(request.name)
            post({ type: 'result', requestId: request.requestId, value })
            return
          }
          const name = sanitizeDeviceName(request.name)
          if (name === '') {
            fail(request.requestId, 'Device name cannot be empty', running.readOnly)
            return
          }
          const nowIso = new Date(workerOptions.now ? workerOptions.now() : Date.now()).toISOString()
          const oldOwn = syncState.devices[syncState.deviceId]
          const next: PersistedSyncState = {
            ...syncState,
            deviceName: name,
            devices: {
              ...syncState.devices,
              [syncState.deviceId]: {
                deviceId: syncState.deviceId,
                name,
                platform: oldOwn?.platform ?? 'unknown',
                firstSeenAt: oldOwn?.firstSeenAt ?? nowIso,
                lastActiveAt: nowIso,
                leftAt: null,
                ...(oldOwn?.hasEvents !== undefined ? { hasEvents: oldOwn.hasEvents } : {}),
              },
            },
          }
          await persistSyncState(next)
          const status = offStatusOf(syncState)
          emitSyncStatus(status)
          post({ type: 'result', requestId: request.requestId, value: status })
          return
        }
        case 'sync-remove-device': {
          if (!syncRuntime) {
            const rejection = syncControlRejection(syncState, 'remove')
            if (rejection !== null) {
              fail(request.requestId, rejection, running.readOnly)
              return
            }
          }
          const runtime = await ensureSyncRuntime(running)
          const value = await runtime.removeDevice(request.targetDeviceId)
          post({ type: 'result', requestId: request.requestId, value })
          return
        }
        case 'sync-rotate-key': {
          if (!syncRuntime) {
            const rejection = syncControlRejection(syncState, 'rotate')
            if (rejection !== null) {
              fail(request.requestId, rejection, running.readOnly)
              return
            }
          }
          const runtime = await ensureSyncRuntime(running)
          const value = await runtime.rotateKey()
          post({ type: 'result', requestId: request.requestId, value })
          return
        }
        case 'sync-delete-remote-and-unlink': {
          if (!syncRuntime && syncState.masterSecret === null) {
            post({
              type: 'result',
              requestId: request.requestId,
              value: { remoteDeleted: false, status: offStatusOf(syncState) },
            })
            return
          }
          const runtime = await ensureSyncRuntime(running)
          const value = await runtime.deleteRemoteAndUnlink()
          post({ type: 'result', requestId: request.requestId, value })
          return
        }
        case 'sync-visibility': {
          syncVisible = request.visible
          const value = syncRuntime
            ? await syncRuntime.setVisibility(request.visible)
            : offStatusOf(syncState)
          post({ type: 'result', requestId: request.requestId, value })
          return
        }
        case 'sync-online': {
          syncOnline = request.online
          const value = syncRuntime
            ? await syncRuntime.setOnline(request.online)
            : offStatusOf(syncState)
          post({ type: 'result', requestId: request.requestId, value })
          return
        }
        default: {
          // A message this build does not know still gets an answer, so the
          // page is never left waiting for a reply that will not come.
          const unknown = request as { readonly type?: unknown }
          fail(
            requestIdOf(request),
            `unknown request type ${String(unknown.type)}`,
            running.readOnly,
          )
        }
      }
    } catch (error) {
      fail(requestIdOf(request), messageOf(error), running.readOnly)
    }
  }

  /**
   * One engine operation at a time. The engine serialises its own commits under
   * the write lock, but a wipe or a replace must not run between a request's
   * domain write and its settle: the request would commit rows into a record
   * that is being replaced, or find its mirror describing a deleted history.
   * Queueing the dispatch is what makes the requests and the wipes ordered.
   */
  const enqueue = serialQueue()

  const dispatch = (typed: EngineRequest): void => {
    if (isSyncRequest(typed)) {
      void handle(typed)
      return
    }
    void enqueue(() => handle(typed))
  }

  scope.addEventListener('message', (event) => {
    const request = event.data as unknown
    if (typeof request !== 'object' || request === null) return
    const typed = request as EngineRequest
    if (bootFailure !== null) {
      fail(requestIdOf(typed), bootFailure, false)
      return
    }
    if (engine === null) {
      queued.push(typed)
      return
    }
    dispatch(typed)
  })

  // Listen to WorkerGlobalScope online/offline events when running in a browser worker.
  const globalEvents = globalThis as unknown as {
    WorkerGlobalScope?: unknown
    addEventListener?: (type: string, listener: () => void) => void
  }
  if (typeof globalEvents.WorkerGlobalScope !== 'undefined' && typeof globalEvents.addEventListener === 'function') {
    globalEvents.addEventListener('online', () => {
      syncOnline = true
      void syncRuntime?.setOnline(true)
    })
    globalEvents.addEventListener('offline', () => {
      syncOnline = false
      void syncRuntime?.setOnline(false)
    })
  }

  const wrappedPost = (response: EngineResponse): void => {
    post(response)
    if (response.type === 'events-appended') {
      syncRuntime?.onLocalWrite()
    } else if (response.type === 'replaced') {
      syncRuntime?.onLocalReplaced()
    }
  }

  void refreshSyncStoreState()
    .then((loaded) =>
      bootEngine ? bootEngine(wrappedPost) : bootJournal(wrappedPost, loaded.deviceId),
    )
    .then(
      (started) => {
        engine = started
        post({ type: 'ready', ...started.report })
        // Only load the sync runtime chunk automatically when already opted in.
        if (syncState.enabled && syncState.masterSecret !== null && !syncState.deleted) {
          void ensureSyncRuntime(started).catch((error: unknown) => {
            emitSyncStatus({
              ...offStatusOf(syncState),
              state: 'error',
              lastError: messageOf(error),
            })
          })
        }
        for (const request of queued.splice(0)) dispatch(request)
      },
      (error: unknown) => {
        bootFailure = messageOf(error)
        post({ type: 'fatal', error: bootFailure })
        for (const request of queued.splice(0)) {
          fail(requestIdOf(request), bootFailure, false)
        }
      },
    )
}

// Start only inside a real worker. Importing this module in a test or on the
// main thread must not open IndexedDB behind the importer's back.
const runtime = globalThis as unknown as { WorkerGlobalScope?: unknown }
if (typeof runtime.WorkerGlobalScope !== 'undefined') {
  startWorker(globalThis as unknown as WorkerScope)
}
