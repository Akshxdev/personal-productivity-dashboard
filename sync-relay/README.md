# PPBoard E2EE Sync Relay

Standalone, open-source, zero-knowledge relay Worker for PPBoard cross-device
sync. One isolated **SQLite-backed Durable Object** holds one opaque mailbox.
The relay never creates user accounts, never sees encryption keys, and never
stores plaintext schedule/note/habit events.

## Wire protocol

The Worker accepts both `/api/sync/v1/...` (when called through PPBoard's
same-origin Cloudflare Pages Function proxy at `functions/api/sync/[[path]].ts`)
and `/v1/...` (when self-hosted on a separate origin with
`VITE_SYNC_RELAY_URL`).

| Method & Path | Auth | Behavior |
|---|---|---|
| `GET /v1/health` | None | Returns `{ "ok": true }`. |
| `POST /v1/mailboxes/:mailboxId/chunks` | `Authorization: Bearer <authToken>` | Stores an encrypted chunk envelope (`{ v: 1, deviceId, chunkSeq, iv, ciphertext, codec: "deflate-raw" }`). First valid `POST` binds `SHA-256(authToken)` only. Idempotent on identical `(deviceId, chunkSeq)` (`200 { cursor, duplicate: true, latestCursor }`); rejects conflicting duplicate (`409`). Returns `201 { cursor, duplicate: false }` and broadcasts `{ type: "cursor", cursor }` to authorized WebSockets. |
| `GET /v1/mailboxes/:mailboxId/chunks?after=<cursor>&limit=<n>` | `Authorization: Bearer <authToken>` | Returns ordered encrypted chunks after `<cursor>`: `{ chunks, cursor, nextCursor, hasMore, deleted: false }`. Returns `410` after mailbox deletion. |
| `DELETE /v1/mailboxes/:mailboxId` | `Authorization: Bearer <authToken>` | Deletes all rows in `chunks`, marks mailbox deleted (`410` thereafter so offline devices cannot resurrect it), broadcasts `{ type: "deleted" }`, and closes connected WebSockets. |
| `GET /v1/mailboxes/:mailboxId/ws` | `Sec-WebSocket-Protocol: ppboard-sync-v1, auth.<authToken>` | Upgrades to a hibernatable WebSocket inside the mailbox Durable Object. Emits lightweight `{ type: "cursor", cursor }` / `{ type: "deleted" }` notices only — never ciphertext. Auto-replies `ping` -> `pong` without waking the DO. |

## Security invariants

- Clients derive three domain-separated values from a 256-bit Sync Key via
  HKDF-SHA256 (`engine/sync/crypto.ts`):
  - `encKey` (`ppboard-sync-v1/enc`): non-extractable AES-256-GCM key, never leaves the device.
  - `mailboxId` (`ppboard-sync-v1/room`): opaque 43-char base64url routing ID.
  - `authToken` (`ppboard-sync-v1/auth`): capability token; the relay stores only `SHA-256(authToken)` hex.
- Per-chunk payloads are compressed with `CompressionStream('deflate-raw')` and
  encrypted with AES-256-GCM using a deterministic 96-bit IV
  (`SHA-256(deviceId)[0..4] || uint64be(chunkSeq)`) and length-prefixed AAD bound
  to `{ mailboxId, deviceId, chunkSeq }`.
- WebSocket authentication uses `Sec-WebSocket-Protocol` exclusively so
  `authToken` never appears in URLs or HTTP access logs.
- Constant-time hex comparison protects `SHA-256(authToken)` verification.
- Pre-initialization `GET`, `DELETE`, and `WS` never claim an empty mailbox;
  each WebSocket stores its presented `authHash` in its hibernation attachment
  so broadcasts only reach sockets authenticated with the mailbox's token.

## Default quotas (per mailbox)

- Max ciphertext size per chunk: **256 KiB** (`413` above limit)
- Max stored chunks per mailbox: **5,000** (`507` above limit)
- Max stored ciphertext bytes per mailbox: **32 MiB** (`507` above limit)
- Max pull page size: **100** chunks (default `50`)
- Rate limit: **60** new chunk `POST`s per minute per mailbox (`429` + `Retry-After`)

## Verified Cloudflare free-tier quotas (checked Dec 2026)

Source: Cloudflare Workers & Durable Objects pricing/limits docs
(`developers.cloudflare.com/workers/platform/pricing/` and
`developers.cloudflare.com/durable-objects/platform/pricing/`).

- **Workers Free + Pages Functions (shared account pool):**
  - Requests: **100,000 / day** (reset 00:00 UTC; static Pages assets are free & unlimited)
  - CPU time: **10 ms / invocation**
- **SQLite-backed Durable Objects (Workers Free plan):**
  - Requests: **100,000 / day** (WebSocket incoming messages billed at **20:1 ratio**; outgoing messages and protocol pings/auto-response are free)
  - Compute duration: **13,000 GB-s / day** (hibernatable WebSockets sleep at 0 duration cost)
  - SQL rows read: **5,000,000 / day**
  - SQL rows written: **100,000 / day** (deletes & index updates count as rows written)
  - SQL stored data: **5 GB total** across account (**10 GB max per DO**)
  - Durable Object classes: up to **100** on Free plan
  - Legacy KV-backed DOs are not available on new Free namespaces — this Worker uses `new_sqlite_classes`.
- **Storage billing note:** Cloudflare enabled SQLite DO storage billing on Jan 7, 2026. On Workers Paid ($5/mo base), included allowances are 1M requests/mo, 400k GB-s/mo, 5 GB-mo storage (+$0.20/GB-mo), 25B rows read/mo (+$0.001/M), 50M rows written/mo (+$1.00/M).

Re-verify current limits in the Cloudflare dashboard before deploying.

## Self-hosting & deployment

Official PPBoard builds leave `VITE_SYNC_RELAY_URL` unset and communicate with
same-origin `/api/sync/*` via `functions/api/sync/[[path]].ts` bound to a
Service Binding named `SYNC_RELAY` (no CORS headers required; `connect-src 'self'`
covers both `https:` and `wss:` under CSP3).

To deploy your own relay Worker with the `cf` CLI, first initialize a
`package.json` in `sync-relay/`, run `cf migrate` to generate
`cloudflare.config.ts` (converting `[[migrations]] new_sqlite_classes` to an
`exports.durableObject({ storage: "sqlite" })` declaration and reviewing the
Durable Object binding), and then deploy:

```sh
cd sync-relay
cf deploy --mode dev          # deploys ppboard-sync-dev
cf deploy --mode production   # deploys ppboard-sync-relay
```

Bind it to your Pages project via `cf pages create` / `cf pages edit`:

```sh
cf pages edit <project-name> \
  --deployment-configs-production-services '{"SYNC_RELAY":{"service":"ppboard-sync-relay"}}' \
  --deployment-configs-preview-services '{"SYNC_RELAY":{"service":"ppboard-sync-dev"}}'
```

(`cf` v1.0.0 does not direct-upload legacy Pages static assets — connect Git
integration or deploy via the Pages upload API / Workers Assets.)

Or deploy on a separate origin and build PPBoard with:

```sh
VITE_SYNC_RELAY_URL=https://your-relay.example.org npm run build
```

(Add that origin to `connect-src` in `public/_headers` if hosting a custom
deployment.)
