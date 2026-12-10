import { afterEach, describe, expect, it } from 'vitest'
import { Engine } from '../engine/engine'
import { finished, runTransaction } from '../engine/idb-transaction'
import { startWorker } from '../engine/worker'
import type { WorkerScope } from '../engine/worker'
import type { EngineResponse } from '../engine/protocol'
import { MemoryJournal, createStore } from './support/memory-journal'
import {
  FIXED_NOW,
  closeEngines,
  locks,
  makeId,
  sleep,
  track,
} from './support/harness'

/**
 * The worker boundary and the IndexedDB transaction plumbing. Neither can be
 * driven end to end here (Node has no IndexedDB), but both decide what happens
 * when storage fails, which is exactly the case that must not hang or leak.
 */

afterEach(closeEngines)

/**
 * A fixed sleep is a race with the machine: it passes on an idle host and fails
 * on a busy one for no reason that has anything to do with the code. Poll for
 * the condition instead, with a bound, so a slow host makes the test slower
 * rather than red.
 */
async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the worker')
    await sleep(5)
  }
}

function fakePort(): {
  scope: WorkerScope
  responses: EngineResponse[]
  send: (data: unknown) => void
} {
  const responses: EngineResponse[] = []
  const listeners: ((event: MessageEvent) => void)[] = []
  const scope: WorkerScope = {
    postMessage(message: unknown) {
      responses.push(message as EngineResponse)
    },
    addEventListener(_type, listener) {
      listeners.push(listener)
    },
  }
  return {
    scope,
    responses,
    send(data: unknown) {
      for (const listener of listeners) listener({ data } as MessageEvent)
    },
  }
}

interface FakeTransaction {
  oncomplete: (() => void) | null
  onabort: (() => void) | null
  onerror: (() => void) | null
  error: Error | null
  aborted: boolean
  abort(): void
}

function fakeTransaction(): FakeTransaction {
  const transaction: FakeTransaction = {
    oncomplete: null,
    onabort: null,
    onerror: null,
    error: null,
    aborted: false,
    abort() {
      transaction.aborted = true
      queueMicrotask(() => {
        transaction.error = new Error('AbortError')
        transaction.onabort?.()
      })
    },
  }
  return transaction
}

describe('worker: a failed boot still answers every request', () => {
  it('answers queued and later requests when boot fails', async () => {
    const { scope, responses, send } = fakePort()
    startWorker(scope, () => Promise.reject(new Error('IndexedDB is not available')))

    send({ type: 'count', requestId: 'queued-1' })
    await waitFor(() => responses.length > 0)

    expect(responses[0]).toMatchObject({ type: 'fatal' })
    expect(responses).toContainEqual(
      expect.objectContaining({ type: 'error', requestId: 'queued-1' }),
    )

    send({ type: 'count', requestId: 'later-1' })
    await waitFor(() =>
      responses.some((response) => 'requestId' in response && response.requestId === 'later-1'),
    )
    expect(responses).toContainEqual(
      expect.objectContaining({ type: 'error', requestId: 'later-1' }),
    )
  })

  it('answers an unknown request type instead of leaving the page waiting', async () => {
    const store = createStore()
    const { scope, responses, send } = fakePort()
    startWorker(scope, async (post) => {
      const engine = await Engine.boot({
        journal: new MemoryJournal(store),
        locks,
        clock: () => FIXED_NOW,
        makeId,
        notify: (notice) => post(notice),
        checkpointIdleMs: 0,
      })
      track(engine)
      return engine
    })

    await waitFor(() => responses.some((response) => response.type === 'ready'))
    expect(responses[0]).toMatchObject({ type: 'ready' })

    send({ type: 'nonsense', requestId: 'unknown-1' })
    await waitFor(() =>
      responses.some((response) => 'requestId' in response && response.requestId === 'unknown-1'),
    )
    expect(responses).toContainEqual(
      expect.objectContaining({ type: 'error', requestId: 'unknown-1' }),
    )
  })
})

describe('worker: a request is answered from the router', () => {
  it('relays a request to the service surface and answers status and body', async () => {
    const store = createStore()
    const { scope, responses, send } = fakePort()
    startWorker(scope, async (post) => {
      const engine = await Engine.boot({
        journal: new MemoryJournal(store),
        locks,
        clock: () => FIXED_NOW,
        makeId,
        notify: (notice) => post(notice),
        checkpointIdleMs: 0,
      })
      track(engine)
      return engine
    })

    await sleep(20)
    expect(responses[0]).toMatchObject({ type: 'ready' })

    send({
      type: 'request',
      requestId: 'block-1',
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-10', startMin: 540, endMin: 600, title: 'Through the worker' },
    })

    // The router opens its own SQLite database and replays on first use.
    const deadline = Date.now() + 5_000
    let reply: EngineResponse | undefined
    while (Date.now() < deadline) {
      reply = responses.find(
        (response) => 'requestId' in response && response.requestId === 'block-1',
      )
      if (reply) break
      await sleep(20)
    }

    expect(reply).toMatchObject({
      type: 'result',
      requestId: 'block-1',
      status: 201,
    })
    const body = (reply as { body?: { title?: string; id?: string } }).body
    expect(body?.title).toBe('Through the worker')
    expect(typeof body?.id).toBe('string')
    expect(store.bySeq.size).toBe(1)
  })
})

describe('indexeddb: transaction outcomes are always handled', () => {
  it('an abandoned transaction promise cannot become an unhandled rejection', async () => {
    const unhandled: unknown[] = []
    const runtime = globalThis as {
      process?: {
        on?: (event: string, listener: (reason: unknown) => void) => void
        off?: (event: string, listener: (reason: unknown) => void) => void
      }
    }
    const listener = (reason: unknown) => unhandled.push(reason)
    runtime.process?.on?.('unhandledRejection', listener)

    try {
      const abandoned = fakeTransaction()
      // Deliberately not awaited: this is the leak boot must not produce when a
      // request throws before the transaction finishes.
      finished(abandoned as unknown as IDBTransaction)
      abandoned.error = new Error('transaction failed')
      abandoned.onerror?.()
      await sleep(25)
    } finally {
      runtime.process?.off?.('unhandledRejection', listener)
    }

    expect(unhandled).toHaveLength(0)
  })

  it('a transaction whose work throws is aborted and reports the work error', async () => {
    const transaction = fakeTransaction()
    await expect(
      runTransaction(transaction as unknown as IDBTransaction, async () => {
        throw new Error('add failed')
      }),
    ).rejects.toThrow('add failed')
    expect(transaction.aborted).toBe(true)
  })
})
