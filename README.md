<div align="center">
  <img src="public/favicon.svg" width="64" height="64" alt="PPBoard logo" />
  <h1>PPBoard</h1>
  <p>A quiet, local-first productivity dashboard that runs entirely in your browser.</p>
  <p><strong><a href="https://personal-productivity-dashboard-ahd.pages.dev">Try it live →</a></strong></p>
  <p>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-e09f3e.svg" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/offline-capable-accfae.svg" alt="Offline capable" />
    <img src="https://img.shields.io/badge/backend-none-1a1c1a.svg" alt="No backend" />
    <img src="https://img.shields.io/badge/AI--native-WebMCP-6b736b.svg" alt="Optional WebMCP support" />
  </p>
</div>

---

Time-blocked planning, backlog, Markdown notes, ideas, daily habits, and an append-only activity log — with **no account, no cloud, and no tracking**. Your data stays in your browser's IndexedDB, works offline after the first load, and offers optional AI-native support via WebMCP.

## Features

- **Day, Week & Month views** — time-blocked schedule with drag/resize, live timer, off-days, and urgent interruptions.
- **Backlog & Cadence** — unscheduled backlog, queue-ordered ideas, and multiple Markdown notes per day.
- **Habits** — daily ticks with streaks, clean/failed/off verdicts, monthly calendar, and retired history.
- **Activity Log** — chronological event record with filters and inline notes.
- **Backups & Portability** — verified `.zip` export/restore, daily folder auto-backup on Chromium desktop (history or single-file overwrite), `.ics` snapshots, and double-confirmed wipe.
- **Built-in Focus Audio** — 5 offline synth presets plus optional Nightride FM (idle until you press Play).
- **Optional Local AI Agent (WebMCP)** — off by default; loopback-only when enabled, with destructive whole-data actions kept human-only.

## How It Works

```
UI (React 19 + @ui-sdk/react)
  └─ Web Worker
       ├─ IndexedDB (event log — source of truth)
       └─ SQLite WASM / sql.js (fast queryable view)
```

## Quick Start

**Live app:** [personal-productivity-dashboard-ahd.pages.dev](https://personal-productivity-dashboard-ahd.pages.dev)

Or run locally (**Node.js >= 22.5**):

```bash
git clone https://github.com/Akshxdev/personal-productivity-dashboard.git
cd personal-productivity-dashboard
npm install
npm run dev
```

Open `http://localhost:5173` — `/` (Landing), `/manual` (Interactive Manual), and `/dashboard` (Workspace).

## Scripts

```bash
npm run dev       # Start local dev server
npm run build     # Build static site to dist/
npm run verify    # Typecheck, tests, build, and bundle check
npm run e2e       # Playwright tests (Chromium, Firefox, WebKit)
```

## Privacy

- Nothing leaves your device. Clearing browser site data deletes everything — use **Storage** to back up regularly.
- See [`SECURITY.md`](./SECURITY.md) to report vulnerabilities and [`CONTRIBUTING.md`](./CONTRIBUTING.md) before opening a PR.

## License

[MIT](./LICENSE) © 2026 PPBoard
