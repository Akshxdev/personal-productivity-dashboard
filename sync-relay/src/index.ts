import { DurableObject } from 'cloudflare:workers'
import {
  handleRelayFetch,
  MailboxCore,
  type RelaySqlStorage,
  type RelayWebSocket,
  type RelayWebSocketFactory,
} from './core'

/**
 * Standalone Cloudflare Worker entrypoint for PPBoard's zero-knowledge E2EE
 * sync relay. One SQLite-backed Durable Object instance is created per opaque
 * `mailboxId`.
 *
 * Uses the Durable Objects WebSocket Hibernation API (`acceptWebSocket`,
 * `getWebSockets`, `webSocketMessage`, `webSocketClose`, `webSocketError`) so
 * idle connected devices hibernate at zero duration cost.
 */

export interface Env {
  readonly MAILBOXES: DurableObjectNamespace<MailboxDurableObject>
}

interface CfWebSocketPair {
  0: WebSocket
  1: WebSocket
}

declare const WebSocketPair: {
  new (): CfWebSocketPair
}

declare const WebSocketRequestResponsePair: {
  new (request: string, response: string): unknown
}

interface DurableObjectNamespace<T> {
  idFromName(name: string): unknown
  get(id: unknown): T
}

export class MailboxDurableObject extends DurableObject<Env> {
  private readonly core: MailboxCore

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    // Auto-reply to lightweight ping heartbeats without waking the DO.
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair('ping', 'pong'),
    )
    const sql: RelaySqlStorage = {
      exec: (query, ...bindings) => this.ctx.storage.sql.exec(query, ...bindings),
    }
    const ws: RelayWebSocketFactory = {
      createPair: () => {
        const pair = new WebSocketPair()
        const client = pair[0]
        const server = pair[1] as unknown as RelayWebSocket
        return {
          client,
          server,
          accept: () => {
            this.ctx.acceptWebSocket(pair[1])
          },
        }
      },
      getWebSockets: () => this.ctx.getWebSockets() as unknown as readonly RelayWebSocket[],
    }
    this.core = new MailboxCore({ sql, ws })
  }

  async fetch(request: Request): Promise<Response> {
    const res = await this.core.fetch(request)
    if (res.status === 101) {
      const wsRes = res as unknown as {
        status: 101
        headers: Headers
        webSocket: WebSocket
      }
      return new Response(null, {
        status: 101,
        headers: wsRes.headers,
        webSocket: wsRes.webSocket,
      } as ResponseInit)
    }
    return res
  }

  async webSocketMessage(_ws: WebSocket, _message: string | ArrayBuffer): Promise<void> {
    // Clients push encrypted chunks over authenticated HTTP POST and receive
    // lightweight cursor/deleted notices over WebSocket.
  }

  async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    try {
      ws.close(code, reason)
    } catch {
      // Socket may already be closed.
    }
  }

  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    try {
      ws.close(1011, 'websocket error')
    } catch {
      // Socket may already be closed.
    }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handleRelayFetch(request, {
      getMailbox: (mailboxId) => {
        const id = env.MAILBOXES.idFromName(mailboxId)
        return env.MAILBOXES.get(id)
      },
    })
  },
}
