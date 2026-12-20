# Security Policy

## Scope & Architecture

PPBoard is a **static, single-user, local-first web app**. It has no backend server, user accounts, cloud database, cookies, or telemetry. All productivity data lives inside the user's browser profile (IndexedDB).

Key client-side security boundaries:

- **Content Security Policy & HTTP headers** (`public/_headers`): strict CSP (`default-src 'self'`, `object-src 'none'`, `frame-ancestors 'none'`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`).
- **Archive & import integrity** (`src/storage/zip.ts`, `src/storage/archive.ts`, `engine/router.mjs`): stored-only ZIP verification, entry-count caps, path-traversal rejection, CRC-32 + SHA-256 verification, SQLite `integrityCheck()`, and event-replay parity before replacing local data.
- **Markdown sanitization** (`src/markdown.ts`): no raw HTML rendering; links restricted to `http(s):` and `mailto:` without control characters.
- **Optional WebMCP relay** (`public/webmcp-relay/widget.js`): disabled by default; loopback-only hosts (`127.0.0.1`, `localhost`, `::1`); origin-checked `postMessage`. Destructive whole-database actions (`wipe`, `import`, `seal`) are human-only and never exposed to agents.
- **Optional Nightride FM radio**: makes no network request until the user explicitly presses Play.

## Reporting a Vulnerability

Please **do not** open a public issue for security vulnerabilities.

Instead, report vulnerabilities privately through **GitHub Security Advisories** on this repository (`Security` tab → `Report a vulnerability`), including:

1. A clear description of the issue and affected file/component.
2. Minimal reproduction steps or a proof of concept.
3. The browser and version tested.

You should receive an initial response within **7 days**. Because this project has no server-side infrastructure, fixes ship as commits and static rebuilds.
