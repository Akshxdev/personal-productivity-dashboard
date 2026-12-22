/**
 * Platform-independent core of PPBoard's zero-knowledge E2EE sync relay.
 *
 * The Cloudflare Worker (`src/index.ts`) adapts `DurableObjectState` (SQLite
 * storage + WebSocket Hibernation API) into these minimal interfaces, and the
 * Vitest suite adapts `node:sqlite` (`DatabaseSync`) into the exact same
 * interfaces — so tests run the real production SQL and HTTP/WS logic.
 *
 * Security invariants:
 * - Zero accounts, zero plaintext events, zero `encKey`, zero raw `authToken` stored.
 * - Relay stores only `SHA-256(authToken)` hex in `meta` and opaque ciphertext rows in `chunks`.
 * - First authenticated POST binds `auth_token_hash`; GET/DELETE/WS never claim an empty mailbox.
 * - WebSocket sockets carry `authHash` in their hibernation attachment so broadcasts never leak.
 * - DELETE permanently clears all chunk rows, marks the mailbox deleted (410), broadcasts
 *   `{ type: 'deleted' }`, and closes connected sockets.
 */

export const SYNC_PROTOCOL_VERSION = 1 as const
export const SYNC_CODEC = 'deflate-raw' as const
export const WS_SUBPROTOCOL = 'ppboard-sync-v1'
const WS_AUTH_SUBPROTOCOL_PREFIX = 'auth.'

export interface RelayLimits {
  readonly maxChunkBytes: number
  readonly maxMailboxChunks: number
  readonly maxMailboxBytes: number
  readonly maxPullLimit: number
  readonly maxPostsPerMinute: number
  readonly maxMailboxDevices: number
}

export const RELAY_LIMITS: RelayLimits = {
  /** Maximum decoded ciphertext bytes per chunk upload (256 KiB). */
  maxChunkBytes: 256 * 1024,
  /** Maximum stored chunks per mailbox. */
  maxMailboxChunks: 5_000,
  /** Maximum cumulative decoded ciphertext bytes per mailbox (32 MiB). */
  maxMailboxBytes: 32 * 1024 * 1024,
  /** Maximum chunks returned per GET ?after= page. */
  maxPullLimit: 100,
  /** Maximum chunk POST attempts per minute per mailbox. */
  maxPostsPerMinute: 60,
  /** Maximum active distinct devices allowed per mailbox. */
  maxMailboxDevices: 3,
}

export interface SqlCursor {
  toArray(): Record<string, unknown>[]
  one(): Record<string, unknown>
}

export interface RelaySqlStorage {
  exec(query: string, ...bindings: unknown[]): SqlCursor
}

export interface RelayWebSocket {
  send(data: string): void
  close(code?: number, reason?: string): void
  serializeAttachment(value: unknown): void
  deserializeAttachment(): unknown
}

export interface RelayWebSocketFactory {
  createPair(): {
    readonly client: unknown
    readonly server: RelayWebSocket
    accept(options?: { readonly responseHeaders?: Headers }): void
  }
  getWebSockets(): readonly RelayWebSocket[]
}

export interface MailboxNamespace {
  getMailbox(mailboxId: string): { fetch(request: Request): Promise<Response> }
}

const MAILBOX_ID_RE = /^[A-Za-z0-9_-]{16,128}$/
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{8,128}$/
const AUTH_TOKEN_RE = /^[A-Za-z0-9_-]{24,128}$/
const BASE64URL_RE = /^[A-Za-z0-9_-]*$/
const encoder = new TextEncoder()

function json(status: number, body: unknown, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
  })
}

function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0')
  }
  return out
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = encoder.encode(text)
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer)
  return bytesToHex(new Uint8Array(digest))
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}

function decodeBase64UrlLength(text: string): number | null {
  if (typeof text !== 'string' || !BASE64URL_RE.test(text) || text.length % 4 === 1) {
    return null
  }
  const rem = text.length % 4
  const pad = rem === 0 ? 0 : 4 - rem
  const decodedLen = ((text.length + pad) / 4) * 3 - pad
  return decodedLen >= 0 ? decodedLen : null
}

function parseBearerToken(request: Request): string | null {
  const header = request.headers.get('Authorization')
  if (!header) return null
  const match = /^Bearer\s+(\S+)$/.exec(header.trim())
  if (!match) return null
  const token = match[1]!
  return AUTH_TOKEN_RE.test(token) ? token : null
}

function parseWebSocketToken(
  request: Request,
): { token: string | null; echoSubprotocol: string | null } {
  const protocolHeader = request.headers.get('Sec-WebSocket-Protocol')
  if (!protocolHeader) {
    return { token: null, echoSubprotocol: null }
  }
  const parts = protocolHeader
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
  const hasAppProto = parts.includes(WS_SUBPROTOCOL)
  const authPart = parts.find((part) => part.startsWith(WS_AUTH_SUBPROTOCOL_PREFIX))
  if (!authPart) {
    return { token: null, echoSubprotocol: null }
  }
  const candidate = authPart.slice(WS_AUTH_SUBPROTOCOL_PREFIX.length)
  return {
    token: AUTH_TOKEN_RE.test(candidate) ? candidate : null,
    echoSubprotocol: hasAppProto ? WS_SUBPROTOCOL : null,
  }
}

interface ParsedChunkBody {
  readonly v: typeof SYNC_PROTOCOL_VERSION
  readonly deviceId: string
  readonly chunkSeq: number
  readonly iv: string
  readonly ciphertext: string
  readonly codec: typeof SYNC_CODEC
  readonly decodedBytes: number
}

function parseChunkBody(raw: unknown): ParsedChunkBody | string {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return 'Body must be a JSON object'
  }
  const obj = raw as Record<string, unknown>
  if (obj.v !== SYNC_PROTOCOL_VERSION) return 'Unsupported protocol version'
  if (obj.codec !== SYNC_CODEC) return 'Unsupported codec'
  if (typeof obj.deviceId !== 'string' || !DEVICE_ID_RE.test(obj.deviceId)) {
    return 'Invalid deviceId'
  }
  if (
    typeof obj.chunkSeq !== 'number' ||
    !Number.isSafeInteger(obj.chunkSeq) ||
    obj.chunkSeq < 1
  ) {
    return 'chunkSeq must be a positive safe integer'
  }
  if (typeof obj.iv !== 'string') return 'Invalid iv'
  const ivBytes = decodeBase64UrlLength(obj.iv)
  if (ivBytes !== 12) return 'iv must decode to 12 bytes'
  if (typeof obj.ciphertext !== 'string') return 'Invalid ciphertext'
  const ctBytes = decodeBase64UrlLength(obj.ciphertext)
  if (ctBytes === null || ctBytes < 16) {
    return 'ciphertext must be valid base64url with AES-GCM tag'
  }
  return {
    v: SYNC_PROTOCOL_VERSION,
    deviceId: obj.deviceId,
    chunkSeq: obj.chunkSeq,
    iv: obj.iv,
    ciphertext: obj.ciphertext,
    codec: SYNC_CODEC,
    decodedBytes: ctBytes,
  }
}

export interface RouteMatch {
  readonly kind: 'health' | 'chunks' | 'mailbox' | 'ws' | 'device'
  readonly mailboxId?: string
  readonly deviceId?: string
}

/**
 * Accepts both `/api/sync/v1/...` (via Pages Function Service Binding proxy)
 * and `/v1/...` (direct self-hosted relay origin).
 */
export function matchRelayRoute(pathname: string): RouteMatch | null {
  const normalized = pathname.startsWith('/api/sync/')
    ? pathname.slice('/api/sync'.length)
    : pathname

  if (normalized === '/v1/health') return { kind: 'health' }

  const chunksMatch = /^\/v1\/mailboxes\/([^/]+)\/chunks$/.exec(normalized)
  if (chunksMatch) {
    return { kind: 'chunks', mailboxId: chunksMatch[1]! }
  }

  const deviceMatch = /^\/v1\/mailboxes\/([^/]+)\/devices\/([^/]+)$/.exec(normalized)
  if (deviceMatch) {
    return { kind: 'device', mailboxId: deviceMatch[1]!, deviceId: deviceMatch[2]! }
  }

  const wsMatch = /^\/v1\/mailboxes\/([^/]+)\/ws$/.exec(normalized)
  if (wsMatch) {
    return { kind: 'ws', mailboxId: wsMatch[1]! }
  }

  const mailboxMatch = /^\/v1\/mailboxes\/([^/]+)$/.exec(normalized)
  if (mailboxMatch) {
    return { kind: 'mailbox', mailboxId: mailboxMatch[1]! }
  }

  return null
}

/** Top-level Worker router dispatching each opaque mailbox to its isolated DO. */
export async function handleRelayFetch(
  request: Request,
  namespace: MailboxNamespace,
): Promise<Response> {
  const url = new URL(request.url)
  const route = matchRelayRoute(url.pathname)
  if (!route) return json(404, { error: 'not_found' })

  if (route.kind === 'health') {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return json(405, { error: 'method_not_allowed' })
    }
    return json(200, { ok: true })
  }

  const mailboxId = route.mailboxId ?? ''
  if (!MAILBOX_ID_RE.test(mailboxId)) {
    return json(400, { error: 'invalid_mailbox_id' })
  }

  const stub = namespace.getMailbox(mailboxId)
  return stub.fetch(request)
}

interface WsAttachment {
  readonly authHash: string
}

/**
 * Per-mailbox Durable Object logic operating over SQLite storage and
 * hibernatable WebSockets.
 */
export class MailboxCore {
  private readonly sql: RelaySqlStorage
  private readonly ws: RelayWebSocketFactory
  private readonly limits: RelayLimits
  private readonly now: () => number
  private initialized = false

  constructor(options: {
    readonly sql: RelaySqlStorage
    readonly ws: RelayWebSocketFactory
    readonly limits?: RelayLimits
    readonly now?: () => number
  }) {
    this.sql = options.sql
    this.ws = options.ws
    this.limits = options.limits ?? RELAY_LIMITS
    this.now = options.now ?? (() => Date.now())
  }

  private ensureSchema(): void {
    if (this.initialized) return
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `)
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS chunks (
        cursor INTEGER PRIMARY KEY AUTOINCREMENT,
        device_id TEXT NOT NULL,
        chunk_seq INTEGER NOT NULL,
        iv TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        codec TEXT NOT NULL,
        v INTEGER NOT NULL,
        bytes INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(device_id, chunk_seq)
      )
    `)
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS idx_chunks_cursor ON chunks(cursor)
    `)
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS devices (
        device_id TEXT PRIMARY KEY,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL
      )
    `)
    if (this.getMeta('devices_seeded') !== '1') {
      this.sql.exec(
        `INSERT OR IGNORE INTO devices (device_id, first_seen_at, last_seen_at)
         SELECT device_id, MIN(created_at), MAX(created_at)
         FROM chunks
         GROUP BY device_id
         ORDER BY MAX(created_at) DESC
         LIMIT ?`,
        this.limits.maxMailboxDevices,
      )
      this.setMeta('devices_seeded', '1')
    }
    this.initialized = true
  }

  private getMeta(key: string): string | null {
    const rows = this.sql.exec('SELECT value FROM meta WHERE key = ?', key).toArray()
    if (rows.length === 0) return null
    const val = rows[0]!.value
    return typeof val === 'string' ? val : String(val)
  }

  private setMeta(key: string, value: string): void {
    this.sql.exec(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      key,
      value,
    )
  }

  private getLatestCursor(): number {
    const rows = this.sql.exec('SELECT COALESCE(MAX(cursor), 0) AS latest FROM chunks').toArray()
    return Number(rows[0]?.latest ?? 0)
  }

  private getStats(): { count: number; bytes: number } {
    const rows = this.sql
      .exec('SELECT COUNT(*) AS count, COALESCE(SUM(bytes), 0) AS bytes FROM chunks')
      .toArray()
    return {
      count: Number(rows[0]?.count ?? 0),
      bytes: Number(rows[0]?.bytes ?? 0),
    }
  }

  private getDeviceCount(): number {
    const rows = this.sql.exec('SELECT COUNT(*) AS count FROM devices').toArray()
    return Number(rows[0]?.count ?? 0)
  }

  private hasDevice(deviceId: string): boolean {
    const rows = this.sql
      .exec('SELECT 1 AS present FROM devices WHERE device_id = ? LIMIT 1', deviceId)
      .toArray()
    return rows.length > 0
  }

  private checkRateLimit(): { allowed: true } | { allowed: false; retryAfterSec: number } {
    const nowMs = this.now()
    const windowMs = 60_000
    const rawStart = Number(this.getMeta('rate_window_start') ?? '0')
    const rawCount = Number(this.getMeta('rate_window_count') ?? '0')

    if (!Number.isFinite(rawStart) || nowMs - rawStart >= windowMs || nowMs < rawStart) {
      this.setMeta('rate_window_start', String(nowMs))
      this.setMeta('rate_window_count', '1')
      return { allowed: true }
    }

    if (rawCount >= this.limits.maxPostsPerMinute) {
      const retryAfterSec = Math.max(1, Math.ceil((windowMs - (nowMs - rawStart)) / 1000))
      return { allowed: false, retryAfterSec }
    }

    this.setMeta('rate_window_count', String(rawCount + 1))
    return { allowed: true }
  }

  private broadcast(payload: unknown, authHash: string, closeAfter = false): void {
    const message = JSON.stringify(payload)
    for (const socket of this.ws.getWebSockets()) {
      const attachment = socket.deserializeAttachment() as Partial<WsAttachment> | null | undefined
      if (!attachment || typeof attachment.authHash !== 'string') continue
      if (!timingSafeEqualHex(attachment.authHash, authHash)) continue
      try {
        socket.send(message)
      } catch {
        // Ignore already-closed sockets during fanout.
      }
      if (closeAfter) {
        try {
          socket.close(1000, 'mailbox deleted')
        } catch {
          // Ignore close errors.
        }
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    this.ensureSchema()
    const url = new URL(request.url)
    const route = matchRelayRoute(url.pathname)
    if (!route) return json(404, { error: 'not_found' })

    if (route.kind === 'chunks') {
      if (request.method === 'POST') return this.handlePostChunk(request)
      if (request.method === 'GET') return this.handleGetChunks(request, url)
      return json(405, { error: 'method_not_allowed' })
    }

    if (route.kind === 'device') {
      if (request.method === 'PUT') return this.handlePutDevice(request, route.deviceId ?? '')
      if (request.method === 'DELETE') return this.handleDeleteDevice(request, route.deviceId ?? '')
      return json(405, { error: 'method_not_allowed' })
    }

    if (route.kind === 'mailbox') {
      if (request.method === 'DELETE') return this.handleDeleteMailbox(request)
      return json(405, { error: 'method_not_allowed' })
    }

    if (route.kind === 'ws') {
      if (request.method !== 'GET') return json(405, { error: 'method_not_allowed' })
      return this.handleWebSocket(request)
    }

    return json(404, { error: 'not_found' })
  }

  private async authenticate(
    token: string | null,
    options?: { readonly bindIfEmpty?: boolean },
  ): Promise<
    | { ok: true; authHash: string; initialized: boolean }
    | { ok: false; response: Response }
  > {
    if (!token) {
      return { ok: false, response: json(401, { error: 'missing_or_invalid_auth' }) }
    }
    const presentedHash = await sha256Hex(token)
    const storedHash = this.getMeta('auth_token_hash')
    if (storedHash === null) {
      if (options?.bindIfEmpty) {
        this.setMeta('auth_token_hash', presentedHash)
        return { ok: true, authHash: presentedHash, initialized: true }
      }
      return { ok: true, authHash: presentedHash, initialized: false }
    }
    if (!timingSafeEqualHex(storedHash, presentedHash)) {
      return { ok: false, response: json(403, { error: 'forbidden' }) }
    }
    return { ok: true, authHash: storedHash, initialized: true }
  }

  private async handlePostChunk(request: Request): Promise<Response> {
    const auth = await this.authenticate(parseBearerToken(request))
    if (!auth.ok) return auth.response

    if (this.getMeta('deleted') === '1') {
      return json(410, { error: 'mailbox_deleted', deleted: true })
    }

    const contentLength = Number(request.headers.get('Content-Length') ?? '0')
    // Base64url expands ~4/3x plus small JSON wrapper overhead.
    if (Number.isFinite(contentLength) && contentLength > Math.ceil(this.limits.maxChunkBytes * 1.5) + 1024) {
      return json(413, { error: 'chunk_too_large' })
    }

    let raw: unknown
    try {
      raw = await request.json()
    } catch {
      return json(400, { error: 'invalid_json' })
    }

    const parsed = parseChunkBody(raw)
    if (typeof parsed === 'string') {
      return json(400, { error: 'invalid_chunk', message: parsed })
    }

    if (parsed.decodedBytes > this.limits.maxChunkBytes) {
      return json(413, { error: 'chunk_too_large' })
    }

    // Bind auth_token_hash only once request passes validation.
    if (!auth.initialized) {
      this.setMeta('auth_token_hash', auth.authHash)
    }

    // Idempotent check before rate-limit/quota so safe retries succeed smoothly.
    const existingRows = this.sql
      .exec(
        'SELECT cursor, iv, ciphertext, codec, v FROM chunks WHERE device_id = ? AND chunk_seq = ?',
        parsed.deviceId,
        parsed.chunkSeq,
      )
      .toArray()
    if (existingRows.length > 0) {
      const existing = existingRows[0]!
      const cursor = Number(existing.cursor)
      if (
        existing.iv === parsed.iv &&
        existing.ciphertext === parsed.ciphertext &&
        existing.codec === parsed.codec &&
        Number(existing.v) === parsed.v
      ) {
        return json(200, { cursor, duplicate: true, latestCursor: this.getLatestCursor() })
      }
      return json(409, { error: 'chunk_conflict', cursor })
    }

    const rate = this.checkRateLimit()
    if (!rate.allowed) {
      return json(
        429,
        { error: 'rate_limited' },
        { 'Retry-After': String(rate.retryAfterSec) },
      )
    }

    const knownDevice = this.hasDevice(parsed.deviceId)
    if (!knownDevice) {
      const activeDevices = this.getDeviceCount()
      if (activeDevices >= this.limits.maxMailboxDevices) {
        return json(409, {
          error: 'device_limit_reached',
          maxDevices: this.limits.maxMailboxDevices,
          activeDevices,
        })
      }
    }

    const stats = this.getStats()
    if (
      stats.count + 1 > this.limits.maxMailboxChunks ||
      stats.bytes + parsed.decodedBytes > this.limits.maxMailboxBytes
    ) {
      return json(507, { error: 'mailbox_quota_exceeded' })
    }

    const nowMs = this.now()
    this.sql.exec(
      `INSERT INTO devices (device_id, first_seen_at, last_seen_at)
       VALUES (?, ?, ?)
       ON CONFLICT(device_id) DO UPDATE SET last_seen_at = excluded.last_seen_at`,
      parsed.deviceId,
      nowMs,
      nowMs,
    )

    this.sql.exec(
      `INSERT INTO chunks (device_id, chunk_seq, iv, ciphertext, codec, v, bytes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      parsed.deviceId,
      parsed.chunkSeq,
      parsed.iv,
      parsed.ciphertext,
      parsed.codec,
      parsed.v,
      parsed.decodedBytes,
      nowMs,
    )

    const inserted = this.sql
      .exec(
        'SELECT cursor FROM chunks WHERE device_id = ? AND chunk_seq = ?',
        parsed.deviceId,
        parsed.chunkSeq,
      )
      .one()
    const cursor = Number(inserted.cursor)

    this.broadcast({ type: 'cursor', cursor }, auth.authHash, false)
    return json(201, { cursor, duplicate: false })
  }

  private async handleGetChunks(request: Request, url: URL): Promise<Response> {
    const auth = await this.authenticate(parseBearerToken(request))
    if (!auth.ok) return auth.response

    if (this.getMeta('deleted') === '1') {
      return json(410, {
        error: 'mailbox_deleted',
        deleted: true,
        cursor: 0,
        chunks: [],
      })
    }

    if (!auth.initialized) {
      return json(200, {
        chunks: [],
        cursor: 0,
        nextCursor: 0,
        hasMore: false,
        deleted: false,
        activeDevices: 0,
        maxDevices: this.limits.maxMailboxDevices,
      })
    }

    const afterParam = url.searchParams.get('after') ?? '0'
    if (!/^\d+$/.test(afterParam)) {
      return json(400, { error: 'invalid_after_cursor' })
    }
    const after = Number(afterParam)
    if (!Number.isSafeInteger(after) || after < 0) {
      return json(400, { error: 'invalid_after_cursor' })
    }

    const limitParam = url.searchParams.get('limit') ?? String(Math.min(50, this.limits.maxPullLimit))
    if (!/^\d+$/.test(limitParam)) {
      return json(400, { error: 'invalid_limit' })
    }
    const requestedLimit = Number(limitParam)
    if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1) {
      return json(400, { error: 'invalid_limit' })
    }
    const limit = Math.min(requestedLimit, this.limits.maxPullLimit)

    const rows = this.sql
      .exec(
        `SELECT cursor, v, device_id, chunk_seq, iv, ciphertext, codec
         FROM chunks
         WHERE cursor > ?
         ORDER BY cursor ASC
         LIMIT ?`,
        after,
        limit + 1,
      )
      .toArray()

    const hasMore = rows.length > limit
    const pageRows = hasMore ? rows.slice(0, limit) : rows
    const chunks = pageRows.map((row) => ({
      cursor: Number(row.cursor),
      v: Number(row.v),
      deviceId: String(row.device_id),
      chunkSeq: Number(row.chunk_seq),
      iv: String(row.iv),
      ciphertext: String(row.ciphertext),
      codec: String(row.codec),
    }))
    const latestCursor = this.getLatestCursor()
    const nextCursor = chunks.length > 0 ? chunks[chunks.length - 1]!.cursor : after

    return json(200, {
      chunks,
      cursor: latestCursor,
      nextCursor,
      hasMore,
      deleted: false,
      activeDevices: this.getDeviceCount(),
      maxDevices: this.limits.maxMailboxDevices,
    })
  }

  private async handlePutDevice(request: Request, rawDeviceId: string): Promise<Response> {
    const auth = await this.authenticate(parseBearerToken(request))
    if (!auth.ok) return auth.response

    if (this.getMeta('deleted') === '1') {
      return json(410, { error: 'mailbox_deleted', deleted: true })
    }

    let deviceId: string
    try {
      deviceId = decodeURIComponent(rawDeviceId)
    } catch {
      return json(400, { error: 'invalid_device_id' })
    }
    if (!DEVICE_ID_RE.test(deviceId)) {
      return json(400, { error: 'invalid_device_id' })
    }

    // Do not bind/claim an uninitialized empty mailbox via PUT; POST /chunks binds auth_token_hash.
    if (!auth.initialized) {
      return json(200, {
        claimed: false,
        deviceId,
        activeDevices: 0,
        maxDevices: this.limits.maxMailboxDevices,
      })
    }

    const nowMs = this.now()
    if (this.hasDevice(deviceId)) {
      this.sql.exec('UPDATE devices SET last_seen_at = ? WHERE device_id = ?', nowMs, deviceId)
      return json(200, {
        claimed: true,
        deviceId,
        activeDevices: this.getDeviceCount(),
        maxDevices: this.limits.maxMailboxDevices,
      })
    }

    const activeDevices = this.getDeviceCount()
    if (activeDevices >= this.limits.maxMailboxDevices) {
      return json(409, {
        error: 'device_limit_reached',
        maxDevices: this.limits.maxMailboxDevices,
        activeDevices,
      })
    }

    this.sql.exec(
      'INSERT INTO devices (device_id, first_seen_at, last_seen_at) VALUES (?, ?, ?)',
      deviceId,
      nowMs,
      nowMs,
    )
    return json(201, {
      claimed: true,
      deviceId,
      activeDevices: this.getDeviceCount(),
      maxDevices: this.limits.maxMailboxDevices,
    })
  }

  private async handleDeleteDevice(request: Request, rawDeviceId: string): Promise<Response> {
    const auth = await this.authenticate(parseBearerToken(request))
    if (!auth.ok) return auth.response

    if (this.getMeta('deleted') === '1') {
      return json(410, { error: 'mailbox_deleted', deleted: true })
    }

    if (!auth.initialized) {
      return json(404, { error: 'mailbox_not_found' })
    }

    let deviceId: string
    try {
      deviceId = decodeURIComponent(rawDeviceId)
    } catch {
      return json(400, { error: 'invalid_device_id' })
    }
    if (!DEVICE_ID_RE.test(deviceId)) {
      return json(400, { error: 'invalid_device_id' })
    }

    this.sql.exec('DELETE FROM devices WHERE device_id = ?', deviceId)
    return json(200, {
      released: true,
      deviceId,
      activeDevices: this.getDeviceCount(),
      maxDevices: this.limits.maxMailboxDevices,
    })
  }

  private async handleDeleteMailbox(request: Request): Promise<Response> {
    const auth = await this.authenticate(parseBearerToken(request))
    if (!auth.ok) return auth.response

    if (!auth.initialized) {
      return json(404, { error: 'mailbox_not_found' })
    }

    this.sql.exec('DELETE FROM chunks')
    this.sql.exec('DELETE FROM devices')
    this.setMeta('deleted', '1')
    this.setMeta('rate_window_start', '0')
    this.setMeta('rate_window_count', '0')

    this.broadcast({ type: 'deleted' }, auth.authHash, true)
    return json(200, { deleted: true })
  }

  private async handleWebSocket(request: Request): Promise<Response> {
    const upgrade = request.headers.get('Upgrade')
    if (!upgrade || upgrade.toLowerCase() !== 'websocket') {
      return json(426, { error: 'expected_websocket_upgrade' })
    }

    const { token, echoSubprotocol } = parseWebSocketToken(request)
    const auth = await this.authenticate(token)
    if (!auth.ok) return auth.response

    if (this.getMeta('deleted') === '1') {
      return json(410, { error: 'mailbox_deleted', deleted: true })
    }

    const maxSockets = Math.max(1, this.limits.maxMailboxDevices * 4)
    if (this.ws.getWebSockets().length >= maxSockets) {
      return json(429, { error: 'too_many_connections', maxConnections: maxSockets })
    }

    const pair = this.ws.createPair()
    pair.server.serializeAttachment({ authHash: auth.authHash } satisfies WsAttachment)

    const headers = new Headers()
    if (echoSubprotocol) {
      headers.set('Sec-WebSocket-Protocol', echoSubprotocol)
    }
    pair.accept({ responseHeaders: headers })

    // In real Cloudflare Workers, `webSocket` is passed on ResponseInit with status 101.
    // Standard Node `Response` rejects status 101, so the CF adapter returns the real 101.
    return {
      status: 101,
      headers,
      webSocket: pair.client,
    } as unknown as Response
  }
}
