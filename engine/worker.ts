import { Engine } from './engine'
import { openJournal } from './journal'
import type { EngineRequest, EngineResponse } from './protocol'

/**
 * The data worker. It is the only place that touches IndexedDB, the Web Lock
 * and the BroadcastChannel; everything below it is injectable.
 *
 * Boot is asynchronous: requests that arrive before `ready` are queued, so a
 * page can post an append the moment the worker starts.
 */
interface WorkerScope {
  postMessage(message: unknown, transfer?: readonly Transferable[]): void
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void
}

const scope = globalThis as unknown as WorkerScope

let engine: Engine | null = null
const queued: EngineRequest[] = []

function post(response: EngineResponse, transfer?: readonly Transferable[]): void {
  if (transfer) scope.postMessage(response, transfer)
  else scope.postMessage(response)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function handle(request: EngineRequest): Promise<void> {
  if (!engine) return
  const running = engine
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
    }
  } catch (error) {
    post({
      type: 'error',
      requestId: request.requestId,
      error: messageOf(error),
      readOnly: running.readOnly,
    })
  }
}

async function boot(): Promise<void> {
  try {
    const journal = await openJournal()
    engine = await Engine.boot({
      journal,
      locks: navigator.locks,
      channel: (name) => new BroadcastChannel(name),
      notify: (notice) => post(notice),
    })
    post({ type: 'ready', ...engine.report })
    for (const request of queued.splice(0)) void handle(request)
  } catch (error) {
    post({ type: 'fatal', error: messageOf(error) })
  }
}

scope.addEventListener('message', (event) => {
  const request = event.data as EngineRequest
  if (!engine) {
    queued.push(request)
    return
  }
  void handle(request)
})

void boot()
