import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import {
  deriveSyncKeys,
  encryptChunk,
  decryptChunk,
  generateDeviceId,
  generateMasterSecret,
  sha256Hex,
  toBase64Url,
} from '../engine/sync/crypto'
import {
  handleRelayFetch,
  MailboxCore,
  RELAY_LIMITS,
  type RelaySqlStorage,
  type RelayWebSocket,
  type RelayWebSocketFactory,
} from '../sync-relay/src/core'
import { onRequest as pagesSyncProxy } from '../functions/api/sync/[[path]]'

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

interface MockSocketRecord {
  client: FakeWebSocket
  server: FakeWebSocket
  attachment: unknown
}

class FakeWebSocket implements RelayWebSocket {
  readonly sent: string[] = []
  closed = false
  closeCode: number | undefined
  closeReason: string | undefined
  private attachment: unknown = undefined

  send(data: string): void {
    if (this.closed) throw new Error('WebSocket is closed')
    this.sent.push(data)
  }

  close(code?: number, reason?: string): void {
    this.closed = true
    this.closeCode = code
    this.closeReason = reason
  }

  serializeAttachment(value: unknown): void {
    this.attachment = value
  }

  deserializeAttachment(): unknown {
    return this.attachment
  }
}

function createTestMailboxHarness(options?: { now?: () => number; maxChunkBytes?: number; maxMailboxChunks?: number; maxMailboxBytes?: number; maxPostsPerMinute?: number }) {
  const { storage, db } = createNodeSqlStorage()
  const sockets: MockSocketRecord[] = []
  const wsFactory: RelayWebSocketFactory = {
    createPair() {
      const client = new FakeWebSocket()
      const server = new FakeWebSocket()
      const record: MockSocketRecord = { client, server, attachment: undefined }
      return {
        client,
        server,
        accept: () => {
          sockets.push(record)
        },
      }
    },
    getWebSockets: () => sockets.filter((s) => !s.server.closed).map((s) => s.server),
  }
  const core = new MailboxCore({
    sql: storage,
    ws: wsFactory,
    ...(options?.now ? { now: options.now } : {}),
    ...(options?.maxChunkBytes !== undefined ? { limits: {
      maxChunkBytes: options.maxChunkBytes,
      maxMailboxChunks: options.maxMailboxChunks ?? RELAY_LIMITS.maxMailboxChunks,
      maxMailboxBytes: options.maxMailboxBytes ?? RELAY_LIMITS.maxMailboxBytes,
      maxPullLimit: RELAY_LIMITS.maxPullLimit,
      maxPostsPerMinute: options.maxPostsPerMinute ?? RELAY_LIMITS.maxPostsPerMinute,
    } } : {}),
  })

  const dispatch = (request: Request) =>
    handleRelayFetch(request, {
      getMailbox: () => ({
        fetch: (req: Request) => core.fetch(req),
      }),
    })

  return { core, dispatch, db, sockets }
}

function postChunk(
  mailboxId: string,
  authToken: string | null,
  body: unknown,
  prefix = '/api/sync',
): Request {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (authToken !== null) headers.Authorization = `Bearer ${authToken}`
  return new Request(`https://ppboard.pages.dev${prefix}/v1/mailboxes/${mailboxId}/chunks`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
}

function getChunks(
  mailboxId: string,
  authToken: string | null,
  query = '',
  prefix = '/api/sync',
): Request {
  const headers: Record<string, string> = {}
  if (authToken !== null) headers.Authorization = `Bearer ${authToken}`
  return new Request(`https://ppboard.pages.dev${prefix}/v1/mailboxes/${mailboxId}/chunks${query}`, {
    method: 'GET',
    headers,
  })
}

function deleteMailbox(mailboxId: string, authToken: string | null, prefix = '/api/sync'): Request {
  const headers: Record<string, string> = {}
  if (authToken !== null) headers.Authorization = `Bearer ${authToken}`
  return new Request(`https://ppboard.pages.dev${prefix}/v1/mailboxes/${mailboxId}`, {
    method: 'DELETE',
    headers,
  })
}

function wsConnect(
  mailboxId: string,
  options?: { token?: string; subprotocol?: string; upgrade?: boolean; prefix?: string },
): Request {
  const prefix = options?.prefix ?? '/api/sync'
  const query = options?.token ? `?token=${encodeURIComponent(options.token)}` : ''
  const headers: Record<string, string> = {}
  if (options?.upgrade !== false) headers.Upgrade = 'websocket'
  if (options?.subprotocol) headers['Sec-WebSocket-Protocol'] = options.subprotocol
  return new Request(`https://ppboard.pages.dev${prefix}/v1/mailboxes/${mailboxId}/ws${query}`, {
    method: 'GET',
    headers,
  })
}

describe('sync relay worker contract (SQLite DO harness)', () => {
  it('serves health check without auth on both /api/sync/v1 and /v1', async () => {
    const { dispatch } = createTestMailboxHarness()
    const a = await dispatch(new Request('https://relay.example.org/api/sync/v1/health'))
    const b = await dispatch(new Request('https://relay.example.org/v1/health'))
    expect(a.status).toBe(200)
    expect(b.status).toBe(200)
    expect(await a.json()).toEqual({ ok: true })
  })

  it('validates auth tokens, stores only SHA-256(authToken), and keeps zero plaintext in SQLite', async () => {
    const { dispatch, db } = createTestMailboxHarness()
    const keys = await deriveSyncKeys(generateMasterSecret())
    const wrongKeys = await deriveSyncKeys(generateMasterSecret())
    const deviceId = generateDeviceId()
    const secretText = 'PRIVATE_SCHEDULE_EVENT_12345'
    const env1 = await encryptChunk({
      encKey: keys.encKey,
      mailboxId: keys.mailboxId,
      deviceId,
      chunkSeq: 1,
      plaintext: new TextEncoder().encode(JSON.stringify({ note: secretText })),
    })

    // Missing auth rejected
    expect((await dispatch(postChunk(keys.mailboxId, null, env1))).status).toBe(401)
    expect((await dispatch(getChunks(keys.mailboxId, null))).status).toBe(401)
    expect((await dispatch(deleteMailbox(keys.mailboxId, null))).status).toBe(401)

    // First valid GET before any POST returns empty without claiming mailbox
    const empty = await dispatch(getChunks(keys.mailboxId, wrongKeys.authToken))
    expect(empty.status).toBe(200)
    expect(await empty.json()).toEqual({
      chunks: [],
      cursor: 0,
      nextCursor: 0,
      hasMore: false,
      deleted: false,
    })

    // First valid POST binds auth_token_hash and returns monotonic cursor 1
    const created = await dispatch(postChunk(keys.mailboxId, keys.authToken, env1))
    expect(created.status).toBe(201)
    expect(await created.json()).toEqual({ cursor: 1, duplicate: false })

    // Wrong token is now rejected with 403 for POST, GET, DELETE
    expect((await dispatch(postChunk(keys.mailboxId, wrongKeys.authToken, env1))).status).toBe(403)
    expect((await dispatch(getChunks(keys.mailboxId, wrongKeys.authToken))).status).toBe(403)
    expect((await dispatch(deleteMailbox(keys.mailboxId, wrongKeys.authToken))).status).toBe(403)

    // Inspect raw DO SQLite rows: ZERO plaintext, ZERO raw authToken, only SHA-256 hash
    const metaRows = db.prepare('SELECT key, value FROM meta').all() as Array<{
      key: string
      value: string
    }>
    const metaText = JSON.stringify(metaRows)
    expect(metaText).not.toContain(keys.authToken)
    expect(metaText).toContain(await sha256Hex(keys.authToken))

    const chunkRows = db.prepare('SELECT * FROM chunks').all()
    const chunkText = JSON.stringify(chunkRows)
    expect(chunkText).not.toContain(secretText)
    expect(chunkText).not.toContain(keys.authToken)
    expect(chunkText).not.toContain(keys.mailboxId)
  })

  it('deduplicates identical chunk uploads idempotently and rejects conflicting duplicates', async () => {
    const { dispatch } = createTestMailboxHarness()
    const keys = await deriveSyncKeys(generateMasterSecret())
    const deviceId = generateDeviceId()
    const env1 = await encryptChunk({
      encKey: keys.encKey,
      mailboxId: keys.mailboxId,
      deviceId,
      chunkSeq: 1,
      plaintext: new TextEncoder().encode('event batch 1'),
    })
    const env2 = await encryptChunk({
      encKey: keys.encKey,
      mailboxId: keys.mailboxId,
      deviceId,
      chunkSeq: 2,
      plaintext: new TextEncoder().encode('event batch 2'),
    })
    const env1Conflict = await encryptChunk({
      encKey: keys.encKey,
      mailboxId: keys.mailboxId,
      deviceId,
      chunkSeq: 1,
      plaintext: new TextEncoder().encode('different payload same seq'),
    })

    const first = await dispatch(postChunk(keys.mailboxId, keys.authToken, env1))
    expect(first.status).toBe(201)
    expect(await first.json()).toEqual({ cursor: 1, duplicate: false })

    // Advance mailbox to cursor 2 so replay proves latestCursor tracks mailbox tip
    const second = await dispatch(postChunk(keys.mailboxId, keys.authToken, env2))
    expect(second.status).toBe(201)
    expect(await second.json()).toEqual({ cursor: 2, duplicate: false })

    // Exact replay returns original cursor + latestCursor with 200 duplicate: true
    const replay = await dispatch(postChunk(keys.mailboxId, keys.authToken, env1))
    expect(replay.status).toBe(200)
    expect(await replay.json()).toEqual({ cursor: 1, duplicate: true, latestCursor: 2 })

    // Conflicting ciphertext for same (deviceId, chunkSeq) is rejected
    const conflict = await dispatch(postChunk(keys.mailboxId, keys.authToken, env1Conflict))
    expect(conflict.status).toBe(409)
  })

  it('supports ordered cursor pagination via ?after= and ?limit= and direct /v1 paths', async () => {
    const { dispatch } = createTestMailboxHarness()
    const keys = await deriveSyncKeys(generateMasterSecret())
    const devA = generateDeviceId()
    const devB = generateDeviceId()

    for (const [dev, seq, text] of [
      [devA, 1, 'a1'],
      [devB, 1, 'b1'],
      [devA, 2, 'a2'],
    ] as const) {
      const env = await encryptChunk({
        encKey: keys.encKey,
        mailboxId: keys.mailboxId,
        deviceId: dev,
        chunkSeq: seq,
        plaintext: new TextEncoder().encode(text),
      })
      const res = await dispatch(postChunk(keys.mailboxId, keys.authToken, env, ''))
      expect(res.status).toBe(201)
    }

    const page1 = await dispatch(getChunks(keys.mailboxId, keys.authToken, '?after=0&limit=2', ''))
    expect(page1.status).toBe(200)
    const body1 = (await page1.json()) as {
      chunks: Array<{
        cursor: number
        v: 1
        deviceId: string
        chunkSeq: number
        iv: string
        ciphertext: string
        codec: 'deflate-raw'
      }>
      cursor: number
      nextCursor: number
      hasMore: boolean
      deleted: boolean
    }
    expect(body1.chunks.map((c) => c.cursor)).toEqual([1, 2])
    expect(body1.cursor).toBe(3)
    expect(body1.nextCursor).toBe(2)
    expect(body1.hasMore).toBe(true)
    expect(body1.deleted).toBe(false)

    const page2 = await dispatch(getChunks(keys.mailboxId, keys.authToken, '?after=2&limit=2'))
    const body2 = (await page2.json()) as typeof body1
    expect(body2.chunks.map((c) => c.cursor)).toEqual([3])
    expect(body2.nextCursor).toBe(3)
    expect(body2.hasMore).toBe(false)

    const decrypted = await decryptChunk({
      encKey: keys.encKey,
      mailboxId: keys.mailboxId,
      envelope: body2.chunks[0]!,
    })
    expect(new TextDecoder().decode(decrypted)).toBe('a2')
  })

  it('enforces payload size cap, mailbox chunk/byte quotas, and rate limit', async () => {
    let nowMs = 1_000_000
    const { dispatch } = createTestMailboxHarness({
      now: () => nowMs,
      maxChunkBytes: 100,
      maxMailboxChunks: 2,
      maxMailboxBytes: 160,
      maxPostsPerMinute: 2,
    })
    const keys = await deriveSyncKeys(generateMasterSecret())
    const dev = generateDeviceId()

    // Oversized chunk -> 413
    const huge = {
      v: 1,
      deviceId: dev,
      chunkSeq: 1,
      iv: toBase64Url(new Uint8Array(12)),
      ciphertext: toBase64Url(new Uint8Array(120)),
      codec: 'deflate-raw',
    }
    expect((await dispatch(postChunk(keys.mailboxId, keys.authToken, huge))).status).toBe(413)

    // Two valid chunks allowed within rate window
    const small = (seq: number, byteLen = 60) => ({
      v: 1,
      deviceId: dev,
      chunkSeq: seq,
      iv: toBase64Url(new Uint8Array(12).fill(seq)),
      ciphertext: toBase64Url(new Uint8Array(byteLen).fill(seq)),
      codec: 'deflate-raw',
    })
    expect((await dispatch(postChunk(keys.mailboxId, keys.authToken, small(1)))).status).toBe(201)
    expect((await dispatch(postChunk(keys.mailboxId, keys.authToken, small(2)))).status).toBe(201)

    // 3rd POST in same minute -> 429 with Retry-After
    const limited = await dispatch(postChunk(keys.mailboxId, keys.authToken, small(3)))
    expect(limited.status).toBe(429)
    expect(limited.headers.get('Retry-After')).toBeTruthy()

    // Advance past window -> hits mailbox chunk quota (507)
    nowMs += 61_000
    expect((await dispatch(postChunk(keys.mailboxId, keys.authToken, small(3)))).status).toBe(507)
  })

  it('upgrades WebSocket via Sec-WebSocket-Protocol only, rejects ?token= query param, broadcasts cursor notices only, and clears + broadcasts deleted on DELETE', async () => {
    const { dispatch, db, sockets } = createTestMailboxHarness()
    const keys = await deriveSyncKeys(generateMasterSecret())
    const wrongKeys = await deriveSyncKeys(generateMasterSecret())
    const dev = generateDeviceId()

    // Non-upgrade WS request rejected
    expect(
      (
        await dispatch(
          wsConnect(keys.mailboxId, {
            subprotocol: `ppboard-sync-v1, auth.${keys.authToken}`,
            upgrade: false,
          }),
        )
      ).status,
    ).toBe(426)
    // Missing auth rejected
    expect((await dispatch(wsConnect(keys.mailboxId))).status).toBe(401)
    // Query-string ?token= fallback is rejected (never leak secrets in URLs/logs)
    expect((await dispatch(wsConnect(keys.mailboxId, { token: keys.authToken }))).status).toBe(401)

    // Connect valid WS using Sec-WebSocket-Protocol (only supported auth mechanism)
    const wsRes1 = await dispatch(
      wsConnect(keys.mailboxId, {
        subprotocol: `ppboard-sync-v1, auth.${keys.authToken}`,
      }),
    )
    expect(wsRes1.status).toBe(101)
    expect(wsRes1.headers.get('Sec-WebSocket-Protocol')).toBe('ppboard-sync-v1')

    // Connect second socket with wrong token before mailbox init (must NOT receive owner notices)
    const wsResWrong = await dispatch(
      wsConnect(keys.mailboxId, {
        subprotocol: `ppboard-sync-v1, auth.${wrongKeys.authToken}`,
      }),
    )
    expect(wsResWrong.status).toBe(101)

    const env = await encryptChunk({
      encKey: keys.encKey,
      mailboxId: keys.mailboxId,
      deviceId: dev,
      chunkSeq: 1,
      plaintext: new TextEncoder().encode('TOP_SECRET_WS_TEST'),
    })
    expect((await dispatch(postChunk(keys.mailboxId, keys.authToken, env))).status).toBe(201)

    // Authorized socket received lightweight cursor notice ONLY (no ciphertext)
    const authorized = sockets[0]!.server
    const unauthorized = sockets[1]!.server
    expect(authorized.sent).toEqual([JSON.stringify({ type: 'cursor', cursor: 1 })])
    expect(unauthorized.sent).toEqual([])

    // Wrong token cannot upgrade after mailbox is bound
    expect(
      (
        await dispatch(
          wsConnect(keys.mailboxId, {
            subprotocol: `ppboard-sync-v1, auth.${wrongKeys.authToken}`,
          }),
        )
      ).status,
    ).toBe(403)

    // DELETE clears all chunk rows, marks deleted, broadcasts { type: 'deleted' }, closes sockets
    const del = await dispatch(deleteMailbox(keys.mailboxId, keys.authToken))
    expect(del.status).toBe(200)
    expect(await del.json()).toEqual({ deleted: true })

    expect((db.prepare('SELECT COUNT(*) as n FROM chunks').get() as { n: number }).n).toBe(0)
    expect(authorized.sent).toEqual([
      JSON.stringify({ type: 'cursor', cursor: 1 }),
      JSON.stringify({ type: 'deleted' }),
    ])
    expect(authorized.closed).toBe(true)

    // Subsequent GET / POST / WS reflect 410 mailbox_deleted (prevents zombie resurrection)
    expect((await dispatch(getChunks(keys.mailboxId, keys.authToken))).status).toBe(410)
    expect((await dispatch(postChunk(keys.mailboxId, keys.authToken, env))).status).toBe(410)
    expect(
      (
        await dispatch(
          wsConnect(keys.mailboxId, {
            subprotocol: `ppboard-sync-v1, auth.${keys.authToken}`,
          }),
        )
      ).status,
    ).toBe(410)
  })

  it('rejects invalid mailbox IDs, malformed JSON/query params, and DELETE on empty mailbox', async () => {
    const { dispatch } = createTestMailboxHarness()
    const keys = await deriveSyncKeys(generateMasterSecret())

    expect((await dispatch(getChunks('short', keys.authToken))).status).toBe(400)
    expect((await dispatch(deleteMailbox(keys.mailboxId, keys.authToken))).status).toBe(404)

    const badJson = new Request(
      `https://ppboard.pages.dev/api/sync/v1/mailboxes/${keys.mailboxId}/chunks`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${keys.authToken}`,
          'Content-Type': 'application/json',
        },
        body: '{not-json',
      },
    )
    expect((await dispatch(badJson)).status).toBe(400)

    const validEnv = await encryptChunk({
      encKey: keys.encKey,
      mailboxId: keys.mailboxId,
      deviceId: generateDeviceId(),
      chunkSeq: 1,
      plaintext: new TextEncoder().encode('x'),
    })
    expect((await dispatch(postChunk(keys.mailboxId, keys.authToken, validEnv))).status).toBe(201)
    expect((await dispatch(getChunks(keys.mailboxId, keys.authToken, '?after=abc'))).status).toBe(400)
    expect((await dispatch(getChunks(keys.mailboxId, keys.authToken, '?limit=0'))).status).toBe(400)
  })
})

describe('Cloudflare Pages Function proxy (/api/sync/*)', () => {
  it('forwards HTTP and WebSocket upgrade requests via SYNC_RELAY Service Binding', async () => {
    const seen: Request[] = []
    const stubResponse = new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })

    const request = new Request('https://ppboard.pages.dev/api/sync/v1/health?probe=1', {
      method: 'GET',
      headers: { Authorization: 'Bearer tok123' },
    })
    const res = await pagesSyncProxy({
      request,
      env: {
        SYNC_RELAY: {
          fetch: async (req: Request) => {
            seen.push(req)
            return stubResponse
          },
        },
      },
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    expect(seen).toHaveLength(1)
    expect(new URL(seen[0]!.url).pathname).toBe('/api/sync/v1/health')
    expect(new URL(seen[0]!.url).search).toBe('?probe=1')
    expect(seen[0]!.headers.get('Authorization')).toBe('Bearer tok123')

    // Verify WebSocket upgrade request headers pass through untouched
    const wsSentinel = { status: 101, headers: new Headers({ 'Sec-WebSocket-Protocol': 'ppboard-sync-v1' }) } as Response
    const wsReq = new Request('https://ppboard.pages.dev/api/sync/v1/mailboxes/abcdefghijklmnop/ws', {
      method: 'GET',
      headers: {
        Upgrade: 'websocket',
        'Sec-WebSocket-Protocol': 'ppboard-sync-v1, auth.secret',
      },
    })
    const wsOut = await pagesSyncProxy({
      request: wsReq,
      env: {
        SYNC_RELAY: {
          fetch: async (req: Request) => {
            seen.push(req)
            return wsSentinel
          },
        },
      },
    })
    expect(wsOut.status).toBe(101)
    expect(seen[1]!.headers.get('Upgrade')).toBe('websocket')
    expect(seen[1]!.headers.get('Sec-WebSocket-Protocol')).toBe('ppboard-sync-v1, auth.secret')
  })

  it('returns 503 cleanly when SYNC_RELAY binding is absent', async () => {
    const res = await pagesSyncProxy({
      request: new Request('https://ppboard.pages.dev/api/sync/v1/health'),
      env: {},
    })
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'sync_relay_unconfigured' })
  })
})
