# Browser gates

The four failures from spec v2, Testing item 2, run in a real browser against
the built page:

1. **Kill mid-write** — create a burst of Blocks through the Day grid, close the
   renderer while writes are still being acknowledged, reopen, and prove no
   acknowledged Event is missing and no `seq` is duplicated.
2. **Two tabs** — each tab creates five Blocks; both lists converge without a
   page reload, and IndexedDB holds one row per Event.
3. **Reload and a corrupt checkpoint** — three Blocks survive a reload, then the
   stored checkpoint is replaced with non-SQLite bytes and the view rebuilds
   from the log.
4. **Export → wipe → import** — a Block and a Habit are exported, the record is
   wiped, and the archive restores both.

`log.spec.ts` holds the Log drawer's own gates (#26), which a static render
cannot prove:

5. **The drawer follows the record** — a Block written while the drawer is open
   appears without reopening it; the filters hide rows and count them; a note
   is saved as its own row and the row it explains is unchanged; the controls
   measure at least 24×24; Escape closes the drawer and gives focus back to the
   button that opened it.
6. **A sealed past day opens** — the day control moves the drawer off today to
   a day that has been sealed, the sealed mark and its rows render, and a note
   can still be added to that day.
7. **The data store cannot be read** — a page that cannot start its data worker
   and has no local service says the log could not be read, offers Try again,
   and still closes on Escape.

## Additional ticket E2E specs

Alongside the numbered gates above, `tests/e2e/` holds the ticket-specific
browser proofs:

- `alignment.spec.ts` — ticket #53 header alignment, shared panel edges,
  headings and overflow at 1440×900 and 375×812.
- `backlog.spec.ts` — the backlog panel's Schedule/Defer/Dismiss verbs,
  keyboard path, focus return and refusal path against the data worker.
- `cadence.spec.ts` — the Cadence archive's note and idea capture lines,
  including the single-POST create-with-tag for ideas.
- `day-ui.spec.ts` — Day-view layout and contrast fixes: mini-calendar header
  tracks, 4.5:1 microtext contrast and the habits legend/streak row.
- `layout.spec.ts` — the frame at 923×836: left-rail scrolling, quick-start
  validation, accessible names and the running-session label.
- `notes.spec.ts` — the Day Note drawer: open, markdown formatting, save,
  committed-state preview and reload persistence (ticket #55).
- `off-day.spec.ts` — the explicit Off-day toggle, block-to-backlog confirm,
  day guard, Activity Log sentence, and month/week marks.
- `stitch-edge-cases.spec.ts` — drag/resize/Escape on the Day grid, drag to
  backlog, populated rails without scrollbars, habits modal and backlog detail.
- `urgent-backlog.spec.ts` — urgent interruption sent to the backlog: the
  interrupted row leaves the timeline, alerts and block count, and the backlog
  reschedule form defaults to a free non-overlapping slot (#101).

## Run it

```sh
npm run e2e
```

Always invoke the suite through the runner (`npm run e2e` or
`npm run e2e -- <spec> --no-build`), never raw `npx playwright test`: the
runner owns the build, the loopback server and `PPD_E2E_BASE_URL`.

The runner builds `dist/`, serves it on a free loopback port (no service on
`127.0.0.1:4317`), probes which Playwright engines can launch, and runs only
those. An engine that cannot launch is printed as skipped with its reason; it is
never reported as passed. A JSON report is written under `test-results/`.

To pin the engines:

```sh
PPD_E2E_ENGINES=chromium npm run e2e
PPD_E2E_ENGINES=firefox,webkit npm run e2e
```

`--no-build` reuses the current `dist/`.

`playwright.config.ts` sets `serviceWorkers: 'block'` so the service worker's precache cannot serve an unpatched `worker-*.js` at real wall-clock time, letting `freezeClock`'s worker route patch apply consistently across reloads and tabs in Firefox.

Freeze the clock in browser tests (`context.clock.install(...)`) rather than
reading real wall-clock `new Date()` for "today" slots; a test bound to the
wall clock is flaky around day boundaries.

## Engines

The suite is configured for Chromium, Firefox and WebKit. WebKit on Linux needs
the host libraries Playwright names in its own warning (`libevent`,
`libavif`, `libmanette`, `libgav1`, `libyuv`, `libhidapi`). If they are absent,
the runner reports `webkit: <missing library>` as skipped; install the system
packages or run `npx playwright install-deps webkit` to include it. This file
records what actually ran in the run's summary, not what was configured.

## Where the test reads its facts

- The app's own Day grid (`.block`) and Storage panel (`.storage-panel`).
- The data worker's own messages: `max-seq`, `count`, `checkpoint`, and the
  `ready` report that carries `recoveredFromCorruption`.
- IndexedDB's `ppd` database only for the two gates that are explicitly about
  the record's rows: one row per Event, unique `seq`, and the checkpoint value.

The test never guesses a count from the DOM when the worker can answer it.
