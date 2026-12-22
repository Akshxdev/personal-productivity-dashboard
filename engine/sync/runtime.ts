import type { SyncEnvelope } from '../../core/events'
import type {
  SyncDeleteRemoteResult,
  SyncDevicePlatform,
  SyncDeviceRecord,
  SyncEnableResult,
  SyncPairResult,
  SyncRollbackReason,
  SyncRotateKeyResult,
  SyncSecretsExport,
  SyncState,
  SyncStatusSnapshot,
} from '../../core/sync-types'
import {
  defaultDeviceInfo,
  isSafeDeviceId,
  parseBoundedTimestamp,
  parseDevicePlatform,
  pruneDepartedDevices,
  sanitizeDeviceName,
} from './device-info'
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
  deviceStatusFromPersisted,
  normalizePersistedSyncState,
  type InFlightChunkRecord,
  type PersistedSyncState,
  type SyncStore,
} from './store'

export { defaultDeviceInfo, sanitizeDeviceName } from './device-info'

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
/** Clamp peer-controlled presence clocks so a far-future timestamp cannot pin top sorting. */
const MAX_CONTROL_CLOCK_SKEW_MS = 5 * 60_000
/** Bounded best-effort presence send so offline/hung relays never block local unlink/wipe. */
const DEVICE_LEFT_TIMEOUT_MS = 2_000
/** Bounded best-effort old-mailbox DELETE after a Sync Key rotation. */
const OLD_MAILBOX_DELETE_TIMEOUT_MS = 5_000
const DEFAULT_MAX_MAILBOX_DEVICES = 3

class DeviceLimitError extends Error {
  readonly maxDevices: number
  constructor(maxDevices: number) {
    super(
      `This sync mailbox already has ${maxDevices} paired devices (the maximum). Remove an existing device on another browser or rotate your Sync Key first.`,
    )
    this.name = 'DeviceLimitError'
    this.maxDevices = maxDevices
  }
}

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
  readonly latestCursor?: number
}

interface SyncCycleTotals {
  readonly merged: number
  readonly skippedDuplicates: number
  readonly rebuilt: boolean
  readonly readOnly: boolean
}

const textEncoder = new TextEncoder()

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export type SyncControlPayload =
  | {
      readonly kind: 'device_hello'
      readonly v: 1
      readonly deviceId: string
      readonly name: string
      readonly platform: SyncDevicePlatform
      readonly seenAt: string
    }
  | {
      readonly kind: 'device_left'
      readonly v: 1
      readonly deviceId: string
      readonly leftAt: string
    }
  | {
      readonly kind: 'device_remove'
      readonly v: 1
      readonly deviceId: string
      readonly targetDeviceId: string
      readonly removedAt: string
    }

function maxTimestamp(a: string | null | undefined, b: string): string {
  if (!a) return b
  return Date.parse(a) >= Date.parse(b) ? a : b
}

function clampControlTimestamp(timestamp: string, nowMs: number): string {
  const maxMs = nowMs + MAX_CONTROL_CLOCK_SKEW_MS
  const observed = Date.parse(timestamp)
  return new Date(Math.min(observed, maxMs)).toISOString()
}

async function settlesWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    let settled = false
    const timer = globalThis.setTimeout(() => {
      if (settled) return
      settled = true
      resolve(false)
    }, timeoutMs)
    promise.then(
      () => {
        if (settled) return
        settled = true
        globalThis.clearTimeout(timer)
        resolve(true)
      },
      () => {
        if (settled) return
        settled = true
        globalThis.clearTimeout(timer)
        resolve(true)
      },
    )
  })
}

function parseControlPayload(parsed: unknown, chunkDeviceId: string): SyncControlPayload | null {
  if (!isRecord(parsed)) return null
  if (parsed.kind === 'device_hello') {
    if (parsed.v !== 1) return null
    if (
      typeof parsed.deviceId !== 'string' ||
      !isSafeDeviceId(parsed.deviceId) ||
      parsed.deviceId !== chunkDeviceId
    ) {
      return null
    }
    if (typeof parsed.name !== 'string') return null
    const name = sanitizeDeviceName(parsed.name)
    if (name === '') return null
    const platform = parseDevicePlatform(parsed.platform)
    if (platform === null) return null
    const seenAt = parseBoundedTimestamp(parsed.seenAt)
    if (seenAt === null) return null
    return {
      kind: 'device_hello',
      v: 1,
      deviceId: parsed.deviceId,
      name,
      platform,
      seenAt,
    }
  }
  if (parsed.kind === 'device_left') {
    if (parsed.v !== 1) return null
    if (
      typeof parsed.deviceId !== 'string' ||
      !isSafeDeviceId(parsed.deviceId) ||
      parsed.deviceId !== chunkDeviceId
    ) {
      return null
    }
    const leftAt = parseBoundedTimestamp(parsed.leftAt)
    if (leftAt === null) return null
    return { kind: 'device_left', v: 1, deviceId: parsed.deviceId, leftAt }
  }
  if (parsed.kind === 'device_remove') {
    if (parsed.v !== 1) return null
    if (
      typeof parsed.deviceId !== 'string' ||
      !isSafeDeviceId(parsed.deviceId) ||
      parsed.deviceId !== chunkDeviceId
    ) {
      return null
    }
    if (
      typeof parsed.targetDeviceId !== 'string' ||
      !isSafeDeviceId(parsed.targetDeviceId) ||
      parsed.targetDeviceId === parsed.deviceId
    ) {
      return null
    }
    const removedAt = parseBoundedTimestamp(parsed.removedAt)
    if (removedAt === null) return null
    return {
      kind: 'device_remove',
      v: 1,
      deviceId: parsed.deviceId,
      targetDeviceId: parsed.targetDeviceId,
      removedAt,
    }
  }
  return null
}

function touchPeerOnEventChunk(
  devices: Readonly<Record<string, SyncDeviceRecord>>,
  deviceId: string,
  nowIso: string,
): Record<string, SyncDeviceRecord> {
  if (!isSafeDeviceId(deviceId)) return devices as Record<string, SyncDeviceRecord>
  const out: Record<string, SyncDeviceRecord> = Object.create(null)
  Object.assign(out, devices)
  const existing = Object.hasOwn(out, deviceId) ? out[deviceId] : undefined
  if (existing) {
    out[deviceId] = {
      ...existing,
      lastActiveAt: maxTimestamp(existing.lastActiveAt, nowIso),
      hasEvents: true,
    }
    return out
  }
  out[deviceId] = {
    deviceId,
    name: 'Paired device',
    platform: 'unknown',
    firstSeenAt: nowIso,
    lastActiveAt: nowIso,
    leftAt: null,
    hasEvents: true,
  }
  return out
}

function applyControlToDevices(
  devices: Readonly<Record<string, SyncDeviceRecord>>,
  control: SyncControlPayload,
  nowMs: number,
): Record<string, SyncDeviceRecord> {
  if (!isSafeDeviceId(control.deviceId)) return devices as Record<string, SyncDeviceRecord>
  const existing = Object.hasOwn(devices, control.deviceId) ? devices[control.deviceId] : undefined
  const out: Record<string, SyncDeviceRecord> = Object.create(null)
  Object.assign(out, devices)
  if (control.kind === 'device_hello') {
    const seenAt = clampControlTimestamp(control.seenAt, nowMs)
    if (existing && existing.leftAt !== null && Date.parse(seenAt) <= Date.parse(existing.leftAt)) {
      return devices as Record<string, SyncDeviceRecord>
    }
    out[control.deviceId] = {
      deviceId: control.deviceId,
      name: control.name,
      platform: control.platform,
      firstSeenAt: existing?.firstSeenAt ?? seenAt,
      lastActiveAt: maxTimestamp(existing?.lastActiveAt, seenAt),
      leftAt: null,
      ...(existing?.hasEvents !== undefined ? { hasEvents: existing.hasEvents } : {}),
    }
    return out
  }
  if (control.kind === 'device_remove') {
    if (!isSafeDeviceId(control.targetDeviceId)) return devices as Record<string, SyncDeviceRecord>
    const targetId = control.targetDeviceId
    const targetExisting = Object.hasOwn(devices, targetId) ? devices[targetId] : undefined
    const removedAt = clampControlTimestamp(control.removedAt, nowMs)
    const base: SyncDeviceRecord = targetExisting ?? {
      deviceId: targetId,
      name: 'Paired device',
      platform: 'unknown',
      firstSeenAt: removedAt,
      lastActiveAt: removedAt,
      leftAt: null,
    }
    out[targetId] = {
      ...base,
      leftAt: targetExisting?.leftAt ? maxTimestamp(targetExisting.leftAt, removedAt) : removedAt,
      lastActiveAt: maxTimestamp(targetExisting?.lastActiveAt ?? base.lastActiveAt, removedAt),
    }
    return out
  }
  const leftAt = clampControlTimestamp(control.leftAt, nowMs)
  const base: SyncDeviceRecord = existing ?? {
    deviceId: control.deviceId,
    name: 'Paired device',
    platform: 'unknown',
    firstSeenAt: leftAt,
    lastActiveAt: leftAt,
    leftAt: null,
  }
  out[control.deviceId] = {
    ...base,
    leftAt: existing?.leftAt ? maxTimestamp(existing.leftAt, leftAt) : leftAt,
    lastActiveAt: maxTimestamp(existing?.lastActiveAt ?? base.lastActiveAt, leftAt),
  }
  return out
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
  const deviceFields = deviceStatusFromPersisted(persisted)
  return {
    state,
    enabled: persisted.enabled,
    paired,
    deviceId: paired ? persisted.deviceId : null,
    deviceName: deviceFields.deviceName,
    devices: deviceFields.devices,
    mailboxId: paired ? persisted.mailboxId : null,
    pendingCount: persisted.pendingCount,
    lastSyncedAt: persisted.lastSyncedAt,
    cursor: persisted.watermark.serverCursor,
    peerCount: deviceFields.peerCount,
    lastError: persisted.lastError,
    rollbackReasons: persisted.rollbackReasons.map((r) => ({ ...r })),
    deleted: persisted.deleted,
    ...(persisted.removedByPeer ? { removedByPeer: true } : {}),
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
  private controlInProgress = false

  private activeSyncPromise: Promise<SyncCycleTotals> | null = null
  private resyncRequested = false
  private lifecycleEpoch = 0
  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectAttempt = 0
  private retryAttempt = 0
  private lastDeviceLimitError: DeviceLimitError | null = null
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

    const normalized = normalizePersistedSyncState(initialState)
    this.state =
      normalized ??
      createDefaultSyncState(initialState.deviceId || options.engine.deviceId, {
        now: new Date(this.now()).toISOString(),
      })
    this.syncedIdSet = new Set(this.state.syncedEventIds)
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

  /**
   * Serialize a control operation (remove device / rotate key) behind any
   * active sync cycle and hold the active-sync gate so no concurrent cycle can
   * allocate a racing `chunkSeq`.
   */
  private async withExclusiveSync<T>(work: () => Promise<T>): Promise<T> {
    while (this.activeSyncPromise) {
      const active = this.activeSyncPromise
      try {
        await active
      } catch {
        // The control operation re-validates state after the gate is acquired.
      }
    }
    let release!: () => void
    const gate = new Promise<SyncCycleTotals>((resolve) => {
      release = () =>
        resolve({
          merged: 0,
          skippedDuplicates: 0,
          rebuilt: false,
          readOnly: this.engine.readOnly,
        })
    })
    this.activeSyncPromise = gate
    this.controlInProgress = true
    try {
      return await work()
    } finally {
      this.controlInProgress = false
      if (this.activeSyncPromise === gate) this.activeSyncPromise = null
      release()
    }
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
    if (this.controlInProgress || !this.canRunNetwork() || !this.online) return
    if (this.reconnectTimer !== null) return
    const delay = Math.min(
      this.maxBackoffMs,
      this.baseBackoffMs * 2 ** Math.min(this.reconnectAttempt, 10),
    )
    this.reconnectAttempt += 1
    this.reconnectTimer = this.setTimeoutFn(() => {
      this.reconnectTimer = null
      if (this.controlInProgress || !this.canRunNetwork() || !this.online) return
      this.connectWebSocket()
    }, delay)
  }

  private scheduleRetry(overrideMs?: number): void {
    if (this.controlInProgress || !this.canRunNetwork() || !this.online) return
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
      if (this.controlInProgress || !this.canRunNetwork() || !this.online) return
      void this.syncNow().catch(() => undefined)
    }, delay)
  }

  private connectWebSocket(allowDuringControl = false): void {
    if ((!allowDuringControl && this.controlInProgress) || !this.canRunNetwork() || !this.online || !this.keys) {
      return
    }
    if (this.ws && (this.ws.readyState === 0 || this.ws.readyState === 1)) return

    const mailboxId = this.keys.mailboxId
    const url = buildWebSocketUrl(this.relayBaseUrl, mailboxId)
    if (!url) return

    let socket: SyncWebSocketLike
    try {
      socket = this.createWs(url, [WS_SUBPROTOCOL, `auth.${this.keys.authToken}`])
    } catch {
      this.scheduleReconnect()
      return
    }

    const onOpen = (): void => {
      if (this.ws !== socket || this.keys?.mailboxId !== mailboxId) return
      this.reconnectAttempt = 0
    }

    const onMessage = (event: { data: unknown }): void => {
      if (this.ws !== socket || this.keys?.mailboxId !== mailboxId) return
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
      if (this.keys?.mailboxId === mailboxId && !this.controlInProgress && this.canRunNetwork() && this.online) {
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
    this.lifecycleEpoch += 1
    this.clearTimers()
    this.closeWebSocket()
    this.offlineError = false
    this.syncing = false
    this.activeSyncPromise = null
    this.state = {
      ...this.state,
      enabled: false,
      deleted: true,
      pendingHello: false,
      inFlightChunk: null,
      pendingCount: 0,
      lastError: reason,
    }
    await this.persist()
    this.emit(true)
  }

  private async enterRollbackWarning(reasons: readonly SyncRollbackReason[]): Promise<void> {
    this.lifecycleEpoch += 1
    this.clearTimers()
    this.closeWebSocket()
    this.syncing = false
    this.activeSyncPromise = null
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

  private async collectPendingEnvelopes(): Promise<{
    pending: Array<{ readonly seq: number; readonly envelope: SyncEnvelope }>
    observedSeq: number
  }> {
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
    return { pending, observedSeq: seqCursor }
  }

  private async refreshPendingCount(epoch: number = this.lifecycleEpoch): Promise<number> {
    if (!this.state.masterSecret || this.state.deleted) {
      if (this.state.pendingCount !== 0) {
        this.state = { ...this.state, pendingCount: 0 }
        await this.persist()
      }
      return 0
    }
    const { pending } = await this.collectPendingEnvelopes()
    if (epoch !== this.lifecycleEpoch) return this.state.pendingCount
    const inFlightCount = this.state.inFlightChunk?.eventIds.length ?? 0
    const count = pending.length + inFlightCount
    if (this.state.pendingCount !== count) {
      this.state = { ...this.state, pendingCount: count }
      await this.persist()
    }
    return count
  }

  onLocalWrite(): void {
    if (this.applyingRemote || this.controlInProgress || !this.canRunNetwork()) return
    const epoch = this.lifecycleEpoch
    void this.refreshPendingCount(epoch)
      .then(() => {
        if (epoch === this.lifecycleEpoch) this.emit()
      })
      .catch(() => undefined)
    this.scheduleDebouncedPush()
  }

  onLocalReplaced(): void {
    if (this.applyingRemote) return
    this.lastLogGeneration = -1
    if (this.controlInProgress || !this.canRunNetwork()) return
    const epoch = this.lifecycleEpoch
    void this.refreshPendingCount(epoch)
      .then(() => {
        if (epoch === this.lifecycleEpoch) this.emit()
      })
      .catch(() => undefined)
    this.scheduleDebouncedPush()
  }

  async onWipe(): Promise<void> {
    try {
      await this.attemptDeviceLeftBestEffort()
    } catch {
      // Presence is best effort; local wipe must still proceed honestly.
    }
    this.lifecycleEpoch += 1
    this.clearTimers()
    this.closeWebSocket()
    this.syncing = false
    this.activeSyncPromise = null
    this.lastLogGeneration = this.engine.logGeneration
    const freshDeviceId = generateDeviceId()
    this.engine.setDeviceId(freshDeviceId)
    this.syncedIdSet.clear()
    const oldDeviceId = this.state.deviceId
    const oldOwn = this.state.devices[oldDeviceId]
    const nowIso = new Date(this.now()).toISOString()
    const nextDevices: Record<string, SyncDeviceRecord> = { ...this.state.devices }
    delete nextDevices[oldDeviceId]
    nextDevices[freshDeviceId] = {
      deviceId: freshDeviceId,
      name: this.state.deviceName,
      platform: oldOwn?.platform ?? defaultDeviceInfo().platform,
      firstSeenAt: nowIso,
      lastActiveAt: nowIso,
      leftAt: null,
      ...(oldOwn?.hasEvents !== undefined ? { hasEvents: oldOwn.hasEvents } : {}),
    }
    this.state = {
      ...this.state,
      deviceId: freshDeviceId,
      devices: nextDevices,
      removedByPeer: false,
      pendingHello: false,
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
    if (visible && !this.controlInProgress && this.canRunNetwork()) {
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
    if (!this.controlInProgress && this.canRunNetwork()) {
      this.connectWebSocket()
      return this.syncNow()
    }
    this.emit(true)
    return this.getStatus()
  }

  async enableNew(): Promise<SyncEnableResult> {
    this.lifecycleEpoch += 1
    const epoch = this.lifecycleEpoch
    this.clearTimers()
    this.closeWebSocket()
    this.syncing = false
    this.activeSyncPromise = null

    const masterSecret = generateMasterSecret()
    const deviceId = generateDeviceId()
    const keys = await deriveSyncKeys(masterSecret)
    const recoveryPhrase = await encodeRecoveryPhrase(masterSecret)
    const masterSecretB64Url = toBase64Url(masterSecret)
    if (epoch !== this.lifecycleEpoch) {
      return {
        status: this.getStatus(),
        mailboxId: keys.mailboxId,
        recoveryPhrase,
        masterSecretB64Url,
      }
    }

    this.engine.setDeviceId(deviceId)
    this.keys = keys
    this.syncedIdSet.clear()
    this.lastLogGeneration = -1
    this.offlineError = false
    this.reconnectAttempt = 0
    this.retryAttempt = 0

    const deviceInfo = defaultDeviceInfo()
    const nowIso = new Date(this.now()).toISOString()
    this.state = {
      ...createDefaultSyncState(deviceId, {
        deviceName: sanitizeDeviceName(this.state.deviceName) || deviceInfo.name,
        platform: deviceInfo.platform,
        now: nowIso,
      }),
      enabled: true,
      deleted: false,
      pendingHello: true,
      masterSecret,
      mailboxId: keys.mailboxId,
    }
    await this.refreshPendingCount(epoch)
    if (epoch !== this.lifecycleEpoch) {
      return {
        status: this.getStatus(),
        mailboxId: keys.mailboxId,
        recoveryPhrase,
        masterSecretB64Url,
      }
    }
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
    const deviceId = generateDeviceId()

    // Atomically claim a relay device slot BEFORE mutating local state or pulling events.
    if (this.online) {
      let claimResponse: Response | null = null
      try {
        claimResponse = await this.fetchFn(
          `${this.relayBaseUrl}/v1/mailboxes/${encodeURIComponent(keys.mailboxId)}/devices/${encodeURIComponent(deviceId)}`,
          {
            method: 'PUT',
            headers: {
              Authorization: `Bearer ${keys.authToken}`,
            },
          },
        )
      } catch {
        // Offline/transient probe failure falls through to normal pairing flow.
      }
      if (claimResponse && claimResponse.status === 409) {
        let conflictBody: { error?: unknown; maxDevices?: unknown } | null = null
        try {
          conflictBody = (await claimResponse.json()) as { error?: unknown; maxDevices?: unknown }
        } catch {
          conflictBody = null
        }
        if (conflictBody?.error === 'device_limit_reached') {
          const maxDevices =
            typeof conflictBody.maxDevices === 'number' && conflictBody.maxDevices > 0
              ? conflictBody.maxDevices
              : DEFAULT_MAX_MAILBOX_DEVICES
          throw new DeviceLimitError(maxDevices)
        }
      }
    }

    this.lifecycleEpoch += 1
    const epoch = this.lifecycleEpoch
    this.clearTimers()
    this.closeWebSocket()
    this.syncing = false
    this.activeSyncPromise = null
    this.lastDeviceLimitError = null

    this.engine.setDeviceId(deviceId)
    this.keys = keys
    this.syncedIdSet.clear()
    this.lastLogGeneration = -1
    this.offlineError = false
    this.reconnectAttempt = 0
    this.retryAttempt = 0

    const deviceInfo = defaultDeviceInfo()
    const nowIso = new Date(this.now()).toISOString()
    this.state = {
      ...createDefaultSyncState(deviceId, {
        deviceName: sanitizeDeviceName(this.state.deviceName) || deviceInfo.name,
        platform: deviceInfo.platform,
        now: nowIso,
      }),
      enabled: true,
      deleted: false,
      pendingHello: true,
      masterSecret,
      mailboxId: keys.mailboxId,
    }
    await this.refreshPendingCount(epoch)
    if (epoch !== this.lifecycleEpoch) {
      return {
        status: this.getStatus(),
        merged: 0,
        skippedDuplicates: 0,
        rebuilt: false,
        readOnly: this.engine.readOnly,
      }
    }
    await this.persist()
    this.emit(true)

    let merged = 0
    let skippedDuplicates = 0
    let rebuilt = false
    let readOnly = this.engine.readOnly

    if (this.online) {
      this.connectWebSocket()
      const outcome = await this.runSyncCycle()
      if (this.lastDeviceLimitError) {
        const limitErr = this.lastDeviceLimitError
        this.lastDeviceLimitError = null
        if (this.state.masterSecret !== null) {
          await this.resetUnlinked()
        }
        throw limitErr
      }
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
    this.lifecycleEpoch += 1
    this.clearTimers()
    this.closeWebSocket()
    this.offlineError = false
    this.syncing = false
    this.activeSyncPromise = null
    this.state = {
      ...this.state,
      enabled: false,
    }
    await this.persist()
    this.emit(true)
    return this.getStatus()
  }

  async resume(): Promise<SyncStatusSnapshot> {
    if (!this.state.masterSecret || !this.keys) {
      throw new Error('Sync is not paired on this device')
    }
    if (this.state.deleted) {
      throw new Error('Remote mailbox was deleted; unlink before re-enabling sync')
    }
    if (this.closed) {
      return this.getStatus()
    }
    this.lifecycleEpoch += 1
    this.clearTimers()
    this.closeWebSocket()
    this.offlineError = false
    this.syncing = false
    this.activeSyncPromise = null
    this.reconnectAttempt = 0
    this.retryAttempt = 0
    this.state = {
      ...this.state,
      enabled: true,
    }
    await this.persist()
    this.emit(true)
    if (this.canRunNetwork()) {
      this.connectWebSocket()
      return this.syncNow()
    }
    return this.getStatus()
  }

  async renameDevice(rawName: string): Promise<SyncStatusSnapshot> {
    if (typeof rawName !== 'string') throw new Error('Device name must be a string')
    const name = sanitizeDeviceName(rawName)
    if (name === '') throw new Error('Device name cannot be empty')
    const epoch = this.lifecycleEpoch
    const nowIso = new Date(this.now()).toISOString()
    const existingOwn = this.state.devices[this.state.deviceId]
    const own: SyncDeviceRecord = {
      deviceId: this.state.deviceId,
      name,
      platform: existingOwn?.platform ?? defaultDeviceInfo().platform,
      firstSeenAt: existingOwn?.firstSeenAt ?? nowIso,
      lastActiveAt: nowIso,
      leftAt: null,
      ...(existingOwn?.hasEvents !== undefined ? { hasEvents: existingOwn.hasEvents } : {}),
    }
    this.state = {
      ...this.state,
      deviceName: name,
      pendingHello: this.state.masterSecret !== null && !this.state.deleted,
      devices: { ...this.state.devices, [this.state.deviceId]: own },
    }
    await this.persist()
    if (epoch !== this.lifecycleEpoch) return this.getStatus()
    this.emit(true)
    if (this.canRunNetwork() && this.online) {
      this.connectWebSocket()
      await this.syncNow()
    }
    if (epoch !== this.lifecycleEpoch) return this.getStatus()
    return this.getStatus()
  }

  private async attemptDeviceLeftBestEffort(): Promise<void> {
    if (!this.state.enabled || !this.online || this.closed || !this.keys || this.state.deleted) {
      return
    }
    if (this.activeSyncPromise) {
      const active = this.activeSyncPromise
      const drained = await settlesWithin(
        active.then(
          () => undefined,
          () => undefined,
        ),
        DEVICE_LEFT_TIMEOUT_MS,
      )
      if (!drained) return
    }
    if (!this.state.enabled || !this.online || this.closed || !this.keys || this.state.deleted) {
      return
    }
    // Bump lifecycleEpoch and stop timers/socket BEFORE persisting chunkSeq and
    // posting device_left so no concurrent pushAll() or debounced timer can
    // allocate chunkSeq N+2 and land ahead of N+1 on the relay.
    this.lifecycleEpoch += 1
    this.clearTimers()
    this.closeWebSocket()
    this.syncing = false
    this.activeSyncPromise = null
    const keys = this.keys
    const deviceId = this.state.deviceId
    const chunkSeq = this.state.chunkSeq + 1
    const leftAt = new Date(this.now()).toISOString()
    this.state = { ...this.state, chunkSeq }
    await this.persist()
    if (
      !this.state.enabled ||
      !this.online ||
      this.closed ||
      this.state.deleted ||
      this.state.deviceId !== deviceId
    ) {
      return
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    const abortTimer = controller
      ? this.setTimeoutFn(() => controller.abort(), DEVICE_LEFT_TIMEOUT_MS)
      : null
    try {
      await settlesWithin(
        this.postControlChunkBestEffort(
          keys,
          deviceId,
          chunkSeq,
          {
            kind: 'device_left',
            v: 1,
            deviceId,
            leftAt,
          },
          controller?.signal,
        ),
        DEVICE_LEFT_TIMEOUT_MS,
      )
    } finally {
      if (abortTimer !== null) this.clearTimeoutFn(abortTimer)
      controller?.abort()
    }

    // Give slot release its own bounded timeout so a slow presence POST cannot starve it.
    await this.releaseDeviceSlotBounded(keys, deviceId)
  }

  private async releaseDeviceSlotBounded(keys: DerivedSyncKeys, deviceId: string): Promise<boolean> {
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    const abortTimer = controller
      ? this.setTimeoutFn(() => controller.abort(), DEVICE_LEFT_TIMEOUT_MS)
      : null
    let released = false
    try {
      const settled = await settlesWithin(
        this.releaseDeviceSlot(keys, deviceId, controller?.signal).then((ok) => {
          released = ok
        }),
        DEVICE_LEFT_TIMEOUT_MS,
      )
      return settled && released
    } catch {
      return false
    } finally {
      if (abortTimer !== null) this.clearTimeoutFn(abortTimer)
      controller?.abort()
    }
  }

  private async releaseDeviceSlot(
    keys: DerivedSyncKeys,
    deviceId: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    try {
      const response = await this.fetchFn(
        `${this.relayBaseUrl}/v1/mailboxes/${encodeURIComponent(keys.mailboxId)}/devices/${encodeURIComponent(deviceId)}`,
        {
          method: 'DELETE',
          headers: {
            Authorization: `Bearer ${keys.authToken}`,
          },
          ...(signal ? { signal } : {}),
        },
      )
      return response.ok || response.status === 404 || response.status === 410
    } catch {
      return false
    }
  }

  private async postControlChunkBestEffort(
    keys: DerivedSyncKeys,
    deviceId: string,
    chunkSeq: number,
    control: SyncControlPayload,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      const plaintext = textEncoder.encode(JSON.stringify(control))
      const encrypted = await encryptChunk({
        encKey: keys.encKey,
        mailboxId: keys.mailboxId,
        deviceId,
        chunkSeq,
        plaintext,
      })
      await this.fetchFn(
        `${this.relayBaseUrl}/v1/mailboxes/${encodeURIComponent(keys.mailboxId)}/chunks`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${keys.authToken}`,
            'Content-Type': 'application/json',
          },
          ...(signal ? { signal } : {}),
          body: JSON.stringify({
            v: encrypted.v,
            deviceId: encrypted.deviceId,
            chunkSeq: encrypted.chunkSeq,
            iv: encrypted.iv,
            ciphertext: encrypted.ciphertext,
            codec: encrypted.codec,
          }),
        },
      )
    } catch {
      // Best effort: unlink still resets locally even when offline or the relay is unreachable.
    }
  }

  async unlink(): Promise<SyncStatusSnapshot> {
    try {
      await this.attemptDeviceLeftBestEffort()
    } catch {
      // Presence is best effort; local unlink must still proceed honestly.
    }
    return this.resetUnlinked()
  }

  private async resetUnlinked(
    options: { readonly removedByPeer?: boolean } = {},
  ): Promise<SyncStatusSnapshot> {
    this.lifecycleEpoch += 1
    this.clearTimers()
    this.closeWebSocket()
    const freshDeviceId = generateDeviceId()
    this.engine.setDeviceId(freshDeviceId)
    this.keys = null
    this.syncedIdSet.clear()
    this.lastLogGeneration = this.engine.logGeneration
    this.offlineError = false
    this.syncing = false
    this.activeSyncPromise = null
    this.reconnectAttempt = 0
    this.retryAttempt = 0
    this.state = {
      ...createDefaultSyncState(freshDeviceId, {
        deviceName: this.state.deviceName,
        now: new Date(this.now()).toISOString(),
      }),
      ...(options.removedByPeer ? { removedByPeer: true } : {}),
    }
    await this.persist()
    this.emit(true)
    return this.getStatus()
  }

  async deleteRemoteAndUnlink(): Promise<SyncDeleteRemoteResult> {
    if (!this.state.masterSecret || !this.keys) {
      return { remoteDeleted: false, status: this.getStatus() }
    }
    const epoch = this.lifecycleEpoch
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
      if (epoch === this.lifecycleEpoch) {
        this.offlineError = true
        this.state = { ...this.state, lastError: errorMessage(error) }
        await this.persist()
        this.emit(true)
      }
      throw new Error(`Could not delete remote mailbox: ${errorMessage(error)}`)
    }

    if (response.status === 200 || response.status === 404 || response.status === 410) {
      const status = await this.resetUnlinked()
      return { remoteDeleted: true, status }
    }

    const msg = `Remote mailbox deletion failed with HTTP ${response.status}`
    if (epoch === this.lifecycleEpoch) {
      this.state = { ...this.state, lastError: msg }
      await this.persist()
      this.emit(true)
    }
    throw new Error(msg)
  }

  private async resumeControlNetwork(epoch: number): Promise<void> {
    if (epoch !== this.lifecycleEpoch) return
    if (!this.canRunNetwork()) return
    if (this.online) this.connectWebSocket(true)
    await this.refreshPendingCount(epoch).catch(() => undefined)
    if (epoch !== this.lifecycleEpoch) return
    this.emit(true)
    if (this.state.pendingCount > 0 || this.state.inFlightChunk !== null) {
      const wasControl = this.controlInProgress
      this.controlInProgress = false
      try {
        this.scheduleRetry()
      } finally {
        this.controlInProgress = wasControl
      }
    }
  }

  private assertSyncControlReady(offlineMessage: string, deletedMessage: string): void {
    if (!this.state.masterSecret || !this.keys) {
      throw new Error('Sync is not paired on this device')
    }
    if (this.state.deleted) {
      throw new Error(deletedMessage)
    }
    if (!this.state.enabled) {
      throw new Error('Sync is disabled on this device')
    }
    if (this.state.rollbackReasons.length > 0) {
      throw new Error('Sync is paused while a rollback warning is active')
    }
    if (!this.online) {
      throw new Error(offlineMessage)
    }
  }

  private assertCanRemoveDevice(targetDeviceId: string): void {
    this.assertSyncControlReady(
      'Reconnect to the relay to remove a device.',
      'Remote mailbox was deleted; unlink before removing devices',
    )
    if (targetDeviceId === this.state.deviceId) {
      throw new Error('Cannot remove the current device; use Unlink instead.')
    }
  }

  private assertCanRotateKey(): void {
    this.assertSyncControlReady(
      'Reconnect to the relay before rotating your Sync Key.',
      'Remote mailbox was deleted; unlink before rotating your Sync Key',
    )
  }

  async removeDevice(targetDeviceId: string): Promise<SyncStatusSnapshot> {
    if (!isSafeDeviceId(targetDeviceId)) {
      throw new Error('Invalid device ID')
    }
    this.assertCanRemoveDevice(targetDeviceId)
    return this.withExclusiveSync(async () => {
      this.assertCanRemoveDevice(targetDeviceId)
      if (!this.keys) {
        throw new Error('Sync is not paired on this device')
      }
      const keys = this.keys
      const deviceId = this.state.deviceId
      this.lifecycleEpoch += 1
      const epoch = this.lifecycleEpoch
      this.clearTimers()
      this.closeWebSocket()
      this.syncing = false
      this.offlineError = false
      this.reconnectAttempt = 0
      this.retryAttempt = 0
      const retryMessage =
        'Could not reach the relay to remove this device yet. Reconnect and try again.'

      const failRemove = async (): Promise<never> => {
        if (epoch === this.lifecycleEpoch) {
          this.state = { ...this.state, lastError: retryMessage }
          await this.persist()
          this.emit(true)
          await this.resumeControlNetwork(epoch)
        }
        throw new Error(retryMessage)
      }

      // Flush any durable in-flight chunk FIRST so we never overwrite it.
      if (this.state.inFlightChunk !== null) {
        try {
          await this.postInFlightChunk(this.state.inFlightChunk, epoch)
        } catch {
          return failRemove()
        }
        if (this.state.deleted) {
          throw new Error('This synced mailbox was deleted on another device.')
        }
        if (epoch !== this.lifecycleEpoch) {
          throw new Error('Sync state changed; device was not removed')
        }
      }

      const nowIso = new Date(this.now()).toISOString()
      const nextChunkSeq = this.state.chunkSeq + 1
      const control: SyncControlPayload = {
        kind: 'device_remove',
        v: 1,
        deviceId,
        targetDeviceId,
        removedAt: nowIso,
      }
      const plaintext = textEncoder.encode(JSON.stringify(control))
      const encrypted = await encryptChunk({
        encKey: keys.encKey,
        mailboxId: keys.mailboxId,
        deviceId,
        chunkSeq: nextChunkSeq,
        plaintext,
      })
      if (epoch !== this.lifecycleEpoch) {
        throw new Error('Sync state changed; device was not removed')
      }
      if (this.state.deleted) {
        throw new Error('This synced mailbox was deleted on another device.')
      }

      const inFlight: InFlightChunkRecord = {
        ...encrypted,
        throughLocalSeq: 0,
        eventIds: [],
      }
      // Persist chunkSeq and the durable in-flight control chunk BEFORE sending.
      this.state = {
        ...this.state,
        chunkSeq: nextChunkSeq,
        inFlightChunk: inFlight,
      }
      await this.persist()
      if (epoch !== this.lifecycleEpoch) {
        throw new Error('Sync state changed; device was not removed')
      }

      try {
        await this.postInFlightChunk(inFlight, epoch)
      } catch {
        return failRemove()
      }
      if (this.state.deleted) {
        throw new Error('This synced mailbox was deleted on another device.')
      }
      if (epoch !== this.lifecycleEpoch) {
        throw new Error('Sync state changed; device was not removed')
      }

      // Release the removed peer's relay device slot so a replacement device can pair immediately.
      const released = await this.releaseDeviceSlotBounded(keys, targetDeviceId)
      if (epoch !== this.lifecycleEpoch) {
        throw new Error('Sync state changed; device was not removed')
      }
      if (!released) {
        this.emit(true)
        await this.resumeControlNetwork(epoch)
        throw new Error(
          'Removed device notice was sent, but freeing its relay slot failed. Retry removal once online.',
        )
      }

      // Only after the relay acknowledges `device_remove` mark the target left
      // locally and persist the updated device list.
      const existing = Object.hasOwn(this.state.devices, targetDeviceId)
        ? this.state.devices[targetDeviceId]
        : undefined
      const base: SyncDeviceRecord = existing ?? {
        deviceId: targetDeviceId,
        name: 'Paired device',
        platform: 'unknown',
        firstSeenAt: nowIso,
        lastActiveAt: nowIso,
        leftAt: null,
      }
      const nextDevices: Record<string, SyncDeviceRecord> = Object.create(null)
      Object.assign(nextDevices, this.state.devices)
      nextDevices[targetDeviceId] = {
        ...base,
        leftAt: existing?.leftAt ? maxTimestamp(existing.leftAt, nowIso) : nowIso,
        lastActiveAt: maxTimestamp(existing?.lastActiveAt ?? base.lastActiveAt, nowIso),
      }
      const boundedDevices = pruneDepartedDevices(nextDevices, deviceId)
      this.state = {
        ...this.state,
        devices: boundedDevices,
      }
      await this.persist()
      await this.refreshPendingCount(epoch).catch(() => undefined)
      if (epoch === this.lifecycleEpoch) {
        if (this.canRunNetwork() && this.online) {
          this.connectWebSocket(true)
        }
        this.emit(true)
      }
      return this.getStatus()
    })
  }

  private async deleteRelayMailbox(keys: DerivedSyncKeys): Promise<boolean> {
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    const abortTimer = controller
      ? this.setTimeoutFn(() => controller.abort(), OLD_MAILBOX_DELETE_TIMEOUT_MS)
      : null
    try {
      const response = await this.fetchFn(
        `${this.relayBaseUrl}/v1/mailboxes/${encodeURIComponent(keys.mailboxId)}`,
        {
          method: 'DELETE',
          headers: {
            Authorization: `Bearer ${keys.authToken}`,
          },
          ...(controller ? { signal: controller.signal } : {}),
        },
      )
      return response.ok || response.status === 404 || response.status === 410
    } catch {
      return false
    } finally {
      if (abortTimer !== null) this.clearTimeoutFn(abortTimer)
    }
  }

  private async postEncryptedChunkToMailbox(
    keys: DerivedSyncKeys,
    deviceId: string,
    chunkSeq: number,
    plaintext: Uint8Array,
    epoch: number,
  ): Promise<RelayPostResponse> {
    const encrypted = await encryptChunk({
      encKey: keys.encKey,
      mailboxId: keys.mailboxId,
      deviceId,
      chunkSeq,
      plaintext,
    })
    if (epoch !== this.lifecycleEpoch) {
      throw new Error('Sync state changed during key rotation')
    }
    const response = await this.fetchFn(
      `${this.relayBaseUrl}/v1/mailboxes/${encodeURIComponent(keys.mailboxId)}/chunks`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${keys.authToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          v: encrypted.v,
          deviceId: encrypted.deviceId,
          chunkSeq: encrypted.chunkSeq,
          iv: encrypted.iv,
          ciphertext: encrypted.ciphertext,
          codec: encrypted.codec,
        }),
      },
    )
    if (epoch !== this.lifecycleEpoch) {
      throw new Error('Sync state changed during key rotation')
    }
    if (response.status === 429) {
      const retryAfterSec = Number(response.headers.get('Retry-After') ?? '5')
      const err = new Error('Sync relay rate limit reached during key rotation.') as Error & {
        retryAfterMs?: number
      }
      err.retryAfterMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : 5_000
      throw err
    }
    if (response.status !== 200 && response.status !== 201) {
      throw new Error(`Sync key rotation upload failed with HTTP ${response.status}`)
    }
    return (await response.json()) as RelayPostResponse
  }

  async rotateKey(): Promise<SyncRotateKeyResult> {
    this.assertCanRotateKey()

    const result = await this.withExclusiveSync(async () => {
      this.assertCanRotateKey()
      if (!this.keys) {
        throw new Error('Sync is not paired on this device')
      }
      const oldKeys = this.keys
      const oldDeviceId = this.state.deviceId
      const oldDeviceName = this.state.deviceName
      const oldOwn = Object.hasOwn(this.state.devices, oldDeviceId)
        ? this.state.devices[oldDeviceId]
        : undefined
      const oldPlatform = oldOwn?.platform ?? defaultDeviceInfo().platform

      this.lifecycleEpoch += 1
      const epoch = this.lifecycleEpoch
      this.clearTimers()
      this.closeWebSocket()
      this.syncing = false
      this.offlineError = false
      this.reconnectAttempt = 0
      this.retryAttempt = 0

      const masterSecret = generateMasterSecret()
      const keys = await deriveSyncKeys(masterSecret)
      const deviceId = generateDeviceId()
      const recoveryPhrase = await encodeRecoveryPhrase(masterSecret)
      const masterSecretB64Url = toBase64Url(masterSecret)
      if (epoch !== this.lifecycleEpoch) {
        throw new Error('Sync state changed during key rotation')
      }

      const snapshotGeneration = this.engine.logGeneration
      const allEnvelopes = await this.engine.exportSyncEnvelopes(0)
      if (epoch !== this.lifecycleEpoch) {
        throw new Error('Sync state changed during key rotation')
      }
      const items = allEnvelopes.map((envelope, index) => ({ seq: index + 1, envelope }))
      const nowIso = new Date(this.now()).toISOString()

      let serverCursor = 0
      let lastChunkSeq = 0
      const uploadedIds: string[] = []
      try {
        const helloControl: SyncControlPayload = {
          kind: 'device_hello',
          v: 1,
          deviceId,
          name: sanitizeDeviceName(oldDeviceName) || defaultDeviceInfo().name,
          platform: oldPlatform,
          seenAt: nowIso,
        }
        lastChunkSeq += 1
        const helloBody = await this.postEncryptedChunkToMailbox(
          keys,
          deviceId,
          lastChunkSeq,
          textEncoder.encode(JSON.stringify(helloControl)),
          epoch,
        )
        const helloCursor = helloBody.duplicate
          ? (helloBody.latestCursor ?? helloBody.cursor)
          : helloBody.cursor
        if (typeof helloCursor === 'number' && Number.isSafeInteger(helloCursor) && helloCursor >= 0) {
          serverCursor = Math.max(serverCursor, helloCursor)
        } else {
          serverCursor = Math.max(serverCursor, lastChunkSeq)
        }

        for (const batch of chunkEnvelopes(items)) {
          if (epoch !== this.lifecycleEpoch) {
            throw new Error('Sync state changed during key rotation')
          }
          lastChunkSeq += 1
          const plaintext = textEncoder.encode(JSON.stringify(batch.map((item) => item.envelope)))
          const body = await this.postEncryptedChunkToMailbox(
            keys,
            deviceId,
            lastChunkSeq,
            plaintext,
            epoch,
          )
          const cursor = body.duplicate ? (body.latestCursor ?? body.cursor) : body.cursor
          if (typeof cursor === 'number' && Number.isSafeInteger(cursor) && cursor >= 0) {
            serverCursor = Math.max(serverCursor, cursor)
          } else {
            serverCursor = Math.max(serverCursor, lastChunkSeq)
          }
          for (const item of batch) uploadedIds.push(item.envelope.id)
        }
      } catch (error) {
        if (epoch === this.lifecycleEpoch) {
          this.emit(true)
          await this.resumeControlNetwork(epoch)
          throw new Error(`Could not rotate Sync Key: ${errorMessage(error)}`)
        }
        throw error instanceof Error ? error : new Error(String(error))
      }

      // New mailbox holds all local events + device_hello. Persist the new
      // state BEFORE mutating in-memory refs or deleting the old mailbox.
      const committedAt = new Date(this.now()).toISOString()
      const nextState: PersistedSyncState = {
        ...createDefaultSyncState(deviceId, {
          deviceName:
            sanitizeDeviceName(this.state.deviceName) || oldDeviceName || defaultDeviceInfo().name,
          platform: oldPlatform,
          now: committedAt,
        }),
        enabled: true,
        deleted: false,
        removedByPeer: false,
        masterSecret,
        mailboxId: keys.mailboxId,
        pendingHello: false,
        chunkSeq: lastChunkSeq,
        lastPushedSeq: items.length,
        pulledCursor: serverCursor,
        inFlightChunk: null,
        syncedEventIds: uploadedIds,
        watermark: {
          serverCursor,
          peers: { [deviceId]: lastChunkSeq },
        },
        pendingCount: 0,
        lastSyncedAt: committedAt,
        lastError: null,
      }
      try {
        await this.store.save(nextState)
      } catch (error) {
        if (epoch === this.lifecycleEpoch) {
          this.emit(true)
          await this.resumeControlNetwork(epoch)
          throw new Error(`Could not save rotated Sync Key state: ${errorMessage(error)}`)
        }
        throw error instanceof Error ? error : new Error(String(error))
      }
      if (epoch !== this.lifecycleEpoch) {
        throw new Error('Sync state changed during key rotation')
      }

      this.closeWebSocket()
      this.engine.setDeviceId(deviceId)
      this.keys = keys
      this.syncedIdSet.clear()
      for (const id of uploadedIds) this.syncedIdSet.add(id)
      this.lastLogGeneration = snapshotGeneration
      this.offlineError = false
      this.reconnectAttempt = 0
      this.retryAttempt = 0
      this.state = nextState
      if (epoch === this.lifecycleEpoch) {
        await this.refreshPendingCount(epoch)
      }
      if (epoch !== this.lifecycleEpoch) {
        throw new Error('Sync state changed during key rotation')
      }
      // refreshPendingCount() reads through collectPendingEnvelopes(), which
      // clears `lastLogGeneration`. Keep the pre-snapshot generation when the
      // log was replaced mid-upload so the next pushAll() does a full rescan.
      if (this.engine.logGeneration !== snapshotGeneration) {
        this.lastLogGeneration = snapshotGeneration
      }

      const oldMailboxDeleted = await this.deleteRelayMailbox(oldKeys)
      if (epoch === this.lifecycleEpoch) {
        if (this.canRunNetwork() && this.online) this.connectWebSocket(true)
        this.emit(true)
      }
      return {
        status: this.getStatus(),
        mailboxId: keys.mailboxId,
        recoveryPhrase,
        masterSecretB64Url,
        oldMailboxDeleted,
      }
    })

    if (result.status.pendingCount > 0 && this.canRunNetwork() && this.online) {
      await this.syncNow()
      return { ...result, status: this.getStatus() }
    }
    return result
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
      const epoch = this.lifecycleEpoch
      await this.activeSyncPromise
      if (epoch === this.lifecycleEpoch && this.resyncRequested && this.canRunNetwork()) {
        await this.runSyncCycle()
      }
      return this.getStatus()
    }
    this.connectWebSocket()
    await this.runSyncCycle()
    return this.getStatus()
  }

  private async runSyncCycle(): Promise<SyncCycleTotals> {
    if (this.activeSyncPromise) {
      this.resyncRequested = true
      const epoch = this.lifecycleEpoch
      const activeTotals = await this.activeSyncPromise
      if (epoch !== this.lifecycleEpoch) {
        return {
          merged: 0,
          skippedDuplicates: 0,
          rebuilt: false,
          readOnly: this.engine.readOnly,
        }
      }
      if (this.resyncRequested && this.canRunNetwork()) {
        return this.runSyncCycle()
      }
      return activeTotals
    }

    const epoch = this.lifecycleEpoch
    let totals: SyncCycleTotals = {
      merged: 0,
      skippedDuplicates: 0,
      rebuilt: false,
      readOnly: this.engine.readOnly,
    }

    const execute = async (): Promise<SyncCycleTotals> => {
      this.syncing = true
      this.offlineError = false
      this.emit()

      try {
        do {
          this.resyncRequested = false
          if (
            this.keys &&
            this.state.pendingHello &&
            this.state.lastPushedSeq === 0 &&
            this.state.chunkSeq === 0
          ) {
            await this.claimDeviceSlot(this.keys, this.state.deviceId, epoch)
            if (epoch !== this.lifecycleEpoch || !this.canRunNetwork()) break
          }
          const pulled = await this.pullAll(epoch)
          if (epoch !== this.lifecycleEpoch) return totals
          totals = {
            merged: totals.merged + pulled.merged,
            skippedDuplicates: totals.skippedDuplicates + pulled.skippedDuplicates,
            rebuilt: totals.rebuilt || pulled.rebuilt,
            readOnly: pulled.readOnly,
          }
          if (!this.canRunNetwork()) break
          await this.pushAll(epoch)
          if (epoch !== this.lifecycleEpoch || !this.canRunNetwork()) break
        } while (this.resyncRequested && this.canRunNetwork())

        if (epoch === this.lifecycleEpoch && this.canRunNetwork()) {
          this.retryAttempt = 0
          await this.refreshPendingCount(epoch)
          if (epoch !== this.lifecycleEpoch) return totals
          this.state = {
            ...this.state,
            lastSyncedAt: new Date(this.now()).toISOString(),
            lastError: null,
          }
          await this.persist()
        }
      } catch (error) {
        if (epoch !== this.lifecycleEpoch) return totals
        // Do not immediately re-enter runSyncCycle() after a failure; backoff owns retries.
        this.resyncRequested = false
        if (this.state.deleted || this.state.rollbackReasons.length > 0) {
          // Specific terminal/warning state already persisted.
        } else if (error instanceof DeviceLimitError) {
          this.lastDeviceLimitError = error
          this.offlineError = false
          // If this device never committed a chunk to this mailbox (e.g. paired offline
          // while the mailbox was already at the 3-device limit), unlink cleanly instead
          // of staying stranded in a half-paired error state.
          if (this.state.lastPushedSeq === 0 && this.state.chunkSeq <= 1) {
            await this.resetUnlinked()
            this.state = { ...this.state, lastError: error.message }
            await this.persist()
            this.emit(true)
          } else {
            this.state = { ...this.state, lastError: error.message }
            await this.refreshPendingCount(epoch)
            if (epoch !== this.lifecycleEpoch) return totals
            await this.persist()
          }
        } else if (isNetworkError(error) || !this.online) {
          this.offlineError = true
          this.state = { ...this.state, lastError: errorMessage(error) }
          await this.refreshPendingCount(epoch)
          if (epoch !== this.lifecycleEpoch) return totals
          await this.persist()
          this.scheduleRetry()
        } else {
          this.offlineError = false
          this.state = { ...this.state, lastError: errorMessage(error) }
          await this.refreshPendingCount(epoch)
          if (epoch !== this.lifecycleEpoch) return totals
          await this.persist()
          const retryAfterMs = (error as { retryAfterMs?: number }).retryAfterMs
          if (retryAfterMs !== undefined) {
            this.scheduleRetry(retryAfterMs)
          }
        }
      } finally {
        if (epoch === this.lifecycleEpoch) {
          this.syncing = false
          this.emit(true)
        }
      }
      return totals
    }

    const promise = execute()
    this.activeSyncPromise = promise
    try {
      return await promise
    } finally {
      if (this.activeSyncPromise === promise) {
        this.activeSyncPromise = null
      }
    }
  }

  private async claimDeviceSlot(
    keys: DerivedSyncKeys,
    deviceId: string,
    epoch: number,
  ): Promise<void> {
    const response = await this.fetchFn(
      `${this.relayBaseUrl}/v1/mailboxes/${encodeURIComponent(keys.mailboxId)}/devices/${encodeURIComponent(deviceId)}`,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${keys.authToken}`,
        },
      },
    )
    if (epoch !== this.lifecycleEpoch) return
    if (response.status === 410) {
      await this.markDeleted('Remote mailbox was deleted.')
      return
    }
    if (response.status === 409) {
      let conflictBody: { error?: unknown; maxDevices?: unknown } | null = null
      try {
        conflictBody = (await response.json()) as { error?: unknown; maxDevices?: unknown }
      } catch {
        conflictBody = null
      }
      if (conflictBody?.error === 'device_limit_reached') {
        const maxDevices =
          typeof conflictBody.maxDevices === 'number' && conflictBody.maxDevices > 0
            ? conflictBody.maxDevices
            : DEFAULT_MAX_MAILBOX_DEVICES
        throw new DeviceLimitError(maxDevices)
      }
    }
  }

  private async pullAll(epoch: number): Promise<SyncCycleTotals> {
    if (!this.keys) {
      return { merged: 0, skippedDuplicates: 0, rebuilt: false, readOnly: this.engine.readOnly }
    }
    let after = this.state.pulledCursor
    let hasMore = true
    let totalMerged = 0
    let totalSkipped = 0
    let anyRebuilt = false
    let nextWatermark = this.state.watermark
    const expectedPeerSeq: Record<string, number> = Object.create(null)
    for (const [id, seq] of Object.entries(this.state.watermark.peers)) {
      if (isSafeDeviceId(id)) expectedPeerSeq[id] = seq
    }
    let highestPulled = after

    while (hasMore && epoch === this.lifecycleEpoch && this.canRunNetwork()) {
      const url = `${this.relayBaseUrl}/v1/mailboxes/${encodeURIComponent(this.keys.mailboxId)}/chunks?after=${after}&limit=${DEFAULT_PULL_LIMIT}`
      const response = await this.fetchFn(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.keys.authToken}`,
        },
      })
      if (epoch !== this.lifecycleEpoch) {
        return {
          merged: totalMerged,
          skippedDuplicates: totalSkipped,
          rebuilt: anyRebuilt,
          readOnly: this.engine.readOnly,
        }
      }

      if (response.status === 410) {
        await this.markDeleted('Remote mailbox was deleted.')
        return {
          merged: totalMerged,
          skippedDuplicates: totalSkipped,
          rebuilt: anyRebuilt,
          readOnly: this.engine.readOnly,
        }
      }
      if (!response.ok) {
        throw new Error(`Sync pull failed with HTTP ${response.status}`)
      }

      const body = (await response.json()) as RelayGetResponse
      if (epoch !== this.lifecycleEpoch) {
        return {
          merged: totalMerged,
          skippedDuplicates: totalSkipped,
          rebuilt: anyRebuilt,
          readOnly: this.engine.readOnly,
        }
      }
      if (body.deleted) {
        await this.markDeleted('Remote mailbox was deleted.')
        return {
          merged: totalMerged,
          skippedDuplicates: totalSkipped,
          rebuilt: anyRebuilt,
          readOnly: this.engine.readOnly,
        }
      }

      // 1. Check total server cursor regression against the highest cursor ever seen.
      const cursorCheck = checkRollback(nextWatermark, { serverCursor: body.cursor })
      if (!cursorCheck.ok) {
        await this.enterRollbackWarning(cursorCheck.reasons)
        return {
          merged: totalMerged,
          skippedDuplicates: totalSkipped,
          rebuilt: anyRebuilt,
          readOnly: this.engine.readOnly,
        }
      }

      // 2. Check per-peer chunkSeq regression across chunks and pages monotonically.
      const pageMaxPeers: Record<string, number> = Object.create(null)
      const regressionReasons: SyncRollbackReason[] = []
      const baseServerCursor = this.state.watermark.serverCursor
      for (const chunk of body.chunks) {
        if (!isSafeDeviceId(chunk.deviceId)) {
          console.warn('[sync] ignored chunk with unsafe reserved deviceId')
          continue
        }
        const prevPeerSeq = Object.hasOwn(expectedPeerSeq, chunk.deviceId)
          ? expectedPeerSeq[chunk.deviceId]
          : undefined
        const isOwnSeenChunk =
          chunk.deviceId === this.state.deviceId && chunk.cursor <= baseServerCursor
        if (
          !isOwnSeenChunk &&
          chunk.cursor > baseServerCursor &&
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
        if (prevPeerSeq === undefined || chunk.chunkSeq > prevPeerSeq) {
          expectedPeerSeq[chunk.deviceId] = chunk.chunkSeq
        }
        const currentMax = Object.hasOwn(pageMaxPeers, chunk.deviceId)
          ? (pageMaxPeers[chunk.deviceId] ?? 0)
          : 0
        if (chunk.chunkSeq > currentMax) {
          pageMaxPeers[chunk.deviceId] = chunk.chunkSeq
        }
      }
      if (regressionReasons.length > 0) {
        await this.enterRollbackWarning(regressionReasons)
        return {
          merged: totalMerged,
          skippedDuplicates: totalSkipped,
          rebuilt: anyRebuilt,
          readOnly: this.engine.readOnly,
        }
      }

      // 3. Decrypt all chunks in this page.
      const pageEnvelopes: SyncEnvelope[] = []
      let workingDevices = this.state.devices
      const touchedPeerIds = new Set<string>()
      let selfRemoved = false
      const nowMs = this.now()
      const observedAt = new Date(nowMs).toISOString()
      for (const chunk of body.chunks) {
        if (!isSafeDeviceId(chunk.deviceId)) {
          continue
        }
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
        if (epoch !== this.lifecycleEpoch) {
          return {
            merged: totalMerged,
            skippedDuplicates: totalSkipped,
            rebuilt: anyRebuilt,
            readOnly: this.engine.readOnly,
          }
        }
        const decoded = decodeUtf8Strict(plaintextBytes)
        const parsed = JSON.parse(decoded) as unknown
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            pageEnvelopes.push(item as SyncEnvelope)
          }
          if (chunk.deviceId !== this.state.deviceId) {
            workingDevices = touchPeerOnEventChunk(workingDevices, chunk.deviceId, observedAt)
            touchedPeerIds.add(chunk.deviceId)
          }
        } else if (isRecord(parsed) && typeof parsed.kind === 'string') {
          if (
            parsed.kind === 'device_hello' ||
            parsed.kind === 'device_left' ||
            parsed.kind === 'device_remove'
          ) {
            const control = parseControlPayload(parsed, chunk.deviceId)
            if (control) {
              if (
                control.kind === 'device_remove' &&
                control.targetDeviceId === this.state.deviceId
              ) {
                selfRemoved = true
              } else {
                const previous = workingDevices
                workingDevices = applyControlToDevices(workingDevices, control, nowMs)
                if (workingDevices !== previous) {
                  const changedId =
                    control.kind === 'device_remove'
                      ? control.targetDeviceId
                      : control.deviceId
                  if (changedId !== this.state.deviceId) {
                    touchedPeerIds.add(changedId)
                  }
                }
              }
            } else {
              console.warn('[sync] ignored invalid or spoofed device presence control chunk')
            }
          } else {
            console.warn(`[sync] ignored unknown future control kind ${JSON.stringify(parsed.kind)}`)
          }
        } else {
          throw new Error(
            'Decrypted sync chunk payload is neither an event array nor a control object',
          )
        }
      }

      // 4. Commit this page locally BEFORE advancing watermark or pulledCursor.
      if (pageEnvelopes.length > 0) {
        this.applyingRemote = true
        let mergeResult
        try {
          mergeResult = await this.engine.mergeEvents(pageEnvelopes)
        } finally {
          this.applyingRemote = false
        }
        if (epoch !== this.lifecycleEpoch) {
          return {
            merged: totalMerged,
            skippedDuplicates: totalSkipped,
            rebuilt: anyRebuilt,
            readOnly: this.engine.readOnly,
          }
        }
        totalMerged += mergeResult.merged
        totalSkipped += mergeResult.skippedDuplicates
        anyRebuilt = anyRebuilt || mergeResult.rebuilt
        if (mergeResult.readOnly) {
          return {
            merged: totalMerged,
            skippedDuplicates: totalSkipped,
            rebuilt: anyRebuilt,
            readOnly: true,
          }
        }
        for (const envelope of pageEnvelopes) {
          this.syncedIdSet.add(envelope.id)
        }
      }

      // 5. Advance page cursor and watermark monotonically only after commit succeeded.
      nextWatermark = advanceWatermark(nextWatermark, {
        serverCursor: body.cursor,
        peers: pageMaxPeers,
      })
      const pageEnd =
        body.chunks.length > 0
          ? Math.max(body.nextCursor, body.chunks[body.chunks.length - 1]!.cursor)
          : body.nextCursor
      highestPulled = Math.max(highestPulled, body.hasMore ? pageEnd : Math.max(pageEnd, body.cursor))
      after = pageEnd
      hasMore = body.hasMore && body.chunks.length > 0

      if (epoch !== this.lifecycleEpoch) {
        return {
          merged: totalMerged,
          skippedDuplicates: totalSkipped,
          rebuilt: anyRebuilt,
          readOnly: this.engine.readOnly,
        }
      }
      const mergedDevices: Record<string, SyncDeviceRecord> = Object.create(null)
      Object.assign(mergedDevices, this.state.devices)
      for (const peerId of touchedPeerIds) {
        if (peerId === this.state.deviceId || !isSafeDeviceId(peerId)) continue
        const updated = Object.hasOwn(workingDevices, peerId) ? workingDevices[peerId] : undefined
        if (updated) mergedDevices[peerId] = updated
      }
      const currentOwn = Object.hasOwn(this.state.devices, this.state.deviceId)
        ? this.state.devices[this.state.deviceId]
        : undefined
      const fallbackOwn = Object.hasOwn(workingDevices, this.state.deviceId)
        ? workingDevices[this.state.deviceId]
        : undefined
      mergedDevices[this.state.deviceId] = {
        deviceId: this.state.deviceId,
        name: this.state.deviceName,
        platform:
          currentOwn?.platform ?? fallbackOwn?.platform ?? defaultDeviceInfo().platform,
        firstSeenAt: currentOwn?.firstSeenAt ?? fallbackOwn?.firstSeenAt ?? observedAt,
        lastActiveAt: currentOwn?.lastActiveAt ?? fallbackOwn?.lastActiveAt ?? observedAt,
        leftAt: null,
        ...(currentOwn?.hasEvents !== undefined
          ? { hasEvents: currentOwn.hasEvents }
          : fallbackOwn?.hasEvents !== undefined
            ? { hasEvents: fallbackOwn.hasEvents }
            : {}),
      }
      const boundedDevices = pruneDepartedDevices(mergedDevices, this.state.deviceId)
      this.state = {
        ...this.state,
        watermark: nextWatermark,
        pulledCursor: highestPulled,
        devices: boundedDevices,
      }
      await this.persist()
      if (selfRemoved) {
        const ownKeys = this.keys
        const ownId = this.state.deviceId
        if (ownKeys && this.online) {
          await this.releaseDeviceSlotBounded(ownKeys, ownId)
        }
        await this.resetUnlinked({ removedByPeer: true })
        return {
          merged: totalMerged,
          skippedDuplicates: totalSkipped,
          rebuilt: anyRebuilt,
          readOnly: this.engine.readOnly,
        }
      }
    }

    return {
      merged: totalMerged,
      skippedDuplicates: totalSkipped,
      rebuilt: anyRebuilt,
      readOnly: this.engine.readOnly,
    }
  }

  private async postInFlightChunk(chunk: InFlightChunkRecord, epoch: number): Promise<void> {
    if (!this.keys || epoch !== this.lifecycleEpoch) return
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
    if (epoch !== this.lifecycleEpoch) return

    if (response.status === 410) {
      await this.markDeleted('Remote mailbox was deleted.')
      return
    }
    if (response.status === 409) {
      let conflictBody: { error?: unknown; maxDevices?: unknown } | null = null
      try {
        conflictBody = (await response.json()) as { error?: unknown; maxDevices?: unknown }
      } catch {
        conflictBody = null
      }
      if (conflictBody?.error === 'device_limit_reached') {
        const maxDevices =
          typeof conflictBody.maxDevices === 'number' && conflictBody.maxDevices > 0
            ? conflictBody.maxDevices
            : DEFAULT_MAX_MAILBOX_DEVICES
        this.state = {
          ...this.state,
          inFlightChunk: null,
        }
        await this.persist()
        throw new DeviceLimitError(maxDevices)
      }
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
    if (epoch !== this.lifecycleEpoch) return

    const observedServerCursor = body.duplicate ? body.latestCursor : body.cursor
    if (observedServerCursor !== undefined) {
      const check = checkRollback(this.state.watermark, { serverCursor: observedServerCursor })
      if (!check.ok) {
        await this.enterRollbackWarning(check.reasons)
        return
      }
    }

    for (const id of chunk.eventIds) {
      this.syncedIdSet.add(id)
    }

    const prevPulled = this.state.pulledCursor
    const nextWatermark = advanceWatermark(this.state.watermark, {
      serverCursor: observedServerCursor ?? this.state.watermark.serverCursor,
      peers: { [chunk.deviceId]: chunk.chunkSeq },
    })
    // Fast-forward pulledCursor only on a fresh commit where no other device slipped in between.
    const nextPulledCursor =
      !body.duplicate && body.cursor === prevPulled + 1 ? body.cursor : prevPulled

    this.state = {
      ...this.state,
      lastPushedSeq: Math.max(this.state.lastPushedSeq, chunk.throughLocalSeq),
      watermark: nextWatermark,
      pulledCursor: nextPulledCursor,
      inFlightChunk: null,
    }
    await this.persist()
  }

  private async pushHelloChunk(epoch: number): Promise<void> {
    if (!this.keys || epoch !== this.lifecycleEpoch) return
    const nextChunkSeq = this.state.chunkSeq + 1
    const control: SyncControlPayload = {
      kind: 'device_hello',
      v: 1,
      deviceId: this.state.deviceId,
      name: this.state.deviceName,
      platform: this.state.devices[this.state.deviceId]?.platform ?? defaultDeviceInfo().platform,
      seenAt: new Date(this.now()).toISOString(),
    }
    const plaintext = textEncoder.encode(JSON.stringify(control))
    const encrypted = await encryptChunk({
      encKey: this.keys.encKey,
      mailboxId: this.keys.mailboxId,
      deviceId: this.state.deviceId,
      chunkSeq: nextChunkSeq,
      plaintext,
    })
    if (epoch !== this.lifecycleEpoch) return

    const inFlight: InFlightChunkRecord = {
      ...encrypted,
      throughLocalSeq: 0,
      eventIds: [],
    }
    const currentPlatform =
      this.state.devices[this.state.deviceId]?.platform ?? defaultDeviceInfo().platform
    const stillPending =
      this.state.deviceName !== control.name ||
      this.state.deviceId !== control.deviceId ||
      currentPlatform !== control.platform
    // Persist BEFORE sending so retries after crash/offline resend identical ciphertext & IV.
    this.state = {
      ...this.state,
      chunkSeq: nextChunkSeq,
      pendingHello: stillPending,
      inFlightChunk: inFlight,
    }
    await this.persist()
    if (epoch !== this.lifecycleEpoch) return

    await this.postInFlightChunk(inFlight, epoch)
  }

  private async pushAll(epoch: number): Promise<void> {
    if (!this.keys || epoch !== this.lifecycleEpoch) return

    // Always retry any durable in-flight chunk first with identical bytes/IV.
    if (this.state.inFlightChunk !== null) {
      await this.postInFlightChunk(this.state.inFlightChunk, epoch)
      if (epoch !== this.lifecycleEpoch || !this.canRunNetwork()) return
    }

    if (this.state.pendingHello && this.state.masterSecret !== null) {
      await this.pushHelloChunk(epoch)
      if (epoch !== this.lifecycleEpoch || !this.canRunNetwork()) return
    }

    const { pending, observedSeq } = await this.collectPendingEnvelopes()
    if (epoch !== this.lifecycleEpoch) return
    if (pending.length === 0) {
      this.state = {
        ...this.state,
        lastPushedSeq: Math.max(this.state.lastPushedSeq, observedSeq),
        pendingCount: this.state.inFlightChunk?.eventIds.length ?? 0,
      }
      await this.persist()
      return
    }

    const batches = chunkEnvelopes(pending)
    for (const batch of batches) {
      if (epoch !== this.lifecycleEpoch || !this.canRunNetwork()) return
      const nextChunkSeq = this.state.chunkSeq + 1
      const plaintext = textEncoder.encode(JSON.stringify(batch.map((item) => item.envelope)))
      const encrypted = await encryptChunk({
        encKey: this.keys.encKey,
        mailboxId: this.keys.mailboxId,
        deviceId: this.state.deviceId,
        chunkSeq: nextChunkSeq,
        plaintext,
      })
      if (epoch !== this.lifecycleEpoch) return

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
      if (epoch !== this.lifecycleEpoch) return

      await this.postInFlightChunk(inFlight, epoch)
      if (epoch !== this.lifecycleEpoch || !this.canRunNetwork()) return
    }

    // Do NOT jump lastPushedSeq to this.engine.lastSeq: writes committed while
    // network I/O was in flight must remain visible to the next push cycle.
    await this.refreshPendingCount(epoch)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.lifecycleEpoch += 1
    this.syncing = false
    this.activeSyncPromise = null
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
