import { Engine } from './engine'
import { openJournal } from './journal'
import { createRouter, serialQueue } from './router.mjs'
import type { EngineRequest, EngineResponse } from './protocol'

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

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function requestIdOf(request: unknown): string {
  if (typeof request !== 'object' || request === null) return ''
  const value = (request as { requestId?: unknown }).requestId
  return typeof value === 'string' ? value : ''
}

function bootJournal(post: (response: EngineResponse) => void): Promise<Engine> {
  return openJournal().then((journal) =>
    Engine.boot({
      journal,
      locks: navigator.locks,
      channel: (name) => new BroadcastChannel(name),
      notify: (notice) => post(notice),
    }),
  )
}

export function startWorker(
  scope: WorkerScope,
  bootEngine: (post: (response: EngineResponse) => void) => Promise<Engine> = bootJournal,
): void {
  let engine: Engine | null = null
  let bootFailure: string | null = null
  let router: Promise<Router> | null = null
  let webmcpTools: Promise<typeof import('./webmcp-tools')> | null = null
  const queued: EngineRequest[] = []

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
    void enqueue(() => handle(typed))
  })

  void bootEngine(post).then(
    (started) => {
      engine = started
      post({ type: 'ready', ...started.report })
      for (const request of queued.splice(0)) void enqueue(() => handle(request))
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
