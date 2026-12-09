# Personal Productivity Browser Dashboard

A local-first web app for one person: a time-blocked schedule with a backlog,
notes and ideas, and an event log that records what actually happened.

## What it does

- **Day** — a time-blocked plan, the present moment, and the one running
  session.
- **Week and month** — the same plan read across seven days and a month, with
  the streak and the backlog in view.
- **Notes and ideas** — dated markdown notes and an unscheduled list.
- **Log** — the chronological event log, with a one-line annotation per event.
- **Habits** — a tick per day, independent of the plan.
- **Alerts** — in-page alerts while the page is open, plus an `.ics` snapshot
  for the calendar.

## Design constraints

- Runs entirely in the local browser. No hosting, no account, no telemetry, no
  backend server to start.
- Events live in IndexedDB and are the record; SQLite compiled to WASM is a
  view, rebuilt by replay in a data worker. Nothing leaves the device.
- The page opens in under 300 ms, and it must still open with no network and
  with the data worker unavailable.
- The product is a static site. There is no extension and no manifest.

## Stack

| Layer | Choice |
| --- | --- |
| Build | Vite, TypeScript, static output in `dist/` |
| View | React 19 |
| Behavior | [Vercel UI SDK](https://github.com/vercel-labs/ui) (`@ui-sdk/core`, `@ui-sdk/react`) — keyboard navigation, focus, selection, dismissal, popups, drag and drop, ARIA |
| Storage | Events in IndexedDB; SQLite (sql.js) in a data worker as the view |

The UI SDK supplies behavior only. It ships no styles, so the look of the page is
ours to design.

`service/` is the shared domain logic and the test harness, not a component of
the shipped app. `npm run dev` serves the page at `http://localhost:5173`; its
HTTP transport exists for the dev harness and the tests. `npm run build`
produces the static site.

## Conventions

Agent-facing conventions live in `AGENTS.md` and `docs/agents/`. Keep them
harness-neutral: they are read by more than one agent tool.

## License

Private and unlicensed. All rights reserved.
