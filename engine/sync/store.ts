import type {
  SyncDevicePlatform,
  SyncDeviceRecord,
  SyncRollbackReason,
} from '../../core/sync-types'
import {
  MIN_DEVICE_ID_LENGTH,
  defaultDeviceInfo,
  isSafeDeviceId,
  parseBoundedTimestamp,
  parseDevicePlatform,
  pruneDepartedDevices,
  sanitizeDeviceName,
} from './device-info'
import { requested, runTransaction } from '../idb-transaction'

/**
 * Durable device-local sync state storage.
 *
 * Lives in a dedicated IndexedDB database (`ppd-sync`, v1, store `state`) so:
 * - It never enters `ppd` (`events`, `checkpoints`), `events.jsonl`, or `.zip` archives.
 * - It never collides with `ppd-meta` v1 (`src/storage/folder.ts`).
 * - Importing this tiny file inside `engine/worker.ts` pulls in zero crypto,
 *   compression, BIP-39, HTTP, or WebSocket code when Sync is off.
 */

export const SYNC_DB_NAME = 'ppd-sync'
export const SYNC_DB_VERSION = 1
export const SYNC_STATE_STORE = 'state'
const STATE_KEY = 'config'

export interface SyncWatermarkState {
  readonly serverCursor: number
  readonly peers: Readonly<Record<string, number>>
}

export interface InFlightChunkRecord {
  readonly v: 1
  readonly deviceId: string
  readonly chunkSeq: number
  readonly iv: string
  readonly ciphertext: string
  readonly codec: 'deflate-raw'
  /** Highest local journal seq included in this chunk at creation time. */
  readonly throughLocalSeq: number
  /** Event UUIDs carried inside this chunk. */
  readonly eventIds: readonly string[]
}

export interface PersistedSyncState {
  readonly version: 1
  readonly enabled: boolean
  readonly deleted: boolean
  /** True after a paired peer removes this device via `device_remove`. */
  readonly removedByPeer: boolean
  /** 32-byte CSPRNG Sync Key. Never written to events.jsonl or .zip backups. */
  readonly masterSecret: Uint8Array | null
  /** Derived opaque mailbox identifier cached for offline status display. */
  readonly mailboxId: string | null
  /** Stable per-pairing 128-bit hex device ID (regenerated on re-pair / wipe). */
  readonly deviceId: string
  /** Friendly local device label shown to paired peers. */
  readonly deviceName: string
  /** Durable flag asking the next push cycle to announce `device_hello`. */
  readonly pendingHello: boolean
  /** Known paired devices (including this device) keyed by deviceId. */
  readonly devices: Readonly<Record<string, SyncDeviceRecord>>
  /** Highest local journal seq known to be synced or scanned. */
  readonly lastPushedSeq: number
  /** Last assigned outbound chunk sequence number for this deviceId. */
  readonly chunkSeq: number
  /** Monotonic high-water mark observed from the relay (for rollback detection). */
  readonly watermark: SyncWatermarkState
  /** Highest server cursor completely pulled and merged locally (for `?after=`). */
  readonly pulledCursor: number
  /** Persisted outbound chunk awaiting 200/201 acknowledgment for idempotent retry. */
  readonly inFlightChunk: InFlightChunkRecord | null
  /** Event UUIDs already acknowledged on or pulled from the relay. */
  readonly syncedEventIds: readonly string[]
  /** Cached count of local events pending upload. */
  readonly pendingCount: number
  /** ISO-8601 UTC timestamp of the last successful sync cycle. */
  readonly lastSyncedAt: string | null
  /** Last human-readable error message, if any. */
  readonly lastError: string | null
  /** Rollback or truncation diagnostics, if detected. */
  readonly rollbackReasons: readonly SyncRollbackReason[]
}

export interface SyncStore {
  load(): Promise<PersistedSyncState | null>
  save(state: PersistedSyncState): Promise<void>
  clear(): Promise<void>
  close(): void
}

/** Generate a fresh 128-bit hex device ID without importing `engine/sync/crypto.ts`. */
export function newLocalDeviceId(): string {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  let out = ''
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0')
  }
  return out
}

export interface CreateSyncStateOptions {
  readonly deviceName?: string
  readonly platform?: SyncDevicePlatform
  readonly now?: string
}

export function createDefaultSyncState(
  deviceId: string = newLocalDeviceId(),
  options: CreateSyncStateOptions = {},
): PersistedSyncState {
  const info = defaultDeviceInfo()
  const deviceName = sanitizeDeviceName(options.deviceName ?? '') || info.name
  const platform = options.platform ?? info.platform
  const nowIso = options.now ?? new Date().toISOString()
  return {
    version: 1,
    enabled: false,
    deleted: false,
    removedByPeer: false,
    masterSecret: null,
    mailboxId: null,
    deviceId,
    deviceName,
    pendingHello: false,
    devices: {
      [deviceId]: {
        deviceId,
        name: deviceName,
        platform,
        firstSeenAt: nowIso,
        lastActiveAt: nowIso,
        leftAt: null,
      },
    },
    lastPushedSeq: 0,
    chunkSeq: 0,
    watermark: { serverCursor: 0, peers: {} },
    pulledCursor: 0,
    inFlightChunk: null,
    syncedEventIds: [],
    pendingCount: 0,
    lastSyncedAt: null,
    lastError: null,
    rollbackReasons: [],
  }
}

function cloneDevices(
  devices: Readonly<Record<string, SyncDeviceRecord>>,
): Record<string, SyncDeviceRecord> {
  const out: Record<string, SyncDeviceRecord> = Object.create(null)
  for (const [id, record] of Object.entries(devices)) {
    if (!isSafeDeviceId(id)) continue
    out[id] = { ...record }
  }
  return out
}

function cloneState(state: PersistedSyncState): PersistedSyncState {
  const peers: Record<string, number> = Object.create(null)
  for (const [id, seq] of Object.entries(state.watermark.peers)) {
    if (isSafeDeviceId(id)) peers[id] = seq
  }
  return {
    ...state,
    masterSecret: state.masterSecret ? new Uint8Array(state.masterSecret) : null,
    devices: cloneDevices(state.devices),
    watermark: {
      serverCursor: state.watermark.serverCursor,
      peers,
    },
    inFlightChunk: state.inFlightChunk
      ? {
          ...state.inFlightChunk,
          eventIds: [...state.inFlightChunk.eventIds],
        }
      : null,
    syncedEventIds: [...state.syncedEventIds],
    rollbackReasons: state.rollbackReasons.map((reason) => ({ ...reason })),
  }
}

export function normalizePersistedSyncState(raw: unknown): PersistedSyncState | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const deviceId =
    typeof record.deviceId === 'string' && isSafeDeviceId(record.deviceId.trim())
      ? record.deviceId.trim()
      : newLocalDeviceId()

  let masterSecret: Uint8Array | null = null
  if (record.masterSecret instanceof Uint8Array && record.masterSecret.byteLength === 32) {
    masterSecret = new Uint8Array(record.masterSecret)
  } else if (record.masterSecret instanceof ArrayBuffer && record.masterSecret.byteLength === 32) {
    masterSecret = new Uint8Array(record.masterSecret.slice(0))
  }

  const rawWatermark =
    typeof record.watermark === 'object' && record.watermark !== null && !Array.isArray(record.watermark)
      ? (record.watermark as Record<string, unknown>)
      : null
  const serverCursor =
    rawWatermark && typeof rawWatermark.serverCursor === 'number' && Number.isSafeInteger(rawWatermark.serverCursor) && rawWatermark.serverCursor >= 0
      ? rawWatermark.serverCursor
      : 0
  const peers: Record<string, number> = Object.create(null)
  if (rawWatermark && typeof rawWatermark.peers === 'object' && rawWatermark.peers !== null && !Array.isArray(rawWatermark.peers)) {
    for (const [peerId, seq] of Object.entries(rawWatermark.peers as Record<string, unknown>)) {
      if (!isSafeDeviceId(peerId)) continue
      if (typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0) {
        peers[peerId] = seq
      }
    }
  }

  let inFlightChunk: InFlightChunkRecord | null = null
  if (typeof record.inFlightChunk === 'object' && record.inFlightChunk !== null && !Array.isArray(record.inFlightChunk)) {
    const c = record.inFlightChunk as Record<string, unknown>
    if (
      c.v === 1 &&
      c.codec === 'deflate-raw' &&
      typeof c.deviceId === 'string' &&
      typeof c.chunkSeq === 'number' &&
      Number.isSafeInteger(c.chunkSeq) &&
      c.chunkSeq >= 1 &&
      typeof c.iv === 'string' &&
      typeof c.ciphertext === 'string' &&
      typeof c.throughLocalSeq === 'number' &&
      Number.isSafeInteger(c.throughLocalSeq) &&
      c.throughLocalSeq >= 0 &&
      Array.isArray(c.eventIds)
    ) {
      inFlightChunk = {
        v: 1,
        codec: 'deflate-raw',
        deviceId: c.deviceId,
        chunkSeq: c.chunkSeq,
        iv: c.iv,
        ciphertext: c.ciphertext,
        throughLocalSeq: c.throughLocalSeq,
        eventIds: c.eventIds.filter((id): id is string => typeof id === 'string'),
      }
    }
  }

  const syncedEventIds = Array.isArray(record.syncedEventIds)
    ? record.syncedEventIds.filter((id): id is string => typeof id === 'string')
    : []

  const rollbackReasons: SyncRollbackReason[] = []
  if (Array.isArray(record.rollbackReasons)) {
    for (const item of record.rollbackReasons) {
      if (typeof item !== 'object' || item === null) continue
      const r = item as Record<string, unknown>
      if (
        r.kind === 'cursor_regression' &&
        typeof r.expected === 'number' &&
        typeof r.observed === 'number'
      ) {
        rollbackReasons.push({
          kind: 'cursor_regression',
          expected: r.expected,
          observed: r.observed,
        })
      } else if (
        r.kind === 'peer_seq_regression' &&
        typeof r.deviceId === 'string' &&
        typeof r.expected === 'number' &&
        typeof r.observed === 'number'
      ) {
        rollbackReasons.push({
          kind: 'peer_seq_regression',
          deviceId: r.deviceId,
          expected: r.expected,
          observed: r.observed,
        })
      }
    }
  }

  const lastSyncedAt =
    typeof record.lastSyncedAt === 'string' && record.lastSyncedAt.length > 0
      ? record.lastSyncedAt
      : null
  const info = defaultDeviceInfo()
  const baseTime = parseBoundedTimestamp(record.lastSyncedAt) ?? new Date().toISOString()

  const devices: Record<string, SyncDeviceRecord> = Object.create(null)
  if (typeof record.devices === 'object' && record.devices !== null && !Array.isArray(record.devices)) {
    for (const [key, value] of Object.entries(record.devices as Record<string, unknown>)) {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
      const d = value as Record<string, unknown>
      const explicitId = typeof d.deviceId === 'string' ? d.deviceId.trim() : ''
      const fallbackId = key.trim()
      const id = explicitId.length >= MIN_DEVICE_ID_LENGTH ? explicitId : fallbackId
      if (!isSafeDeviceId(id)) continue
      const name = sanitizeDeviceName(typeof d.name === 'string' ? d.name : '')
      const firstSeenAt = parseBoundedTimestamp(d.firstSeenAt) ?? baseTime
      const lastActiveAt = parseBoundedTimestamp(d.lastActiveAt) ?? firstSeenAt
      const leftAt =
        d.leftAt === null || d.leftAt === undefined
          ? null
          : (parseBoundedTimestamp(d.leftAt) ?? baseTime)
      devices[id] = {
        deviceId: id,
        name: name || 'Paired device',
        platform: parseDevicePlatform(d.platform) ?? 'unknown',
        firstSeenAt,
        lastActiveAt,
        leftAt,
        ...(typeof d.hasEvents === 'boolean' ? { hasEvents: d.hasEvents } : {}),
      }
    }
  }

  const existingOwn = Object.hasOwn(devices, deviceId) ? devices[deviceId] : undefined
  const rawDeviceName = typeof record.deviceName === 'string' ? sanitizeDeviceName(record.deviceName) : ''
  const deviceName = rawDeviceName || existingOwn?.name || info.name
  devices[deviceId] = {
    deviceId,
    name: deviceName,
    platform: existingOwn?.platform ?? info.platform,
    firstSeenAt: existingOwn?.firstSeenAt ?? baseTime,
    lastActiveAt: existingOwn?.lastActiveAt ?? baseTime,
    leftAt: null,
    ...(existingOwn?.hasEvents !== undefined ? { hasEvents: existingOwn.hasEvents } : {}),
  }

  for (const peerId of Object.keys(peers)) {
    if (peerId === deviceId || Object.hasOwn(devices, peerId)) continue
    devices[peerId] = {
      deviceId: peerId,
      name: 'Paired device',
      platform: 'unknown',
      firstSeenAt: baseTime,
      lastActiveAt: baseTime,
      leftAt: null,
      hasEvents: true,
    }
  }

  const prunedDevices = pruneDepartedDevices(devices, deviceId)

  return {
    version: 1,
    enabled: record.enabled === true && masterSecret !== null,
    deleted: record.deleted === true,
    removedByPeer: record.removedByPeer === true,
    masterSecret,
    mailboxId: typeof record.mailboxId === 'string' && record.mailboxId.length > 0 ? record.mailboxId : null,
    deviceId,
    deviceName,
    pendingHello: record.pendingHello === true,
    devices: prunedDevices,
    lastPushedSeq:
      typeof record.lastPushedSeq === 'number' && Number.isSafeInteger(record.lastPushedSeq) && record.lastPushedSeq >= 0
        ? record.lastPushedSeq
        : 0,
    chunkSeq:
      typeof record.chunkSeq === 'number' && Number.isSafeInteger(record.chunkSeq) && record.chunkSeq >= 0
        ? record.chunkSeq
        : 0,
    watermark: { serverCursor, peers },
    pulledCursor:
      typeof record.pulledCursor === 'number' && Number.isSafeInteger(record.pulledCursor) && record.pulledCursor >= 0
        ? record.pulledCursor
        : serverCursor,
    inFlightChunk,
    syncedEventIds,
    pendingCount:
      typeof record.pendingCount === 'number' && Number.isSafeInteger(record.pendingCount) && record.pendingCount >= 0
        ? record.pendingCount
        : 0,
    lastSyncedAt,
    lastError: typeof record.lastError === 'string' ? record.lastError : null,
    rollbackReasons,
  }
}

export interface SyncDeviceStatusFields {
  readonly deviceName: string | null
  readonly devices: readonly SyncDeviceRecord[]
  readonly peerCount: number
}

/**
 * Derive the public device list and peer count from persisted sync state.
 * The current device always sorts first; active (non-left) peers follow by
 * `lastActiveAt` descending. A paired device always counts as at least one.
 */
export function deviceStatusFromPersisted(persisted: PersistedSyncState): SyncDeviceStatusFields {
  const paired = persisted.masterSecret !== null
  const ownStored = persisted.devices[persisted.deviceId]
  const visibleDeviceName = persisted.deviceName || ownStored?.name || null
  if (!paired) return { deviceName: visibleDeviceName, devices: [], peerCount: 0 }
  const base = persisted.lastSyncedAt ?? ''
  const own: SyncDeviceRecord = {
    deviceId: persisted.deviceId,
    name: persisted.deviceName || ownStored?.name || 'Browser',
    platform: ownStored?.platform ?? 'unknown',
    firstSeenAt: ownStored?.firstSeenAt ?? base,
    lastActiveAt: ownStored?.lastActiveAt ?? base,
    leftAt: null,
    ...(ownStored?.hasEvents !== undefined ? { hasEvents: ownStored.hasEvents } : {}),
    isCurrent: true,
  }
  const peers: SyncDeviceRecord[] = []
  for (const record of Object.values(persisted.devices)) {
    if (!record || typeof record !== 'object') continue
    if (record.deviceId === persisted.deviceId) continue
    if (record.leftAt !== null) continue
    peers.push({ ...record, isCurrent: false })
  }
  peers.sort((a, b) => {
    if (a.lastActiveAt !== b.lastActiveAt) return b.lastActiveAt.localeCompare(a.lastActiveAt)
    return a.deviceId.localeCompare(b.deviceId)
  })
  const devices = [own, ...peers]
  return {
    deviceName: persisted.deviceName || own.name,
    devices,
    peerCount: devices.length,
  }
}

export class IdbSyncStore implements SyncStore {
  private constructor(private readonly db: IDBDatabase) {}

  static open(
    factory: IDBFactory | undefined = globalThis.indexedDB,
    name: string = SYNC_DB_NAME,
  ): Promise<IdbSyncStore> {
    return new Promise((resolve, reject) => {
      if (!factory) {
        reject(new Error('IndexedDB is not available in this context'))
        return
      }
      const request = factory.open(name, SYNC_DB_VERSION)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(SYNC_STATE_STORE)) {
          db.createObjectStore(SYNC_STATE_STORE)
        }
      }
      request.onsuccess = () => resolve(new IdbSyncStore(request.result))
      request.onerror = () => reject(request.error ?? new Error('could not open sync IndexedDB'))
      request.onblocked = () => reject(new Error('sync IndexedDB upgrade is blocked by another tab'))
    })
  }

  async load(): Promise<PersistedSyncState | null> {
    const transaction = this.db.transaction([SYNC_STATE_STORE], 'readonly')
    const raw = await runTransaction(transaction, async () =>
      requested(transaction.objectStore(SYNC_STATE_STORE).get(STATE_KEY)),
    )
    return normalizePersistedSyncState(raw)
  }

  async save(state: PersistedSyncState): Promise<void> {
    const copy = cloneState(state)
    const transaction = this.db.transaction([SYNC_STATE_STORE], 'readwrite', {
      durability: 'strict',
    })
    await runTransaction(transaction, async () => {
      transaction.objectStore(SYNC_STATE_STORE).put(copy, STATE_KEY)
    })
  }

  async clear(): Promise<void> {
    const transaction = this.db.transaction([SYNC_STATE_STORE], 'readwrite', {
      durability: 'strict',
    })
    await runTransaction(transaction, async () => {
      transaction.objectStore(SYNC_STATE_STORE).delete(STATE_KEY)
    })
  }

  close(): void {
    this.db.close()
  }
}

/** Open the dedicated `ppd-sync` IndexedDB store. Rejects if IndexedDB is refused. */
export function openSyncStore(
  factory: IDBFactory | undefined = globalThis.indexedDB,
  name: string = SYNC_DB_NAME,
): Promise<IdbSyncStore> {
  return IdbSyncStore.open(factory, name)
}

/** In-memory SyncStore for tests and degraded environments without IndexedDB. */
export class MemorySyncStore implements SyncStore {
  private value: PersistedSyncState | null

  constructor(initial: PersistedSyncState | null = null) {
    const normalized = initial ? normalizePersistedSyncState(initial) : null
    this.value = normalized ? cloneState(normalized) : null
  }

  async load(): Promise<PersistedSyncState | null> {
    return this.value ? cloneState(this.value) : null
  }

  async save(state: PersistedSyncState): Promise<void> {
    this.value = cloneState(state)
  }

  async clear(): Promise<void> {
    this.value = null
  }

  close(): void {
    // Nothing to close.
  }
}
