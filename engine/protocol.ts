import type { EventInput } from '../core/events'
import type { AppendResult, BootReport, EngineNotice } from './engine'

/**
 * The worker boundary. A request always carries a `requestId`; one `result` or
 * `error` comes back with the same id. `ready` is sent once, after boot, and
 * says what the tab may do: replay the tail and serve, or go read-only.
 *
 * Notices (`events-appended`, `read-only`, `wiped`, `warning`) are pushed when
 * they happen, not in reply to anything.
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

export type EngineResponse =
  | ({ readonly type: 'ready' } & BootReport)
  | EngineNotice
  | { readonly type: 'result'; readonly requestId: string; readonly value: unknown }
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
