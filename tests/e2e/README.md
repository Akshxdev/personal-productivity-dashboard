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

## Run it

```sh
npm run e2e
```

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
