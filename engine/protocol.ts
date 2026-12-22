import type { EventInput } from '../core/events'
import type { SyncStatusSnapshot } from '../core/sync-types'
import type { AppendResult, BootReport, EngineNotice } from './engine'

/**
 * The worker boundary. A request always carries a `requestId`; one `result` or
 * `error` comes back with the same id. `ready` is sent once, after boot, and
 * says what the tab may do: replay the tail and serve, or go read-only.
 *
 * Notices (`events-appended`, `read-only`, `wiped`, `warning`) are pushed when
 * they happen, not in reply to anything.
 *
 * `request` is the v1 HTTP surface carried over the port: the same method, the
 * same path (query included) and the same JSON body, answered with the status
 * and body the service would have sent. The router owns that surface; the
 * worker only moves it.
 */
export type EngineRequest =
  | { readonly type: 'append'; readonly requestId: string; readonly events: readonly EventInput[] }
  | { readonly type: 'append-bulk'; readonly requestId: string; readonly events: readonly EventInput[] }
  | { readonly type: 'count'; readonly requestId: string }
  | { readonly type: 'max-seq'; readonly requestId: string }
  | { readonly type: 'projection'; readonly requestId: string }
  | { readonly type: 'checkpoint'; readonly requestId: string }
  | { readonly type: 'wipe'; readonly requestId: string }
  | { readonly type: 'export-bytes'; readonly requestId: string }
  | {
      readonly type: 'request'
      readonly requestId: string
      readonly method: string
      readonly path: string
      readonly body?: unknown
    }
  | { readonly type: 'webmcp-list'; readonly requestId: string }
  | {
      readonly type: 'webmcp-call'
      readonly requestId: string
      readonly name: string
      readonly args?: unknown
      readonly confirmed?: boolean
    }
  | { readonly type: 'sync-status'; readonly requestId: string }
  | { readonly type: 'sync-enable-new'; readonly requestId: string }
  | { readonly type: 'sync-pair'; readonly requestId: string; readonly secret: string }
  | { readonly type: 'sync-export-secrets'; readonly requestId: string }
  | { readonly type: 'sync-now'; readonly requestId: string }
  | { readonly type: 'sync-disable'; readonly requestId: string }
  | { readonly type: 'sync-resume'; readonly requestId: string }
  | { readonly type: 'sync-unlink'; readonly requestId: string }
  | { readonly type: 'sync-rename-device'; readonly requestId: string; readonly name: string }
  | {
      readonly type: 'sync-remove-device'
      readonly requestId: string
      readonly targetDeviceId: string
    }
  | { readonly type: 'sync-rotate-key'; readonly requestId: string }
  | { readonly type: 'sync-delete-remote-and-unlink'; readonly requestId: string }
  | { readonly type: 'sync-visibility'; readonly requestId: string; readonly visible: boolean }
  | { readonly type: 'sync-online'; readonly requestId: string; readonly online: boolean }

export type EngineResponse =
  | ({ readonly type: 'ready' } & BootReport)
  | EngineNotice
  | { readonly type: 'sync-status'; readonly status: SyncStatusSnapshot }
  | {
      readonly type: 'result'
      readonly requestId: string
      /** A reply to a request: the service status and its JSON (or bytes). */
      readonly status?: number
      readonly body?: unknown
      /** A reply to one of the engine's own messages. */
      readonly value?: unknown
    }
  | {
      readonly type: 'error'
      readonly requestId: string
      readonly error: string
      readonly readOnly: boolean
    }
  | { readonly type: 'fatal'; readonly error: string }

export interface CountResult {
  readonly count: number
  /** The journal's last seq, which may be ahead of this tab's view. */
  readonly lastSeq: number
  readonly projectionCount: number
}

export interface ProjectionResult {
  readonly hash: string
  readonly count: number
  readonly lastSeq: number
}

export interface ExportResult {
  readonly bytes: Uint8Array
  readonly size: number
  readonly lastSeq: number
  readonly count: number
}

export type AppendReply = AppendResult
