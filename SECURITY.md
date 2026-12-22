# Security Policy

## Scope & Architecture

PPBoard is a **static, single-user, local-first web app** with **optional accountless E2EE sync & encrypted cloud backup** on Cloudflare Durable Objects (`sync-relay/`, self-hostable via `VITE_SYNC_RELAY_URL`). It has no user accounts, cookies, or telemetry. By default all productivity data stays inside the user's browser profile (IndexedDB) with zero network requests.

Key client-side security boundaries:

- **Content Security Policy & HTTP headers** (`public/_headers`): strict CSP (`default-src 'self'`, `object-src 'none'`, `frame-ancestors 'none'`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`).
- **Archive & import integrity** (`src/storage/zip.ts`, `src/storage/archive.ts`, `engine/router.mjs`): stored-only ZIP verification, entry-count caps, path-traversal rejection, CRC-32 + SHA-256 verification, SQLite `integrityCheck()`, and event-replay parity before replacing local data.
- **Markdown sanitization** (`src/markdown.ts`): no raw HTML rendering; links restricted to `http(s):` and `mailto:` without control characters.
- **Optional E2EE Sync relay** (`sync-relay/`, `engine/sync/`): disabled by default (zero network requests). Keys are derived locally via HKDF-SHA256 from a 256-bit Sync Key kept in `#sync=` fragments (stripped via `history.replaceState` immediately on load) or a 24-word recovery phrase. Chunks are compressed (`deflate-raw`) and AES-256-GCM encrypted client-side; the relay stores only `SHA-256(authToken)` and opaque ciphertext.
- **Optional WebMCP relay** (`public/webmcp-relay/widget.js`): disabled by default; loopback-only hosts (`127.0.0.1`, `localhost`, `::1`); origin-checked `postMessage`. Destructive whole-database actions (`wipe`, `import`, `seal`) are human-only and never exposed to agents.
- **Optional Nightride FM radio**: makes no network request until the user explicitly presses Play.

## Reporting a Vulnerability

Please **do not** open a public issue for security vulnerabilities.

Instead, report vulnerabilities privately through **GitHub Security Advisories** on this repository (`Security` tab → `Report a vulnerability`), including:

1. A clear description of the issue and affected file/component.
2. Minimal reproduction steps or a proof of concept.
3. The browser and version tested.

You should receive an initial response within **7 days**. Client fixes ship as commits and static rebuilds; optional relay fixes ship in `sync-relay/`.
