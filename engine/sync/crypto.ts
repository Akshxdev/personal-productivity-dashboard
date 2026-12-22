import { BIP39_ENGLISH } from './bip39-english'
import { isSafeDeviceId, isSafeMapKey } from './device-info'

/**
 * Zero-knowledge sync cryptography, compression, pairing links, recovery
 * phrases, rollback checks, and relay URL resolution.
 *
 * Pure WebCrypto + native `CompressionStream('deflate-raw')`. Zero runtime
 * dependencies. Designed exclusively for lazy ES-module worker import so the
 * classic Dashboard IIFE entry bundle gains 0 bytes.
 */

export const SYNC_PROTOCOL_VERSION = 1 as const
export const SYNC_CODEC = 'deflate-raw' as const
export const SYNC_SECRET_BYTES = 32
export const SYNC_IV_BYTES = 12
export const SYNC_DEFAULT_MAX_DECOMPRESSED_BYTES = 16 * 1024 * 1024
export const DEFAULT_SYNC_RELAY_PATH = '/api/sync'

/** HKDF-SHA256 domain-separation info labels. */
export const SYNC_HKDF_INFO = {
  enc: 'ppboard-sync-v1/enc',
  room: 'ppboard-sync-v1/room',
  auth: 'ppboard-sync-v1/auth',
} as const

const HKDF_EMPTY_SALT = new Uint8Array(32)
const BASE64URL_RE = /^[A-Za-z0-9_-]*$/
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{8,128}$/
const MAILBOX_ID_RE = /^[A-Za-z0-9_-]{16,128}$/
const MAX_UINT64 = 0xffffffffffffffffn
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

let bip39IndexCache: Map<string, number> | null = null

function bip39Index(): Map<string, number> {
  if (!bip39IndexCache) {
    bip39IndexCache = new Map<string, number>()
    for (let i = 0; i < BIP39_ENGLISH.length; i += 1) {
      bip39IndexCache.set(BIP39_ENGLISH[i]!, i)
    }
  }
  return bip39IndexCache
}

export class SyncCryptoError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SyncCryptoError'
  }
}

export interface DerivedSyncKeys {
  /** Non-extractable AES-256-GCM key. Never leaves the device. */
  readonly encKey: CryptoKey
  /** Opaque base64url routing identifier (32 HKDF bytes -> 43 chars). */
  readonly mailboxId: string
  /** Write/read/delete capability token sent to relay (never stored raw there). */
  readonly authToken: string
  /** Lowercase hex SHA-256 digest of UTF-8 `authToken` (what the relay stores). */
  readonly authTokenHash: string
}

export interface ChunkAad {
  readonly mailboxId: string
  readonly deviceId: string
  readonly chunkSeq: number
}

export interface EncryptedChunkEnvelope {
  readonly v: typeof SYNC_PROTOCOL_VERSION
  readonly deviceId: string
  readonly chunkSeq: number
  /** base64url-encoded 12-byte deterministic IV. */
  readonly iv: string
  /** base64url-encoded AES-256-GCM ciphertext + 16-byte auth tag. */
  readonly ciphertext: string
  readonly codec: typeof SYNC_CODEC
}

export interface SyncWatermark {
  readonly serverCursor: number
  readonly peers: Readonly<Record<string, number>>
}

export interface IncomingWatermarkSnapshot {
  readonly serverCursor: number
  readonly peers?: Readonly<Record<string, number>>
}

export type RollbackReason =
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

export interface RollbackCheckResult {
  readonly ok: boolean
  readonly reasons: readonly RollbackReason[]
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

function assertSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) {
    throw new SyncCryptoError('WebCrypto SubtleCrypto is unavailable in this context')
  }
  return subtle
}

function assertMasterSecret(masterSecret: Uint8Array): void {
  if (!(masterSecret instanceof Uint8Array) || masterSecret.byteLength !== SYNC_SECRET_BYTES) {
    throw new SyncCryptoError(`Sync Key must be exactly ${SYNC_SECRET_BYTES} bytes`)
  }
}

function assertDeviceId(deviceId: string): void {
  if (typeof deviceId !== 'string' || !DEVICE_ID_RE.test(deviceId) || !isSafeDeviceId(deviceId)) {
    throw new SyncCryptoError('Invalid deviceId format')
  }
}

function assertMailboxId(mailboxId: string): void {
  if (typeof mailboxId !== 'string' || !MAILBOX_ID_RE.test(mailboxId)) {
    throw new SyncCryptoError('Invalid mailboxId format')
  }
}

function assertChunkSeq(chunkSeq: number): void {
  if (!Number.isSafeInteger(chunkSeq) || chunkSeq < 1) {
    throw new SyncCryptoError('chunkSeq must be a positive safe integer')
  }
}

function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0')
  }
  return out
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength))
    binary += String.fromCharCode(...slice)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function fromBase64Url(text: string): Uint8Array {
  if (typeof text !== 'string' || !BASE64URL_RE.test(text) || text.length % 4 === 1) {
    throw new SyncCryptoError('Invalid base64url string')
  }
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4)
  let binary: string
  try {
    binary = atob(padded)
  } catch {
    throw new SyncCryptoError('Invalid base64url encoding')
  }
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  // Reject non-canonical trailing bits
  if (toBase64Url(bytes) !== text) {
    throw new SyncCryptoError('Non-canonical base64url string')
  }
  return bytes
}

export async function sha256Bytes(input: Uint8Array | string): Promise<Uint8Array> {
  const subtle = assertSubtle()
  const bytes = typeof input === 'string' ? encoder.encode(input) : input
  const digest = await subtle.digest('SHA-256', toArrayBuffer(bytes))
  return new Uint8Array(digest)
}

export async function sha256Hex(input: Uint8Array | string): Promise<string> {
  return bytesToHex(await sha256Bytes(input))
}

/** Generate a fresh 256-bit Sync Key via CSPRNG. */
export function generateMasterSecret(): Uint8Array {
  const secret = new Uint8Array(SYNC_SECRET_BYTES)
  globalThis.crypto.getRandomValues(secret)
  return secret
}

/**
 * Generate a fresh 128-bit device identifier (32 lowercase hex chars).
 * Regenerate on re-pair or post-wipe resets so deterministic IVs can never repeat.
 */
export function generateDeviceId(): string {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  return bytesToHex(bytes)
}

async function hkdfBits(baseKey: CryptoKey, info: string): Promise<Uint8Array> {
  const subtle = assertSubtle()
  const derived = await subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: toArrayBuffer(HKDF_EMPTY_SALT),
      info: toArrayBuffer(encoder.encode(info)),
    },
    baseKey,
    256,
  )
  return new Uint8Array(derived)
}

/**
 * Derive domain-separated sync credentials from a 256-bit `masterSecret`:
 * - `encKey`: non-extractable AES-256-GCM CryptoKey (never serialized off-device)
 * - `mailboxId`: opaque routing ID sent to relay
 * - `authToken`: capability token sent to relay (relay stores `SHA-256(authToken)` only)
 */
export async function deriveSyncKeys(masterSecret: Uint8Array): Promise<DerivedSyncKeys> {
  assertMasterSecret(masterSecret)
  const subtle = assertSubtle()
  const baseKey = await subtle.importKey(
    'raw',
    toArrayBuffer(masterSecret),
    'HKDF',
    false,
    ['deriveBits', 'deriveKey'],
  )

  const encKey = await subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: toArrayBuffer(HKDF_EMPTY_SALT),
      info: toArrayBuffer(encoder.encode(SYNC_HKDF_INFO.enc)),
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )

  const [mailboxBytes, authBytes] = await Promise.all([
    hkdfBits(baseKey, SYNC_HKDF_INFO.room),
    hkdfBits(baseKey, SYNC_HKDF_INFO.auth),
  ])

  const mailboxId = toBase64Url(mailboxBytes)
  const authToken = toBase64Url(authBytes)
  const authTokenHash = await sha256Hex(authToken)

  return { encKey, mailboxId, authToken, authTokenHash }
}

/**
 * Deterministic unique 96-bit IV:
 * `SHA-256(utf8(deviceId))[0..4] || uint64be(chunkSeq)`.
 */
export async function deriveChunkIv(deviceId: string, chunkSeq: number): Promise<Uint8Array> {
  assertDeviceId(deviceId)
  assertChunkSeq(chunkSeq)
  const hash = await sha256Bytes(deviceId)
  const iv = new Uint8Array(SYNC_IV_BYTES)
  iv.set(hash.subarray(0, 4), 0)
  const view = new DataView(iv.buffer)
  const seq = BigInt(chunkSeq)
  if (seq > MAX_UINT64) {
    throw new SyncCryptoError('chunkSeq exceeds 64-bit unsigned integer range')
  }
  view.setBigUint64(4, seq, false)
  return iv
}

/**
 * Canonical length-prefixed AAD bytes binding ciphertext to
 * `{ mailboxId, deviceId, chunkSeq }`:
 * `u32be(len(mailboxId)) || utf8(mailboxId) || u32be(len(deviceId)) || utf8(deviceId) || u64be(chunkSeq)`.
 */
export function buildChunkAad(aad: ChunkAad): Uint8Array {
  assertChunkSeq(aad.chunkSeq)
  const mailboxBytes = encoder.encode(aad.mailboxId)
  const deviceBytes = encoder.encode(aad.deviceId)
  const out = new Uint8Array(4 + mailboxBytes.byteLength + 4 + deviceBytes.byteLength + 8)
  const view = new DataView(out.buffer)
  let offset = 0
  view.setUint32(offset, mailboxBytes.byteLength, false)
  offset += 4
  out.set(mailboxBytes, offset)
  offset += mailboxBytes.byteLength
  view.setUint32(offset, deviceBytes.byteLength, false)
  offset += 4
  out.set(deviceBytes, offset)
  offset += deviceBytes.byteLength
  view.setBigUint64(offset, BigInt(aad.chunkSeq), false)
  return out
}

async function readStreamWithLimit(
  stream: ReadableStream<Uint8Array>,
  maxBytes?: number,
): Promise<Uint8Array> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      total += value.byteLength
      if (maxBytes !== undefined && total > maxBytes) {
        await reader.cancel('decompressed size exceeds limit')
        throw new SyncCryptoError(`Decompressed payload exceeds limit (${maxBytes} bytes)`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export async function compressDeflateRaw(data: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream === 'undefined') {
    throw new SyncCryptoError('CompressionStream is unavailable in this runtime')
  }
  const stream = new CompressionStream(SYNC_CODEC)
  const writer = stream.writable.getWriter()
  const writePromise = writer.write(new Uint8Array(toArrayBuffer(data))).then(() => writer.close())
  const [compressed] = await Promise.all([readStreamWithLimit(stream.readable), writePromise])
  return compressed
}

export async function decompressDeflateRaw(
  data: Uint8Array,
  options?: { readonly maxBytes?: number },
): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new SyncCryptoError('DecompressionStream is unavailable in this runtime')
  }
  const maxBytes = options?.maxBytes ?? SYNC_DEFAULT_MAX_DECOMPRESSED_BYTES
  const stream = new DecompressionStream(SYNC_CODEC)
  const writer = stream.writable.getWriter()
  const readPromise = readStreamWithLimit(stream.readable, maxBytes)
  const writePromise = writer
    .write(new Uint8Array(toArrayBuffer(data)))
    .then(() => writer.close())
    .catch(() => {
      // Surface decompression/limit failure cleanly from readPromise
    })
  const result = await readPromise
  await writePromise
  return result
}

export async function encryptChunk(params: {
  readonly encKey: CryptoKey
  readonly mailboxId: string
  readonly deviceId: string
  readonly chunkSeq: number
  readonly plaintext: Uint8Array
}): Promise<EncryptedChunkEnvelope> {
  assertMailboxId(params.mailboxId)
  assertDeviceId(params.deviceId)
  assertChunkSeq(params.chunkSeq)
  const subtle = assertSubtle()

  const compressed = await compressDeflateRaw(params.plaintext)
  const iv = await deriveChunkIv(params.deviceId, params.chunkSeq)
  const additionalData = buildChunkAad({
    mailboxId: params.mailboxId,
    deviceId: params.deviceId,
    chunkSeq: params.chunkSeq,
  })

  const ciphertext = new Uint8Array(
    await subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: toArrayBuffer(iv),
        additionalData: toArrayBuffer(additionalData),
        tagLength: 128,
      },
      params.encKey,
      toArrayBuffer(compressed),
    ),
  )

  return {
    v: SYNC_PROTOCOL_VERSION,
    deviceId: params.deviceId,
    chunkSeq: params.chunkSeq,
    iv: toBase64Url(iv),
    ciphertext: toBase64Url(ciphertext),
    codec: SYNC_CODEC,
  }
}

export async function decryptChunk(params: {
  readonly encKey: CryptoKey
  readonly mailboxId: string
  readonly envelope: EncryptedChunkEnvelope
  readonly maxDecompressedBytes?: number
}): Promise<Uint8Array> {
  assertMailboxId(params.mailboxId)
  const { envelope } = params
  if (
    typeof envelope !== 'object' ||
    envelope === null ||
    envelope.v !== SYNC_PROTOCOL_VERSION ||
    envelope.codec !== SYNC_CODEC
  ) {
    throw new SyncCryptoError('Unsupported encrypted chunk envelope')
  }
  assertDeviceId(envelope.deviceId)
  assertChunkSeq(envelope.chunkSeq)

  const providedIv = fromBase64Url(envelope.iv)
  if (providedIv.byteLength !== SYNC_IV_BYTES) {
    throw new SyncCryptoError('Invalid IV length')
  }
  const expectedIv = await deriveChunkIv(envelope.deviceId, envelope.chunkSeq)
  if (toBase64Url(expectedIv) !== envelope.iv) {
    throw new SyncCryptoError('Chunk IV does not match (deviceId, chunkSeq)')
  }

  const ciphertext = fromBase64Url(envelope.ciphertext)
  if (ciphertext.byteLength < 16) {
    throw new SyncCryptoError('Ciphertext too short for AES-GCM tag')
  }

  const additionalData = buildChunkAad({
    mailboxId: params.mailboxId,
    deviceId: envelope.deviceId,
    chunkSeq: envelope.chunkSeq,
  })

  const subtle = assertSubtle()
  let compressed: Uint8Array
  try {
    compressed = new Uint8Array(
      await subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: toArrayBuffer(expectedIv),
          additionalData: toArrayBuffer(additionalData),
          tagLength: 128,
        },
        params.encKey,
        toArrayBuffer(ciphertext),
      ),
    )
  } catch {
    throw new SyncCryptoError('Chunk authentication or decryption failed')
  }

  return decompressDeflateRaw(
    compressed,
    params.maxDecompressedBytes !== undefined ? { maxBytes: params.maxDecompressedBytes } : undefined,
  )
}

/**
 * Encode a 256-bit Sync Key as a 24-word BIP-39 English recovery phrase
 * (256-bit entropy + 8-bit SHA-256 checksum = 264 bits = 24 × 11-bit indices).
 */
export async function encodeRecoveryPhrase(masterSecret: Uint8Array): Promise<string> {
  assertMasterSecret(masterSecret)
  const hash = await sha256Bytes(masterSecret)
  const checksumByte = hash[0]!

  const bits = new Uint8Array(264)
  for (let i = 0; i < 32; i += 1) {
    const byte = masterSecret[i]!
    for (let b = 0; b < 8; b += 1) {
      bits[i * 8 + b] = (byte >> (7 - b)) & 1
    }
  }
  for (let b = 0; b < 8; b += 1) {
    bits[256 + b] = (checksumByte >> (7 - b)) & 1
  }

  const words: string[] = []
  for (let i = 0; i < 24; i += 1) {
    let index = 0
    for (let b = 0; b < 11; b += 1) {
      index = (index << 1) | bits[i * 11 + b]!
    }
    words.push(BIP39_ENGLISH[index]!)
  }
  return words.join(' ')
}

/**
 * Decode and validate a 24-word BIP-39 English recovery phrase back into the
 * 32-byte Sync Key. Rejects wrong word count, unknown words, or bad checksum.
 */
export async function decodeRecoveryPhrase(phrase: string): Promise<Uint8Array> {
  if (typeof phrase !== 'string') {
    throw new SyncCryptoError('Recovery phrase must be a string')
  }
  const normalized = phrase.trim().toLowerCase()
  if (normalized === '') {
    throw new SyncCryptoError('Recovery phrase is empty')
  }
  const words = normalized.split(/\s+/)
  if (words.length !== 24) {
    throw new SyncCryptoError(`Recovery phrase must contain 24 words (got ${words.length})`)
  }

  const lookup = bip39Index()
  const bits = new Uint8Array(264)
  for (let i = 0; i < 24; i += 1) {
    const word = words[i]!
    const idx = lookup.get(word)
    if (idx === undefined) {
      throw new SyncCryptoError(`Unknown BIP-39 word at position ${i + 1}: "${word}"`)
    }
    for (let b = 0; b < 11; b += 1) {
      bits[i * 11 + b] = (idx >> (10 - b)) & 1
    }
  }

  const entropy = new Uint8Array(32)
  for (let i = 0; i < 32; i += 1) {
    let byte = 0
    for (let b = 0; b < 8; b += 1) {
      byte = (byte << 1) | bits[i * 8 + b]!
    }
    entropy[i] = byte
  }

  let providedChecksum = 0
  for (let b = 0; b < 8; b += 1) {
    providedChecksum = (providedChecksum << 1) | bits[256 + b]!
  }

  const hash = await sha256Bytes(entropy)
  if (providedChecksum !== hash[0]!) {
    throw new SyncCryptoError('Recovery phrase checksum is invalid')
  }

  return entropy
}

/**
 * Build a pairing link keeping the 256-bit Sync Key strictly in the URL
 * fragment (`#sync=<base64url>`), which browsers never send in HTTP requests.
 */
export function buildPairingLink(baseUrl: string, masterSecret: Uint8Array): string {
  assertMasterSecret(masterSecret)
  const url = new URL(baseUrl)
  if (url.searchParams.has('sync')) {
    url.searchParams.delete('sync')
  }
  url.hash = `sync=${toBase64Url(masterSecret)}`
  return url.toString()
}

/**
 * Strictly parse `#sync=<base64url(masterSecret)>` from a hash string or URL.
 * Rejects secrets placed in query strings, wrong lengths, padding, or
 * non-base64url characters.
 */
export function parsePairingFragment(fragmentOrUrl: string): Uint8Array {
  if (typeof fragmentOrUrl !== 'string' || fragmentOrUrl.trim() === '') {
    throw new SyncCryptoError('Missing #sync= pairing fragment')
  }

  let fragment = fragmentOrUrl.trim()
  if (fragment.includes('://')) {
    let url: URL
    try {
      url = new URL(fragment)
    } catch {
      throw new SyncCryptoError('Malformed pairing URL')
    }
    if (url.searchParams.has('sync')) {
      throw new SyncCryptoError('Sync Key must be in the URL fragment (#sync=), never the query string')
    }
    fragment = url.hash
  }

  if (fragment.startsWith('#')) fragment = fragment.slice(1)
  if (!fragment.startsWith('sync=')) {
    throw new SyncCryptoError('Pairing fragment must start with #sync=')
  }
  const value = fragment.slice('sync='.length)
  if (value.includes('&') || value.includes('#') || value.includes('?')) {
    throw new SyncCryptoError('Unexpected extra parameters in #sync= pairing fragment')
  }
  const bytes = fromBase64Url(value)
  if (bytes.byteLength !== SYNC_SECRET_BYTES) {
    throw new SyncCryptoError(`Pairing secret must decode to ${SYNC_SECRET_BYTES} bytes`)
  }
  return bytes
}

/**
 * Detect server rollback or truncation by comparing the server cursor and
 * per-peer highest `chunkSeq` against previously observed watermarks.
 */
export function checkRollback(
  previous: SyncWatermark,
  incoming: IncomingWatermarkSnapshot,
): RollbackCheckResult {
  const reasons: RollbackReason[] = []
  if (incoming.serverCursor < previous.serverCursor) {
    reasons.push({
      kind: 'cursor_regression',
      expected: previous.serverCursor,
      observed: incoming.serverCursor,
    })
  }
  if (incoming.peers) {
    for (const [deviceId, expected] of Object.entries(previous.peers)) {
      const observed = incoming.peers[deviceId]
      if (observed !== undefined && observed < expected) {
        reasons.push({
          kind: 'peer_seq_regression',
          deviceId,
          expected,
          observed,
        })
      }
    }
  }
  return { ok: reasons.length === 0, reasons }
}

/** Combine two watermarks monotonically (never lowers any high-water mark). */
export function advanceWatermark(
  previous: SyncWatermark,
  next: IncomingWatermarkSnapshot,
): SyncWatermark {
  const peers: Record<string, number> = Object.create(null)
  for (const [deviceId, seq] of Object.entries(previous.peers)) {
    if (!isSafeMapKey(deviceId)) continue
    if (Number.isSafeInteger(seq) && seq >= 0) peers[deviceId] = seq
  }
  if (next.peers) {
    for (const [deviceId, seq] of Object.entries(next.peers)) {
      if (!isSafeMapKey(deviceId)) continue
      if (!Number.isSafeInteger(seq) || seq < 0) continue
      const current = Object.hasOwn(peers, deviceId) ? (peers[deviceId] ?? 0) : 0
      if (seq > current) peers[deviceId] = seq
    }
  }
  return {
    serverCursor: Math.max(previous.serverCursor, next.serverCursor),
    peers,
  }
}

/**
 * Resolve the sync relay base URL. Official builds leave `VITE_SYNC_RELAY_URL`
 * unset and talk to same-origin `/api/sync` via the Pages Function Service
 * Binding. Self-hosters can set `VITE_SYNC_RELAY_URL` at build time.
 */
export function resolveRelayBaseUrl(override?: string): string {
  const envValue =
    override !== undefined
      ? override
      : ((import.meta as unknown as { env?: Record<string, string | undefined> }).env
          ?.VITE_SYNC_RELAY_URL ?? '')
  const trimmed = envValue.trim()
  if (trimmed === '') return DEFAULT_SYNC_RELAY_PATH

  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw new SyncCryptoError('VITE_SYNC_RELAY_URL must be an absolute URL')
  }
  const isLoopbackHttp =
    url.protocol === 'http:' &&
    (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]')
  if (url.protocol !== 'https:' && !isLoopbackHttp) {
    throw new SyncCryptoError('VITE_SYNC_RELAY_URL must use https:// (or http:// on loopback)')
  }
  if (url.username !== '' || url.password !== '') {
    throw new SyncCryptoError('VITE_SYNC_RELAY_URL must not contain credentials')
  }
  if (url.search !== '' || url.hash !== '') {
    throw new SyncCryptoError('VITE_SYNC_RELAY_URL must not contain a query string or fragment')
  }
  const pathname = url.pathname.replace(/\/+$/, '')
  return `${url.origin}${pathname}`
}

/** Safely decode a UTF-8 buffer (exported for downstream sync engine callers). */
export function decodeUtf8Strict(bytes: Uint8Array): string {
  return decoder.decode(bytes)
}
