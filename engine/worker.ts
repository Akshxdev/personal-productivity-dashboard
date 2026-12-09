import { Engine } from './engine'
import { openJournal } from './journal'
import { createRouter } from './router.mjs'
import type { EngineRequest, EngineResponse } from './protocol'

/** The part of the router the worker drives. */
interface Router {
  handle(request: {
    readonly method: string
    readonly path: string
    readonly body?: unknown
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
  const queued: EngineRequest[] = []

  /**
   * The router is built on first use, not at boot: a page that only asks the
   * engine for counts never pays for the service-shaped replay. Building it
   * twice is impossible; the promise is shared.
   */
  function routerFor(running: Engine): Promise<Router> {
    if (!router) {
      router = createRouter({ engine: running }).then((created) => created as Router)
      router.catch(() => {
        router = null
      })
    }
    return router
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
    void handle(typed)
  })

  void bootEngine(post).then(
    (started) => {
      engine = started
      post({ type: 'ready', ...started.report })
      for (const request of queued.splice(0)) void handle(request)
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
