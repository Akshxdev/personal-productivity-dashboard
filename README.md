<div align="center">
  <img src="public/favicon.svg" width="64" height="64" alt="PPBoard logo" />
  <h1>PPBoard</h1>
  <p><strong>Your quiet desk.</strong> A local-first, zero-backend personal productivity dashboard that runs entirely in your browser.</p>
  <p>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-e09f3e.svg" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/storage-IndexedDB%20%2B%20SQLite%20WASM-accfae.svg" alt="IndexedDB and SQLite WASM" />
    <img src="https://img.shields.io/badge/network-offline%20after%20first%20load-1a1c1a.svg" alt="Offline after first load" />
  </p>
</div>

---

PPBoard combines a time-blocked daily schedule, backlog, Markdown notes and ideas, daily habits, focus synth audio, and an append-only event log — with **no account, no cloud database, no telemetry, and no server required**.

Everything is committed locally to **IndexedDB** before the UI calls it saved, and projected into an in-browser **SQLite (sql.js WASM)** view inside a Web Worker. It opens offline, survives tabs and reloads, and stays usable even if the data worker cannot start.

## Features

- **Day, Week & Month views** — time-blocked timeline with drag/move/resize, live session timer, explicit off-days, urgent interruption handling, and keyboard-first navigation.
- **Backlog & Ideas (Cadence)** — unscheduled backlog rail, queue-ordered ideas with inline editing and slot scheduling, and multi-note Markdown days with a centered editor modal.
- **Habits** — standing daily commitments independent of time blocks, with streak tracking, clean/failed/off verdicts, monthly streak calendar, and read-only retired history.
- **Activity Log** — chronological append-only event record with hour grouping, category filters, and inline annotations.
- **Local-First Storage & Verified Backups** — export/restore verified `.zip` archives (`events.jsonl`, `state.sqlite`, `manifest.json` with SHA-256 hashes), daily folder auto-backup on Chromium desktop (keep last 14 dated files or overwrite `backup-latest.zip`), Day/Week `.ics` snapshots with real Save/Cancel detection, and double-confirmed data wipe.
- **Offline Focus Audio & Optional Nightride FM** — 5 built-in Web Audio synth presets (zero network requests); external stream stays completely idle until you press Play.
- **Optional Local AI Agent (WebMCP)** — disabled by default; when explicitly enabled, exposes domain tools over a loopback-only local relay (`127.0.0.1` / `localhost`). Destructive whole-database actions (`wipe`, `import`, `seal`) remain human-only.
- **Three Standalone Routes** — `/` (Landing), `/manual` (Interactive Manual with read-only sandboxes), and `/dashboard` (Workspace).

## Architecture

```
Browser UI (React 19 + @ui-sdk/react behavior primitives)
        │
        ▼
  Data Worker (Web Worker)
        ├── IndexedDB   ── append-only event log (source of truth) + fast checkpoint
        └── sql.js WASM ── queryable SQLite projection, rebuilt by replay
```

- **Local-only by design:** Static build outputs classic IIFE bundles (`dist/`) plus a hash-versioned service worker (`sw.js`) for full offline operation.
- **Strict budgets:** First paint under **300 ms p95** and Dashboard JS strictly under **300 kB gzipped** (`scripts/check-bundle.mjs --strict`).
- **Dual-driver domain core:** Shared domain rules live in `service/` and are verified against both `node:sqlite` and `sql.js`.
- **Architecture Decision Records:** Design trade-offs are documented in [`docs/adr/`](./docs/adr/).

## Tech Stack

| Layer | Technology |
| --- | --- |
| UI & Build | React 19, TypeScript, Vite |
| Interaction & A11y | [`@ui-sdk/core` & `@ui-sdk/react`](https://github.com/vercel-labs/ui) (behavior only; custom CSS tokens in `src/ui/tokens.css`) |
| Storage | IndexedDB append-only log + `sql.js` (SQLite WASM) in a Web Worker |
| Testing | Vitest (unit & dual-driver parity) + Playwright (Chromium, Firefox, WebKit) |
| Hosting | Any static host (configured for Cloudflare Pages via `public/_headers`) |

## Quick Start

**Prerequisites:** Node.js `>= 22.5` and npm.

```bash
git clone https://github.com/Akshxdev/personal-productivity-browser-dashboard.git
cd personal-productivity-browser-dashboard
npm install
npm run dev
```

Open:
- `http://localhost:5173/` — Landing page
- `http://localhost:5173/manual` — Interactive Manual
- `http://localhost:5173/dashboard` — Dashboard workspace

## Scripts & Verification

```bash
npm run verify           # Typecheck, rule checks, unit tests, dual-driver parity, build, strict bundle check
npm test                 # Vitest suites
npm run test:drivers     # Run service/ tests on both node:sqlite and sql.js
npm run e2e              # Build + Playwright gates across Chromium, Firefox, and WebKit
npm run e2e:chromium     # Chromium-only Playwright gates
npm run build            # Emit static site into dist/
node scripts/measure-page.mjs 20   # Measure first-paint timing against dist/dashboard.html
```

## Deploying to Cloudflare Pages

PPBoard ships as a pure static site with clean URLs (`/`, `/manual`, `/dashboard`) and security headers in [`public/_headers`](./public/_headers).

| Setting | Value |
| --- | --- |
| **Framework preset** | None |
| **Build command** | `npm run build` |
| **Build output directory** | `dist` |
| **Node version** | `22` (`NODE_VERSION=22`) |

After deploying, open DevTools → Network and confirm the response headers from `public/_headers` (`Content-Security-Policy`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin`) are present, and verify an offline reload works once `sw.js` activates.

## Privacy & Data Ownership

- **Zero backend, zero accounts, zero analytics.** Your schedule, notes, ideas, and habits stay in your browser's IndexedDB.
- **Clearing browser site data deletes your record.** Use the **Storage** drawer to create verified `.zip` backups or enable daily folder backups on Chromium desktop.
- **External connections:** Only the optional Nightride FM stream (when you press Play) and the optional loopback WebMCP relay (when you toggle AI agent access ON).

See [`SECURITY.md`](./SECURITY.md) for the full threat model and reporting instructions.

## Contributing

Bug reports and focused fixes are welcome — please read [`CONTRIBUTING.md`](./CONTRIBUTING.md) before opening a PR.

## Documentation

- [`DESIGN.md`](./DESIGN.md) — Visual tokens, layout planes, and typography rules
- [`GLOSSARY.md`](./GLOSSARY.md) — Domain vocabulary
- [`CODING_STANDARDS.md`](./CODING_STANDARDS.md) — Engineering and testing standards
- [`docs/adr/`](./docs/adr/) — Architecture decision records
- [`docs/performance.md`](./docs/performance.md) — First-paint and bundle size measurement log
- [`docs/icons-and-motion.md`](./docs/icons-and-motion.md) — Icon and motion guidelines

## License

Released under the [MIT License](./LICENSE) — Copyright © 2026 PPBoard.
