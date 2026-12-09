import type { EventInput } from '../../core/events'
import type {
  AppendReply,
  CountResult,
  EngineRequest,
  EngineResponse,
  ExportResult,
  ProjectionResult,
} from '../protocol'

/**
 * Debug harness for the data worker: append, count, maxSeq, wipe, export bytes.
 * Deliberately plain. It is not the product UI and ships no styles.
 */
const worker = new Worker(new URL('../worker.ts', import.meta.url), {
  type: 'module',
})

const statusNode = document.querySelector<HTMLParagraphElement>('#status')
const logNode = document.querySelector<HTMLPreElement>('#log')
if (!statusNode || !logNode) throw new Error('harness markup is missing')
const statusLine: HTMLParagraphElement = statusNode
const log: HTMLPreElement = logNode

let nextRequestId = 1
const pending = new Map<
  string,
  { resolve: (value: unknown) => void; reject: (error: Error) => void }
>()

function write(line: string): void {
  log.textContent = `${new Date().toISOString()}  ${line}\n${log.textContent ?? ''}`
}

function enable(enabled: boolean): void {
  for (const button of document.querySelectorAll<HTMLButtonElement>('button[data-action]')) {
    button.disabled = !enabled
  }
}

function ask<T>(make: (requestId: string) => EngineRequest): Promise<T> {
  const requestId = String(nextRequestId++)
  const promise = new Promise<T>((resolve, reject) => {
    pending.set(requestId, {
      resolve: resolve as (value: unknown) => void,
      reject,
    })
  })
  worker.postMessage(make(requestId))
  return promise
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

function dayKeyNow(): string {
  const now = new Date()
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

function makeEvent(note: string): EventInput {
  return {
    kind: 'event.annotated',
    payload: { dayKey: dayKeyNow(), note },
  }
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as unknown as BufferSource)
  let hex = ''
  for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, '0')
  return hex
}

worker.addEventListener('message', (event: MessageEvent<EngineResponse>) => {
  const response = event.data

  if (response.type === 'ready') {
    statusLine.textContent = `ready · lastSeq ${response.lastSeq} · schema ${response.schema} · ${
      response.readOnly ? `READ-ONLY (${response.readOnlyReason})` : 'writable'
    }${response.recoveredFromCorruption ? ' · checkpoint rebuilt' : ''}`
    enable(true)
    write(JSON.stringify(response))
    return
  }

  if (response.type === 'fatal') {
    statusLine.textContent = `boot failed: ${response.error}`
    enable(false)
    write(`fatal: ${response.error}`)
    return
  }

  if (response.type === 'result' || response.type === 'error') {
    const waiter = pending.get(response.requestId)
    pending.delete(response.requestId)
    if (response.type === 'result') waiter?.resolve(response.value)
    else waiter?.reject(new Error(response.error))
    return
  }

  write(`notice ${JSON.stringify(response)}`)
})

async function run(action: string): Promise<void> {
  try {
    switch (action) {
      case 'append': {
        const result = await ask<AppendReply>((requestId) => ({
          type: 'append',
          requestId,
          events: [makeEvent(`harness-${Date.now()}`)],
        }))
        write(`append ok · seq ${result.seqs.join(',')} · lastSeq ${result.lastSeq}`)
        return
      }
      case 'append-bulk': {
        const events = Array.from({ length: 1_000 }, (_, index) =>
          makeEvent(`harness-bulk-${index}`),
        )
        const started = performance.now()
        const result = await ask<AppendReply>((requestId) => ({
          type: 'append-bulk',
          requestId,
          events,
        }))
        write(
          `bulk 1,000 ok · ${Math.round(performance.now() - started)} ms · lastSeq ${result.lastSeq}`,
        )
        return
      }
      case 'count': {
        const result = await ask<CountResult>((requestId) => ({ type: 'count', requestId }))
        write(
          `count ${result.count} · journal maxSeq ${result.lastSeq} · view rows ${result.projectionCount}`,
        )
        return
      }
      case 'projection': {
        const result = await ask<ProjectionResult>((requestId) => ({
          type: 'projection',
          requestId,
        }))
        write(`projection ${result.hash} · ${result.count} rows · lastSeq ${result.lastSeq}`)
        return
      }
      case 'checkpoint': {
        const result = await ask<{ wrote: boolean; lastSeq: number }>((requestId) => ({
          type: 'checkpoint',
          requestId,
        }))
        write(`checkpoint ${result.wrote ? 'written' : 'not needed'} · lastSeq ${result.lastSeq}`)
        return
      }
      case 'export': {
        const result = await ask<ExportResult>((requestId) => ({
          type: 'export-bytes',
          requestId,
        }))
        const hash = await sha256Hex(result.bytes)
        write(`export ${result.size} bytes · sha256 ${hash} · lastSeq ${result.lastSeq}`)
        const blob = new Blob([result.bytes as unknown as BlobPart], {
          type: 'application/vnd.sqlite3',
        })
        const link = document.createElement('a')
        link.href = URL.createObjectURL(blob)
        link.download = `ppd-state-${result.lastSeq}.sqlite`
        link.click()
        URL.revokeObjectURL(link.href)
        return
      }
      case 'wipe': {
        if (!confirm('Wipe every local event and the checkpoint?')) return
        const result = await ask<{ lastSeq: number }>((requestId) => ({
          type: 'wipe',
          requestId,
        }))
        write(`wiped · lastSeq ${result.lastSeq}`)
        return
      }
      default:
        write(`unknown action ${action}`)
    }
  } catch (error) {
    write(`${action} failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

document.addEventListener('click', (event) => {
  const target = event.target
  if (!(target instanceof HTMLElement)) return
  const action = target.dataset.action
  if (action) void run(action)
})
