import type { SyncEnvelope } from '../../core/events'
import type {
  SyncDeleteRemoteResult,
  SyncEnableResult,
  SyncPairResult,
  SyncRollbackReason,
  SyncSecretsExport,
  SyncState,
  SyncStatusSnapshot,
} from '../../core/sync-types'
import type { Engine } from '../engine'
import {
  advanceWatermark,
  checkRollback,
  decodeRecoveryPhrase,
  decodeUtf8Strict,
  decryptChunk,
  deriveSyncKeys,
  encodeRecoveryPhrase,
  encryptChunk,
  fromBase64Url,
  generateDeviceId,
  generateMasterSecret,
  parsePairingFragment,
  resolveRelayBaseUrl,
  toBase64Url,
  type DerivedSyncKeys,
  type EncryptedChunkEnvelope,
} from './crypto'
import {
  createDefaultSyncState,
  type InFlightChunkRecord,
  type PersistedSyncState,
  type SyncStore,
} from './store'

/**
 * Lazy ES-module sync runtime loaded exclusively inside `engine/worker.ts`.
 * Never import this module from `src/` so the classic Dashboard IIFE bundle
 * (`dashboard-*.js`) stays completely free of sync crypto, compression, HLC,
 * and WebSocket code.
 */

const WS_SUBPROTOCOL = 'ppboard-sync-v1'
const DEFAULT_DEBOUNCE_MS = 2_000
const DEFAULT_BASE_BACKOFF_MS = 1_000
const DEFAULT_MAX_BACKOFF_MS = 30_000
const DEFAULT_PULL_LIMIT = 100
/** Keep raw JSON chunks comfortably under the relay's 256 KiB ciphertext cap. */
const MAX_CHUNK_PLAINTEXT_BYTES = 96 * 1024

export interface SyncWebSocketLike {
  readonly readyState: number
  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: any) => void): void
  removeEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: any) => void): void
  send(data: string): void
  close(code?: number, reason?: string): void
}

export interface SyncRuntimeOptions {
  readonly engine: Engine
  readonly store: SyncStore
  readonly emitStatus: (status: SyncStatusSnapshot) => void
  readonly fetch?: typeof globalThis.fetch
  readonly createWebSocket?: (url: string, protocols: string[]) => SyncWebSocketLike
  readonly relayBaseUrl?: string
  readonly now?: () => number
  readonly setTimeout?: typeof globalThis.setTimeout
  readonly clearTimeout?: typeof globalThis.clearTimeout
  readonly debounceMs?: number
  readonly baseBackoffMs?: number
  readonly maxBackoffMs?: number
  readonly visible?: boolean
  readonly online?: boolean
}

interface RelayChunkItem extends EncryptedChunkEnvelope {
  readonly cursor: number
}

interface RelayGetResponse {
  readonly chunks: readonly RelayChunkItem[]
  readonly cursor: number
  readonly nextCursor: number
  readonly hasMore: boolean
  readonly deleted: boolean
}

interface RelayPostResponse {
  readonly cursor: number
  readonly duplicate: boolean
}

const textEncoder = new TextEncoder()

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Parse a user-supplied pairing input: `#sync=<base64url>` fragment/URL,
 * 24-word BIP-39 recovery phrase, or raw 43-char base64url 32-byte secret.
 */
export async function parsePairingSecret(input: string): Promise<Uint8Array> {
  if (typeof input !== 'string') {
    throw new Error('Pairing secret must be a string')
  }
  const trimmed = input.trim()
  if (trimmed === '') {
    throw new Error('Pairing secret is empty')
  }
  if (trimmed.includes('://') || trimmed.startsWith('#') || trimmed.startsWith('sync=')) {
    return parsePairingFragment(trimmed)
  }
  if (/\s/.test(trimmed)) {
    return decodeRecoveryPhrase(trimmed)
  }
  const bytes = fromBase64Url(trimmed)
  if (bytes.byteLength !== 32) {
    throw new Error('Sync Key must be 32 bytes (43 base64url characters), a #sync= link, or a 24-word recovery phrase')
  }
  return bytes
}

function buildWebSocketUrl(baseUrl: string, mailboxId: string): string | null {
  const path = `/v1/mailboxes/${encodeURIComponent(mailboxId)}/ws`
  if (/^https?:\/\//i.test(baseUrl)) {
    const wsBase = baseUrl.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://')
    return `${wsBase}${path}`
  }
  const loc = (globalThis as { location?: { origin?: string; protocol?: string } }).location
  if (!loc?.origin || (loc.protocol !== 'http:' && loc.protocol !== 'https:')) {
    return null
  }
  const wsOrigin = loc.origin.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://')
  const normalizedBase = baseUrl.startsWith('/') ? baseUrl : `/${baseUrl}`
  return `${wsOrigin}${normalizedBase.replace(/\/+$/, '')}${path}`
}

function defaultCreateWebSocket(url: string, protocols: string[]): SyncWebSocketLike {
  if (typeof WebSocket === 'undefined') {
    throw new Error('WebSocket is unavailable in this runtime')
  }
  return new WebSocket(url, protocols) as unknown as SyncWebSocketLike
}

function isNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.name === 'TypeError' || /fetch|network|offline|reset|connect|socket/i.test(error.message)
}

function chunkEnvelopes(
  envelopes: readonly { readonly seq: number; readonly envelope: SyncEnvelope }[],
): Array<Array<{ readonly seq: number; readonly envelope: SyncEnvelope }>> {
  const batches: Array<Array<{ readonly seq: number; readonly envelope: SyncEnvelope }>> = []
  let current: Array<{ readonly seq: number; readonly envelope: SyncEnvelope }> = []
  let currentBytes = 2 // []
  for (const item of envelopes) {
    const serializedLen = textEncoder.encode(JSON.stringify(item.envelope)).byteLength + 1
    if (current.length > 0 && currentBytes + serializedLen > MAX_CHUNK_PLAINTEXT_BYTES) {
      batches.push(current)
      current = []
      currentBytes = 2
    }
    current.push(item)
    currentBytes += serializedLen
  }
  if (current.length > 0) batches.push(current)
  return batches
}

function computeDerivedState(
  persisted: PersistedSyncState,
  flags: {
    readonly syncing: boolean
    readonly offline: boolean
  },
): SyncState {
  if (persisted.deleted) return 'deleted'
  if (persisted.rollbackReasons.length > 0) return 'rollback-warning'
  if (!persisted.enabled || persisted.masterSecret === null) return 'off'
  if (flags.syncing) return 'syncing'
  if (flags.offline) return 'offline'
  if (persisted.lastError !== null) return 'error'
  if (persisted.lastSyncedAt !== null && persisted.pendingCount === 0) return 'synced'
  return 'idle'
}

export function statusFromPersisted(
  persisted: PersistedSyncState,
  flags: { readonly syncing?: boolean; readonly offline?: boolean } = {},
): SyncStatusSnapshot {
  const paired = persisted.masterSecret !== null
  const state = computeDerivedState(persisted, {
    syncing: flags.syncing ?? false,
    offline: flags.offline ?? false,
  })
  return {
    state,
    enabled: persisted.enabled,
    paired,
    deviceId: paired ? persisted.deviceId : null,
    mailboxId: paired ? persisted.mailboxId : null,
    pendingCount: persisted.pendingCount,
    lastSyncedAt: persisted.lastSyncedAt,
    cursor: persisted.watermark.serverCursor,
    peerCount: Object.keys(persisted.watermark.peers).length,
    lastError: persisted.lastError,
    rollbackReasons: persisted.rollbackReasons.map((r) => ({ ...r })),
    deleted: persisted.deleted,
  }
}

export class SyncRuntime {
  private readonly engine: Engine
  private readonly store: SyncStore
  private readonly emitStatus: (status: SyncStatusSnapshot) => void
  private readonly fetchFn: typeof globalThis.fetch
  private readonly createWs: (url: string, protocols: string[]) => SyncWebSocketLike
  private readonly relayBaseUrl: string
  private readonly now: () => number
  private readonly setTimeoutFn: typeof globalThis.setTimeout
  private readonly clearTimeoutFn: typeof globalThis.clearTimeout
  private readonly debounceMs: number
  private readonly baseBackoffMs: number
  private readonly maxBackoffMs: number

  private state: PersistedSyncState
  private keys: DerivedSyncKeys | null = null
  private syncedIdSet: Set<string>
  private lastLogGeneration: number
  private online: boolean
  private offlineError = false
  private syncing = false
  private applyingRemote = false
  private closed = false

  private activeSyncPromise: Promise<SyncStatusSnapshot> | null = null
  private resyncRequested = false
  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectAttempt = 0
  private retryAttempt = 0
  private ws: SyncWebSocketLike | null = null
  private wsCleanup: (() => void) | null = null
  private lastEmittedJson = ''

  constructor(options: SyncRuntimeOptions, initialState: PersistedSyncState) {
    this.engine = options.engine
    this.store = options.store
    this.emitStatus = options.emitStatus
    this.fetchFn = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
    this.createWs = options.createWebSocket ?? defaultCreateWebSocket
    this.relayBaseUrl = resolveRelayBaseUrl(options.relayBaseUrl)
    this.now = options.now ?? (() => Date.now())
    this.setTimeoutFn = options.setTimeout ?? globalThis.setTimeout.bind(globalThis)
    this.clearTimeoutFn = options.clearTimeout ?? globalThis.clearTimeout.bind(globalThis)
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS
    this.baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS
    this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS
    this.online =
      options.online ??
      (typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean'
        ? navigator.onLine
        : true)

    this.state = initialState
    this.syncedIdSet = new Set(initialState.syncedEventIds)
    this.lastLogGeneration = this.engine.logGeneration
  }

  /** Initialize keys and auto-start sync only if already opted in. */
  async start(): Promise<void> {
    if (this.state.masterSecret !== null) {
      this.keys = await deriveSyncKeys(this.state.masterSecret)
      if (this.state.mailboxId !== this.keys.mailboxId) {
        this.state = { ...this.state, mailboxId: this.keys.mailboxId }
        await this.persist()
      }
    }
    this.emit()
    if (this.canRunNetwork()) {
      this.connectWebSocket()
      void this.syncNow().catch(() => undefined)
    }
  }

  getStatus(): SyncStatusSnapshot {
    return statusFromPersisted(this.state, {
      syncing: this.syncing,
      offline: this.state.enabled && !this.state.deleted && (!this.online || this.offlineError),
    })
  }

  private canRunNetwork(): boolean {
    return (
      !this.closed &&
      this.state.enabled &&
      !this.state.deleted &&
      this.state.rollbackReasons.length === 0 &&
      this.state.masterSecret !== null &&
      this.keys !== null
    )
  }

  private emit(force = false): void {
    const status = this.getStatus()
    const serialized = JSON.stringify(status)
    if (!force && serialized === this.lastEmittedJson) return
    this.lastEmittedJson = serialized
    this.emitStatus(status)
  }

  private async persist(): Promise<void> {
    this.state = {
      ...this.state,
      syncedEventIds: [...this.syncedIdSet],
    }
    await this.store.save(this.state)
  }

  private clearTimers(): void {
    if (this.debounceTimer !== null) {
      this.clearTimeoutFn(this.debounceTimer)
      this.debounceTimer = null
    }
    if (this.reconnectTimer !== null) {
      this.clearTimeoutFn(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.retryTimer !== null) {
      this.clearTimeoutFn(this.retryTimer)
      this.retryTimer = null
    }
  }

  private closeWebSocket(): void {
    const cleanup = this.wsCleanup
    const socket = this.ws
    this.wsCleanup = null
    this.ws = null
    if (cleanup) cleanup()
    if (socket) {
      try {
        socket.close(1000, 'sync stopped')
      } catch {
        // Already closed.
      }
    }
  }

  private scheduleReconnect(): void {
    if (!this.canRunNetwork() || !this.online) return
    if (this.reconnectTimer !== null) return
    const delay = Math.min(
      this.maxBackoffMs,
      this.baseBackoffMs * 2 ** Math.min(this.reconnectAttempt, 10),
    )
    this.reconnectAttempt += 1
    this.reconnectTimer = this.setTimeoutFn(() => {
      this.reconnectTimer = null
      if (!this.canRunNetwork() || !this.online) return
      this.connectWebSocket()
    }, delay)
  }

  private scheduleRetry(overrideMs?: number): void {
    if (!this.canRunNetwork() || !this.online) return
    if (this.retryTimer !== null) return
    const delay =
      overrideMs !== undefined
        ? Math.min(this.maxBackoffMs, Math.max(0, overrideMs))
        : Math.min(
            this.maxBackoffMs,
            this.baseBackoffMs * 2 ** Math.min(this.retryAttempt, 10),
          )
    this.retryAttempt += 1
    this.retryTimer = this.setTimeoutFn(() => {
      this.retryTimer = null
      if (!this.canRunNetwork() || !this.online) return
      void this.syncNow().catch(() => undefined)
    }, delay)
  }

  private connectWebSocket(): void {
    if (!this.canRunNetwork() || !this.online || !this.keys) return
    if (this.ws && (this.ws.readyState === 0 || this.ws.readyState === 1)) return

    const url = buildWebSocketUrl(this.relayBaseUrl, this.keys.mailboxId)
    if (!url) return

    let socket: SyncWebSocketLike
    try {
      socket = this.createWs(url, [WS_SUBPROTOCOL, `auth.${this.keys.authToken}`])
    } catch {
      this.scheduleReconnect()
      return
    }

    const onOpen = (): void => {
      if (this.ws !== socket) return
      this.reconnectAttempt = 0
    }

    const onMessage = (event: { data: unknown }): void => {
      if (this.ws !== socket) return
      if (typeof event.data !== 'string') return
      let parsed: unknown
      try {
        parsed = JSON.parse(event.data)
      } catch {
        return
      }
      if (!isRecord(parsed)) return
      if (parsed.type === 'deleted') {
        void this.markDeleted('Remote mailbox was deleted.')
        return
      }
      if (parsed.type === 'cursor' && typeof parsed.cursor === 'number' && Number.isSafeInteger(parsed.cursor) && parsed.cursor >= 0) {
        const check = checkRollback(this.state.watermark, { serverCursor: parsed.cursor })
        if (!check.ok) {
          void this.enterRollbackWarning(check.reasons)
          return
        }
        if (parsed.cursor > this.state.pulledCursor) {
          void this.syncNow().catch(() => undefined)
        }
      }
    }

    const onClose = (): void => {
      if (this.ws !== socket) return
      this.closeWebSocket()
      if (this.canRunNetwork() && this.online) {
        this.scheduleReconnect()
      }
    }

    const onError = (): void => {
      // Close event handles reconnect scheduling.
    }

    socket.addEventListener('open', onOpen)
    socket.addEventListener('message', onMessage)
    socket.addEventListener('close', onClose)
    socket.addEventListener('error', onError)

    this.ws = socket
    this.wsCleanup = () => {
      socket.removeEventListener('open', onOpen)
      socket.removeEventListener('message', onMessage)
      socket.removeEventListener('close', onClose)
      socket.removeEventListener('error', onError)
    }
  }

  private async markDeleted(reason: string): Promise<void> {
    this.clearTimers()
    this.closeWebSocket()
    this.offlineError = false
    this.syncing = false
    this.state = {
      ...this.state,
      enabled: false,
      deleted: true,
      inFlightChunk: null,
      pendingCount: 0,
      lastError: reason,
    }
    await this.persist()
    this.emit(true)
  }

  private async enterRollbackWarning(reasons: readonly SyncRollbackReason[]): Promise<void> {
    this.clearTimers()
    this.closeWebSocket()
    this.syncing = false
    this.offlineError = false
    this.state = {
      ...this.state,
      rollbackReasons: [...reasons],
      lastError: 'Sync paused: the relay reported a shorter history than previously observed.',
    }
    await this.persist()
    this.emit(true)
  }

  private scheduleDebouncedPush(): void {
    if (!this.canRunNetwork()) return
    if (this.debounceTimer !== null) {
      this.clearTimeoutFn(this.debounceTimer)
    }
    this.debounceTimer = this.setTimeoutFn(() => {
      this.debounceTimer = null
      if (!this.canRunNetwork()) return
      void this.syncNow().catch(() => undefined)
    }, this.debounceMs)
  }

  private async collectPendingEnvelopes(): Promise<Array<{ readonly seq: number; readonly envelope: SyncEnvelope }>> {
    const generationChanged = this.engine.logGeneration !== this.lastLogGeneration
    const scanFrom =
      generationChanged || this.state.lastPushedSeq > this.engine.lastSeq
        ? 0
        : this.state.lastPushedSeq
    const envelopes = await this.engine.exportSyncEnvelopes(scanFrom)
    this.lastLogGeneration = this.engine.logGeneration
    const inFlightIds = new Set(this.state.inFlightChunk?.eventIds ?? [])
    const pending: Array<{ readonly seq: number; readonly envelope: SyncEnvelope }> = []
    let seqCursor = scanFrom
    for (const envelope of envelopes) {
      seqCursor += 1
      if (this.syncedIdSet.has(envelope.id) || inFlightIds.has(envelope.id)) {
        continue
      }
      pending.push({ seq: seqCursor, envelope })
    }
    return pending
  }

  private async refreshPendingCount(): Promise<number> {
    if (!this.state.masterSecret || this.state.deleted) {
      if (this.state.pendingCount !== 0) {
        this.state = { ...this.state, pendingCount: 0 }
        await this.persist()
      }
      return 0
    }
    const pending = await this.collectPendingEnvelopes()
    const inFlightCount = this.state.inFlightChunk?.eventIds.length ?? 0
    const count = pending.length + inFlightCount
    if (this.state.pendingCount !== count) {
      this.state = { ...this.state, pendingCount: count }
      await this.persist()
    }
    return count
  }

  onLocalWrite(): void {
    if (this.applyingRemote || !this.canRunNetwork()) return
    void this.refreshPendingCount().then(() => {
      this.emit()
    })
    this.scheduleDebouncedPush()
  }

  onLocalReplaced(): void {
    if (this.applyingRemote) return
    this.lastLogGeneration = -1
    if (!this.canRunNetwork()) return
    void this.refreshPendingCount().then(() => {
      this.emit()
    })
    this.scheduleDebouncedPush()
  }

  async onWipe(): Promise<void> {
    this.clearTimers()
    this.lastLogGeneration = this.engine.logGeneration
    const freshDeviceId = generateDeviceId()
    this.engine.setDeviceId(freshDeviceId)
    this.syncedIdSet.clear()
    this.state = {
      ...this.state,
      deviceId: freshDeviceId,
      lastPushedSeq: 0,
      chunkSeq: 0,
      inFlightChunk: null,
      pendingCount: 0,
      syncedEventIds: [],
    }
    await this.persist()
    this.emit(true)
  }

  async setVisibility(visible: boolean): Promise<SyncStatusSnapshot> {
    if (visible && this.canRunNetwork()) {
      this.connectWebSocket()
      return this.syncNow()
    }
    return this.getStatus()
  }

  async setOnline(online: boolean): Promise<SyncStatusSnapshot> {
    this.online = online
    if (!online) {
      this.closeWebSocket()
      if (this.state.enabled && !this.state.deleted && this.state.rollbackReasons.length === 0) {
        this.offlineError = true
      }
      this.emit(true)
      return this.getStatus()
    }
    this.offlineError = false
    this.reconnectAttempt = 0
    this.retryAttempt = 0
    if (this.canRunNetwork()) {
      this.connectWebSocket()
      return this.syncNow()
    }
    this.emit(true)
    return this.getStatus()
  }

  async enableNew(): Promise<SyncEnableResult> {
    this.clearTimers()
    this.closeWebSocket()

    const masterSecret = generateMasterSecret()
    const deviceId = generateDeviceId()
    const keys = await deriveSyncKeys(masterSecret)
    const recoveryPhrase = await encodeRecoveryPhrase(masterSecret)
    const masterSecretB64Url = toBase64Url(masterSecret)

    this.engine.setDeviceId(deviceId)
    this.keys = keys
    this.syncedIdSet.clear()
    this.lastLogGeneration = -1
    this.offlineError = false
    this.reconnectAttempt = 0
    this.retryAttempt = 0

    this.state = {
      ...createDefaultSyncState(deviceId),
      enabled: true,
      deleted: false,
      masterSecret,
      mailboxId: keys.mailboxId,
    }
    await this.refreshPendingCount()
    await this.persist()
    this.emit(true)

    if (this.online) {
      this.connectWebSocket()
      await this.syncNow()
    }

    return {
      status: this.getStatus(),
      mailboxId: keys.mailboxId,
      recoveryPhrase,
      masterSecretB64Url,
    }
  }

  async pairWithSecret(secretInput: string): Promise<SyncPairResult> {
    // Parse and derive BEFORE touching any existing sync state.
    const masterSecret = await parsePairingSecret(secretInput)
    const keys = await deriveSyncKeys(masterSecret)

    this.clearTimers()
    this.closeWebSocket()

    const deviceId = generateDeviceId()
    this.engine.setDeviceId(deviceId)
    this.keys = keys
    this.syncedIdSet.clear()
    this.lastLogGeneration = -1
    this.offlineError = false
    this.reconnectAttempt = 0
    this.retryAttempt = 0

    this.state = {
      ...createDefaultSyncState(deviceId),
      enabled: true,
      deleted: false,
      masterSecret,
      mailboxId: keys.mailboxId,
    }
    await this.refreshPendingCount()
    await this.persist()
    this.emit(true)

    let merged = 0
    let skippedDuplicates = 0
    let rebuilt = false
    let readOnly = this.engine.readOnly

    if (this.online) {
      this.connectWebSocket()
      const outcome = await this.runSyncCycle()
      merged = outcome.merged
      skippedDuplicates = outcome.skippedDuplicates
      rebuilt = outcome.rebuilt
      readOnly = outcome.readOnly
    }

    return {
      status: this.getStatus(),
      merged,
      skippedDuplicates,
      rebuilt,
      readOnly,
    }
  }

  async exportSecrets(): Promise<SyncSecretsExport> {
    if (!this.state.masterSecret || !this.keys) {
      throw new Error('Sync is not paired on this device')
    }
    return {
      masterSecretB64Url: toBase64Url(this.state.masterSecret),
      recoveryPhrase: await encodeRecoveryPhrase(this.state.masterSecret),
      mailboxId: this.keys.mailboxId,
    }
  }

  async disable(): Promise<SyncStatusSnapshot> {
    this.clearTimers()
    this.closeWebSocket()
    this.offlineError = false
    this.syncing = false
    this.state = {
      ...this.state,
      enabled: false,
    }
    await this.persist()
    this.emit(true)
    return this.getStatus()
  }

  async unlink(): Promise<SyncStatusSnapshot> {
    this.clearTimers()
    this.closeWebSocket()
    const freshDeviceId = generateDeviceId()
    this.engine.setDeviceId(freshDeviceId)
    this.keys = null
    this.syncedIdSet.clear()
    this.lastLogGeneration = this.engine.logGeneration
    this.offlineError = false
    this.syncing = false
    this.reconnectAttempt = 0
    this.retryAttempt = 0
    this.state = createDefaultSyncState(freshDeviceId)
    await this.persist()
    this.emit(true)
    return this.getStatus()
  }

  async deleteRemoteAndUnlink(): Promise<SyncDeleteRemoteResult> {
    if (!this.state.masterSecret || !this.keys) {
      return { remoteDeleted: false, status: this.getStatus() }
    }
    const url = `${this.relayBaseUrl}/v1/mailboxes/${encodeURIComponent(this.keys.mailboxId)}`
    let response: Response
    try {
      response = await this.fetchFn(url, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${this.keys.authToken}`,
        },
      })
    } catch (error) {
      this.offlineError = true
      this.state = { ...this.state, lastError: errorMessage(error) }
      await this.persist()
      this.emit(true)
      throw new Error(`Could not delete remote mailbox: ${errorMessage(error)}`)
    }

    if (response.status === 200 || response.status === 404 || response.status === 410) {
      const status = await this.unlink()
      return { remoteDeleted: true, status }
    }

    const msg = `Remote mailbox deletion failed with HTTP ${response.status}`
    this.state = { ...this.state, lastError: msg }
    await this.persist()
    this.emit(true)
    throw new Error(msg)
  }

  async syncNow(): Promise<SyncStatusSnapshot> {
    if (!this.state.enabled || !this.state.masterSecret || !this.keys) {
      return this.getStatus()
    }
    if (this.state.deleted || this.state.rollbackReasons.length > 0) {
      return this.getStatus()
    }
    if (!this.online) {
      this.offlineError = true
      await this.refreshPendingCount()
      this.emit(true)
      return this.getStatus()
    }
    if (this.activeSyncPromise) {
      this.resyncRequested = true
      await this.activeSyncPromise
      return this.getStatus()
    }
    this.connectWebSocket()
    await this.runSyncCycle()
    return this.getStatus()
  }

  private async runSyncCycle(): Promise<{
    merged: number
    skippedDuplicates: number
    rebuilt: boolean
    readOnly: boolean
  }> {
    let totals = {
      merged: 0,
      skippedDuplicates: 0,
      rebuilt: false,
      readOnly: this.engine.readOnly,
    }
    if (this.activeSyncPromise) {
      this.resyncRequested = true
      await this.activeSyncPromise
      return totals
    }

    const execute = async (): Promise<SyncStatusSnapshot> => {
      this.syncing = true
      this.offlineError = false
      this.emit()

      try {
        do {
          this.resyncRequested = false
          const pulled = await this.pullAll()
          totals = {
            merged: totals.merged + pulled.merged,
            skippedDuplicates: totals.skippedDuplicates + pulled.skippedDuplicates,
            rebuilt: totals.rebuilt || pulled.rebuilt,
            readOnly: pulled.readOnly,
          }
          if (!this.canRunNetwork()) break
          await this.pushAll()
          if (!this.canRunNetwork()) break
        } while (this.resyncRequested && this.canRunNetwork())

        if (this.canRunNetwork()) {
          this.retryAttempt = 0
          await this.refreshPendingCount()
          this.state = {
            ...this.state,
            lastSyncedAt: new Date(this.now()).toISOString(),
            lastError: null,
          }
          await this.persist()
        }
      } catch (error) {
        if (this.state.deleted || this.state.rollbackReasons.length > 0) {
          // Specific terminal/warning state already persisted.
        } else if (isNetworkError(error) || !this.online) {
          this.offlineError = true
          this.state = { ...this.state, lastError: errorMessage(error) }
          await this.refreshPendingCount()
          await this.persist()
          this.scheduleRetry()
        } else {
          this.offlineError = false
          this.state = { ...this.state, lastError: errorMessage(error) }
          await this.refreshPendingCount()
          await this.persist()
          const retryAfterMs = (error as { retryAfterMs?: number }).retryAfterMs
          if (retryAfterMs !== undefined) {
            this.scheduleRetry(retryAfterMs)
          }
        }
      } finally {
        this.syncing = false
        this.emit(true)
      }
      return this.getStatus()
    }

    this.activeSyncPromise = execute()
    try {
      await this.activeSyncPromise
    } finally {
      this.activeSyncPromise = null
    }
    return totals
  }

  private async pullAll(): Promise<{
    merged: number
    skippedDuplicates: number
    rebuilt: boolean
    readOnly: boolean
  }> {
    if (!this.keys) {
      return { merged: 0, skippedDuplicates: 0, rebuilt: false, readOnly: this.engine.readOnly }
    }
    let after = this.state.pulledCursor
    let hasMore = true
    const incomingEnvelopes: SyncEnvelope[] = []
    let nextWatermark = this.state.watermark
    let highestPulled = after

    while (hasMore && this.canRunNetwork()) {
      const url = `${this.relayBaseUrl}/v1/mailboxes/${encodeURIComponent(this.keys.mailboxId)}/chunks?after=${after}&limit=${DEFAULT_PULL_LIMIT}`
      const response = await this.fetchFn(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.keys.authToken}`,
        },
      })

      if (response.status === 410) {
        await this.markDeleted('Remote mailbox was deleted.')
        return { merged: 0, skippedDuplicates: 0, rebuilt: false, readOnly: this.engine.readOnly }
      }
      if (!response.ok) {
        throw new Error(`Sync pull failed with HTTP ${response.status}`)
      }

      const body = (await response.json()) as RelayGetResponse
      if (body.deleted) {
        await this.markDeleted('Remote mailbox was deleted.')
        return { merged: 0, skippedDuplicates: 0, rebuilt: false, readOnly: this.engine.readOnly }
      }

      // 1. Check total server cursor regression against the highest cursor ever seen.
      const cursorCheck = checkRollback(nextWatermark, { serverCursor: body.cursor })
      if (!cursorCheck.ok) {
        await this.enterRollbackWarning(cursorCheck.reasons)
        return { merged: 0, skippedDuplicates: 0, rebuilt: false, readOnly: this.engine.readOnly }
      }

      // 2. Check per-peer chunkSeq regression for new chunks above previous watermark.
      const pageMaxPeers: Record<string, number> = {}
      const regressionReasons: SyncRollbackReason[] = []
      for (const chunk of body.chunks) {
        const prevPeerSeq = this.state.watermark.peers[chunk.deviceId]
        const isOwnSeenChunk =
          chunk.deviceId === this.state.deviceId && chunk.cursor <= this.state.watermark.serverCursor
        if (
          !isOwnSeenChunk &&
          chunk.cursor > this.state.watermark.serverCursor &&
          prevPeerSeq !== undefined &&
          chunk.chunkSeq <= prevPeerSeq
        ) {
          regressionReasons.push({
            kind: 'peer_seq_regression',
            deviceId: chunk.deviceId,
            expected: prevPeerSeq + 1,
            observed: chunk.chunkSeq,
          })
        }
        const currentMax = pageMaxPeers[chunk.deviceId] ?? 0
        if (chunk.chunkSeq > currentMax) {
          pageMaxPeers[chunk.deviceId] = chunk.chunkSeq
        }
      }
      if (regressionReasons.length > 0) {
        await this.enterRollbackWarning(regressionReasons)
        return { merged: 0, skippedDuplicates: 0, rebuilt: false, readOnly: this.engine.readOnly }
      }

      // 3. Decrypt all chunks in this page.
      for (const chunk of body.chunks) {
        const isOwnAlreadyAcked =
          chunk.deviceId === this.state.deviceId && chunk.chunkSeq <= this.state.chunkSeq
        if (isOwnAlreadyAcked) {
          continue
        }
        const plaintextBytes = await decryptChunk({
          encKey: this.keys.encKey,
          mailboxId: this.keys.mailboxId,
          envelope: {
            v: chunk.v,
            deviceId: chunk.deviceId,
            chunkSeq: chunk.chunkSeq,
            iv: chunk.iv,
            ciphertext: chunk.ciphertext,
            codec: chunk.codec,
          },
        })
        const decoded = decodeUtf8Strict(plaintextBytes)
        const parsed = JSON.parse(decoded) as unknown
        if (!Array.isArray(parsed)) {
          throw new Error('Decrypted sync chunk payload is not an event array')
        }
        for (const item of parsed) {
          incomingEnvelopes.push(item as SyncEnvelope)
        }
      }

      // 4. Advance page cursor and watermark monotonically.
      nextWatermark = advanceWatermark(nextWatermark, {
        serverCursor: body.cursor,
        peers: pageMaxPeers,
      })
      const pageEnd = body.chunks.length > 0 ? Math.max(body.nextCursor, body.chunks[body.chunks.length - 1]!.cursor) : body.nextCursor
      highestPulled = Math.max(highestPulled, body.hasMore ? pageEnd : Math.max(pageEnd, body.cursor))
      after = pageEnd
      hasMore = body.hasMore && body.chunks.length > 0

      // Persist progress per page so an interrupted multi-page pull resumes safely.
      this.state = {
        ...this.state,
        watermark: nextWatermark,
        pulledCursor: highestPulled,
      }
      await this.persist()
    }

    if (incomingEnvelopes.length === 0) {
      return { merged: 0, skippedDuplicates: 0, rebuilt: false, readOnly: this.engine.readOnly }
    }

    this.applyingRemote = true
    let mergeResult
    try {
      mergeResult = await this.engine.mergeEvents(incomingEnvelopes)
    } finally {
      this.applyingRemote = false
    }

    if (!mergeResult.readOnly) {
      for (const envelope of incomingEnvelopes) {
        this.syncedIdSet.add(envelope.id)
      }
      await this.persist()
    }

    return {
      merged: mergeResult.merged,
      skippedDuplicates: mergeResult.skippedDuplicates,
      rebuilt: mergeResult.rebuilt,
      readOnly: mergeResult.readOnly,
    }
  }

  private async postInFlightChunk(chunk: InFlightChunkRecord): Promise<void> {
    if (!this.keys) return
    const url = `${this.relayBaseUrl}/v1/mailboxes/${encodeURIComponent(this.keys.mailboxId)}/chunks`
    const response = await this.fetchFn(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.keys.authToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        v: chunk.v,
        deviceId: chunk.deviceId,
        chunkSeq: chunk.chunkSeq,
        iv: chunk.iv,
        ciphertext: chunk.ciphertext,
        codec: chunk.codec,
      }),
    })

    if (response.status === 410) {
      await this.markDeleted('Remote mailbox was deleted.')
      return
    }
    if (response.status === 429) {
      const retryAfterSec = Number(response.headers.get('Retry-After') ?? '5')
      const err = new Error('Sync relay rate limit reached; retrying shortly.') as Error & {
        retryAfterMs?: number
      }
      err.retryAfterMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : 5_000
      throw err
    }
    if (response.status !== 200 && response.status !== 201) {
      throw new Error(`Sync push failed with HTTP ${response.status}`)
    }

    const body = (await response.json()) as RelayPostResponse
    const check = checkRollback(this.state.watermark, { serverCursor: body.cursor })
    if (!check.ok) {
      await this.enterRollbackWarning(check.reasons)
      return
    }

    for (const id of chunk.eventIds) {
      this.syncedIdSet.add(id)
    }

    const prevPulled = this.state.pulledCursor
    const nextWatermark = advanceWatermark(this.state.watermark, {
      serverCursor: body.cursor,
      peers: { [chunk.deviceId]: chunk.chunkSeq },
    })
    // Fast-forward pulledCursor only if no other device slipped a chunk in between.
    const nextPulledCursor = body.cursor === prevPulled + 1 ? body.cursor : prevPulled

    this.state = {
      ...this.state,
      lastPushedSeq: Math.max(this.state.lastPushedSeq, chunk.throughLocalSeq),
      watermark: nextWatermark,
      pulledCursor: nextPulledCursor,
      inFlightChunk: null,
    }
    await this.persist()
  }

  private async pushAll(): Promise<void> {
    if (!this.keys) return

    // Always retry any durable in-flight chunk first with identical bytes/IV.
    if (this.state.inFlightChunk !== null) {
      await this.postInFlightChunk(this.state.inFlightChunk)
      if (!this.canRunNetwork()) return
    }

    const pending = await this.collectPendingEnvelopes()
    if (pending.length === 0) {
      this.state = {
        ...this.state,
        lastPushedSeq: Math.max(this.state.lastPushedSeq, this.engine.lastSeq),
        pendingCount: 0,
      }
      await this.persist()
      return
    }

    const batches = chunkEnvelopes(pending)
    for (const batch of batches) {
      if (!this.canRunNetwork()) return
      const nextChunkSeq = this.state.chunkSeq + 1
      const plaintext = textEncoder.encode(JSON.stringify(batch.map((item) => item.envelope)))
      const encrypted = await encryptChunk({
        encKey: this.keys.encKey,
        mailboxId: this.keys.mailboxId,
        deviceId: this.state.deviceId,
        chunkSeq: nextChunkSeq,
        plaintext,
      })

      const inFlight: InFlightChunkRecord = {
        ...encrypted,
        throughLocalSeq: batch[batch.length - 1]!.seq,
        eventIds: batch.map((item) => item.envelope.id),
      }

      // Persist BEFORE sending so retries after crash/offline resend identical ciphertext & IV.
      this.state = {
        ...this.state,
        chunkSeq: nextChunkSeq,
        inFlightChunk: inFlight,
      }
      await this.persist()

      await this.postInFlightChunk(inFlight)
      if (!this.canRunNetwork()) return
    }

    this.state = {
      ...this.state,
      lastPushedSeq: Math.max(this.state.lastPushedSeq, this.engine.lastSeq),
      pendingCount: 0,
    }
    await this.persist()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.clearTimers()
    this.closeWebSocket()
  }
}

export async function createSyncRuntime(
  options: SyncRuntimeOptions,
  initialState?: PersistedSyncState,
): Promise<SyncRuntime> {
  const loaded = initialState ?? (await options.store.load()) ?? createDefaultSyncState(options.engine.deviceId)
  const runtime = new SyncRuntime(options, loaded)
  await runtime.start()
  return runtime
}
