/**
 * Zero-runtime-cost TypeScript types shared between the worker sync runtime
 * (`engine/sync/*`) and the UI (`src/*`).
 *
 * Importing ONLY types from this module keeps the classic Dashboard IIFE entry
 * bundle (`dashboard-*.js`) completely free of sync runtime, crypto, HLC,
 * compression, or WebSocket code.
 */

export type SyncState =
  | 'off'
  | 'idle'
  | 'synced'
  | 'syncing'
  | 'offline'
  | 'error'
  | 'rollback-warning'
  | 'deleted'

export type SyncDevicePlatform = 'desktop' | 'mobile' | 'tablet' | 'unknown'

export interface SyncDeviceRecord {
  readonly deviceId: string
  readonly name: string
  readonly platform: SyncDevicePlatform
  readonly firstSeenAt: string
  readonly lastActiveAt: string
  readonly leftAt: string | null
  readonly hasEvents?: boolean
  readonly isCurrent?: boolean
}

export type SyncRollbackReason =
  | {
      readonly kind: 'cursor_regression'
      readonly expected: number
      readonly observed: number
    }
  | {
      readonly kind: 'peer_seq_regression'
      readonly deviceId: string
      readonly expected: number
      readonly observed: number
    }

export interface SyncStatusSnapshot {
  readonly state: SyncState
  readonly enabled: boolean
  readonly paired: boolean
  readonly deviceId: string | null
  readonly deviceName: string | null
  readonly devices: readonly SyncDeviceRecord[]
  readonly mailboxId: string | null
  readonly pendingCount: number
  readonly lastSyncedAt: string | null
  readonly cursor: number
  readonly peerCount: number
  readonly lastError: string | null
  readonly rollbackReasons: readonly SyncRollbackReason[]
  readonly deleted: boolean
  readonly removedByPeer?: boolean
}

export interface SyncSecretsExport {
  readonly masterSecretB64Url: string
  readonly recoveryPhrase: string
  readonly mailboxId: string
}

export interface SyncEnableResult {
  readonly status: SyncStatusSnapshot
  readonly mailboxId: string
  readonly recoveryPhrase: string
  readonly masterSecretB64Url: string
}

export interface SyncPairResult {
  readonly status: SyncStatusSnapshot
  readonly merged: number
  readonly skippedDuplicates: number
  readonly rebuilt: boolean
  readonly readOnly: boolean
}

export interface SyncDeleteRemoteResult {
  readonly remoteDeleted: boolean
  readonly status: SyncStatusSnapshot
}

export interface SyncRotateKeyResult {
  readonly status: SyncStatusSnapshot
  readonly mailboxId: string
  readonly recoveryPhrase: string
  readonly masterSecretB64Url: string
  readonly oldMailboxDeleted: boolean
}
