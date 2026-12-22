import { DatabaseSync } from 'node:sqlite'
import {
  handleRelayFetch,
  MailboxCore,
  matchRelayRoute,
  type RelayLimits,
  type RelaySqlStorage,
  type RelayWebSocket,
  type RelayWebSocketFactory,
} from '../../sync-relay/src/core'
import type { SyncWebSocketLike } from '../../engine/sync/runtime'

interface SqlRow {
  [key: string]: unknown
}

function createNodeSqlStorage(): { storage: RelaySqlStorage; db: DatabaseSync } {
  const db = new DatabaseSync(':memory:')
  const storage: RelaySqlStorage = {
    exec(query: string, ...bindings: unknown[]) {
      const stmt = db.prepare(query)
      const params = bindings as Array<string | number | bigint | Uint8Array | null>
      const upper = query.trimStart().toUpperCase()
      if (upper.startsWith('SELECT') || upper.startsWith('PRAGMA') || upper.startsWith('WITH')) {
        const rows = stmt.all(...params) as SqlRow[]
        return {
          toArray: () => rows,
          one: () => {
            if (rows.length !== 1) throw new Error(`Expected 1 row, got ${rows.length}`)
            return rows[0]!
          },
        }
      }
      stmt.run(...params)
      return {
        toArray: () => [],
        one: () => {
          throw new Error('No rows returned')
        },
      }
    },
  }
  return { storage, db }
}

type ListenerMap = {
  open: Array<(event: unknown) => void>
  message: Array<(event: { data: string }) => void>
  close: Array<(event: { code: number; reason: string }) => void>
  error: Array<(event: unknown) => void>
}

export class BridgedClientWebSocket implements SyncWebSocketLike {
  readyState = 0 // CONNECTING
  private readonly listeners: ListenerMap = {
    open: [],
    message: [],
    close: [],
    error: [],
  }
  private peerClose: ((code?: number, reason?: string) => void) | null = null

  attachPeer(onClose: (code?: number, reason?: string) => void): void {
    this.peerClose = onClose
  }

  emitOpen(): void {
    if (this.readyState !== 0) return
    this.readyState = 1 // OPEN
    for (const fn of [...this.listeners.open]) fn({})
  }

  emitMessage(data: string): void {
    if (this.readyState !== 1) return
    for (const fn of [...this.listeners.message]) fn({ data })
  }

  emitClose(code = 1000, reason = ''): void {
    if (this.readyState === 3) return
    this.readyState = 3 // CLOSED
    for (const fn of [...this.listeners.close]) fn({ code, reason })
  }

  emitError(error?: unknown): void {
    for (const fn of [...this.listeners.error]) fn(error ?? {})
  }

  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: any) => void): void {
    this.listeners[type].push(listener)
  }

  removeEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: any) => void): void {
    const list = this.listeners[type]
    const idx = list.indexOf(listener)
    if (idx >= 0) list.splice(idx, 1)
  }

  send(_data: string): void {
    // Relay only pushes notices server -> client.
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === 3) return
    this.peerClose?.(code, reason)
    this.emitClose(code, reason)
  }
}

class BridgedServerWebSocket implements RelayWebSocket {
  closed = false
  private attachment: unknown = undefined
  constructor(private readonly client: BridgedClientWebSocket) {}

  send(data: string): void {
    if (this.closed) throw new Error('WebSocket is closed')
    queueMicrotask(() => this.client.emitMessage(data))
  }

  close(code?: number, reason?: string): void {
    if (this.closed) return
    this.closed = true
    queueMicrotask(() => this.client.emitClose(code ?? 1000, reason ?? ''))
  }

  serializeAttachment(value: unknown): void {
    this.attachment = value
  }

  deserializeAttachment(): unknown {
    return this.attachment
  }
}

interface MailboxEntry {
  core: MailboxCore
  db: DatabaseSync
  sockets: BridgedServerWebSocket[]
}

export interface RecordedFetch {
  readonly method: string
  readonly url: string
  readonly status: number
  readonly bodyText: string | null
}

export interface RecordedWebSocket {
  readonly url: string
  readonly protocols: readonly string[]
  readonly socket: BridgedClientWebSocket
}

export interface FakeRelayOptions {
  readonly origin?: string
  readonly limits?: RelayLimits
  readonly now?: () => number
}

/**
 * In-process relay harness running the real `sync-relay/src/core.ts`
 * `MailboxCore` over `node:sqlite`. Zero mock drift.
 */
export class FakeRelayHub {
  readonly origin: string
  readonly fetchCalls: RecordedFetch[] = []
  readonly wsCalls: RecordedWebSocket[] = []
  private readonly mailboxes = new Map<string, MailboxEntry>()
  private readonly limits: RelayLimits | undefined
  private readonly now: (() => number) | undefined

  offline = false
  dropNextPostResponse = false
  nextFetchError: Error | null = null
  interceptFetch: ((request: Request, next: () => Promise<Response>) => Promise<Response>) | null = null

  constructor(options: FakeRelayOptions = {}) {
    this.origin = options.origin ?? 'https://ppboard.test'
    this.limits = options.limits
    this.now = options.now
  }

  private getMailbox(mailboxId: string): MailboxEntry {
    let entry = this.mailboxes.get(mailboxId)
    if (!entry) {
      const { storage, db } = createNodeSqlStorage()
      const sockets: BridgedServerWebSocket[] = []
      const wsFactory: RelayWebSocketFactory = {
        createPair() {
          const client = new BridgedClientWebSocket()
          const server = new BridgedServerWebSocket(client)
          client.attachPeer(() => {
            server.closed = true
          })
          return {
            client,
            server,
            accept: () => {
              sockets.push(server)
              queueMicrotask(() => client.emitOpen())
            },
          }
        },
        getWebSockets: () => sockets.filter((s) => !s.closed),
      }
      const core = new MailboxCore({
        sql: storage,
        ws: wsFactory,
        ...(this.limits ? { limits: this.limits } : {}),
        ...(this.now ? { now: this.now } : {}),
      })
      entry = { core, db, sockets }
      this.mailboxes.set(mailboxId, entry)
    }
    return entry
  }

  getMailboxDb(mailboxId: string): DatabaseSync | null {
    return this.mailboxes.get(mailboxId)?.db ?? null
  }

  /** Simulate a server rollback / backup restore by deleting chunks past `maxCursor`. */
  rollbackMailbox(mailboxId: string, maxCursor: number): void {
    const db = this.mailboxes.get(mailboxId)?.db
    if (!db) throw new Error(`Mailbox ${mailboxId} not found`)
    db.prepare('DELETE FROM chunks WHERE cursor > ?').run(maxCursor)
  }

  /** Return all currently open client sockets connected to any mailbox. */
  activeSockets(): BridgedClientWebSocket[] {
    return this.wsCalls
      .map((entry) => entry.socket)
      .filter((socket) => socket.readyState === 0 || socket.readyState === 1)
  }

  /** Force-drop all open sockets to test reconnect backoff. */
  dropAllSockets(code = 1006, reason = 'network dropped'): void {
    for (const entry of this.mailboxes.values()) {
      for (const server of entry.sockets) {
        server.close(code, reason)
      }
    }
  }

  totalNetworkCalls(): number {
    return this.fetchCalls.length + this.wsCalls.length
  }

  resetCallLog(): void {
    this.fetchCalls.length = 0
    this.wsCalls.length = 0
  }

  readonly fetch: typeof globalThis.fetch = async (input, init) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const resolvedUrl = rawUrl.startsWith('/') ? `${this.origin}${rawUrl}` : rawUrl
    const request = new Request(resolvedUrl, init)
    const bodyText =
      typeof init?.body === 'string' ? init.body : null

    if (this.nextFetchError) {
      const err = this.nextFetchError
      this.nextFetchError = null
      this.fetchCalls.push({ method: request.method, url: resolvedUrl, status: 0, bodyText })
      throw err
    }

    if (this.offline) {
      this.fetchCalls.push({ method: request.method, url: resolvedUrl, status: 0, bodyText })
      throw new TypeError('Failed to fetch (offline)')
    }

    const execute = async (): Promise<Response> => {
      const response = await handleRelayFetch(request, {
        getMailbox: (mailboxId) => ({
          fetch: (req) => this.getMailbox(mailboxId).core.fetch(req),
        }),
      })
      if (this.dropNextPostResponse && request.method === 'POST' && response.ok) {
        this.dropNextPostResponse = false
        this.fetchCalls.push({
          method: request.method,
          url: resolvedUrl,
          status: 0,
          bodyText,
        })
        throw new TypeError('Connection reset after commit')
      }
      this.fetchCalls.push({
        method: request.method,
        url: resolvedUrl,
        status: response.status,
        bodyText,
      })
      return response
    }

    if (this.interceptFetch) {
      return this.interceptFetch(request, execute)
    }
    return execute()
  }

  readonly createWebSocket = (url: string, protocols: string[] = []): SyncWebSocketLike => {
    const socket = new BridgedClientWebSocket()
    this.wsCalls.push({ url, protocols: [...protocols], socket })

    if (this.offline) {
      queueMicrotask(() => {
        socket.emitError(new Error('WebSocket offline'))
        socket.emitClose(1006, 'offline')
      })
      return socket
    }

    const httpUrl = url.replace(/^ws:\/\//, 'http://').replace(/^wss:\/\//, 'https://')
    const parsed = new URL(httpUrl)
    const route = matchRelayRoute(parsed.pathname)
    if (!route || route.kind !== 'ws' || !route.mailboxId) {
      queueMicrotask(() => {
        socket.emitError(new Error('Invalid WebSocket route'))
        socket.emitClose(1006, 'invalid route')
      })
      return socket
    }

    const headers = new Headers({ Upgrade: 'websocket' })
    if (protocols.length > 0) {
      headers.set('Sec-WebSocket-Protocol', protocols.join(', '))
    }
    const request = new Request(httpUrl, { method: 'GET', headers })

    void handleRelayFetch(request, {
      getMailbox: (mailboxId) => ({
        fetch: (req) => this.getMailbox(mailboxId).core.fetch(req),
      }),
    }).then((response) => {
      if (response.status !== 101) {
        socket.emitError(new Error(`WebSocket upgrade failed with ${response.status}`))
        socket.emitClose(response.status === 410 ? 4410 : 1006, `HTTP ${response.status}`)
        return
      }
      const peer = (response as unknown as { webSocket: BridgedClientWebSocket }).webSocket
      // Pipe events from MailboxCore's accepted client socket into our returned socket.
      peer.addEventListener('open', () => socket.emitOpen())
      peer.addEventListener('message', (ev: { data: string }) => socket.emitMessage(ev.data))
      peer.addEventListener('close', (ev: { code: number; reason: string }) =>
        socket.emitClose(ev.code, ev.reason),
      )
      peer.addEventListener('error', (ev: unknown) => socket.emitError(ev))
      socket.attachPeer((code, reason) => peer.close(code, reason))
      if (peer.readyState === 1) socket.emitOpen()
    })

    return socket
  }
}
