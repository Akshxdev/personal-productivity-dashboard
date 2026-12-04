# Personal Productivity Browser Dashboard

A replacement for the browser's new tab page: a local-first dashboard for one person.

## What it does

- **Today** — todos, a scratchpad, project ideas and a research log, edited in place and saved locally.
- **Projects** — live status cards read from the local git repositories.
- **Time** — a calendar and a clock, designed for the way you actually use them.

## Design constraints

- Runs entirely on the local machine. No hosting, no account, no telemetry.
- Replaces the new tab with a browser extension (`chrome_url_overrides.newtab`).
  The browser's "Continue where you left off" startup setting stays untouched, so
  open tabs still come back.
- The new tab must open in under 300 ms, and it must still open when the local
  service is down.

## Stack

| Layer | Choice |
| --- | --- |
| Build | Vite, TypeScript |
| View | React |
| Behavior | [Vercel UI SDK](https://github.com/vercel-labs/ui) (`@ui-sdk/core`, `@ui-sdk/react`) — keyboard navigation, focus, selection, dismissal, popups, drag and drop, ARIA |
| Storage | SQLite, behind a small local service |
| Shell | Manifest V3 extension |

The UI SDK supplies behavior only. It ships no styles, so the look of the page is
ours to design.

## Status

Setup phase. The repository holds the tooling and the project conventions. No
application code yet.

## Conventions

Agent-facing conventions live in `AGENTS.md` and `docs/agents/`. Keep them
harness-neutral: they are read by more than one agent tool.

## License

Private and unlicensed. All rights reserved.
