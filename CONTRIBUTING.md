# Contributing to PPBoard

Thanks for your interest in PPBoard! Bug reports, documentation improvements, accessibility fixes, and focused pull requests are welcome. *(Before proposing a large new feature or runtime dependency, please open an issue first to align on scope.)*

## Non-Negotiable Constraints

1. **Local-only:** Zero telemetry, accounts, cloud databases, or post-load network requests (except explicit user actions like Nightride FM Play or opting into the loopback WebMCP relay).
2. **Data integrity first:** Events in IndexedDB are the source of truth; SQLite is a projection rebuilt by replay. Changes must only appear as saved after committing locally.
3. **Strict budgets:** Keep first paint under **300 ms p95** and the Dashboard entry bundle (`dashboard-*.js`) strictly under **300 kB gzipped** (`node scripts/check-bundle.mjs --strict`).
4. **Resilient offline & degraded boot:** Surfaces must render cached/honest states even if the data worker cannot start or storage is unavailable.
5. **Single token source:** Visual tokens live in `src/ui/tokens.css` (no hex literals in component stylesheets or TSX outside `tokens.css`).

## Local Setup

Requires **Node.js >= 22.5** and npm.

```bash
npm install
npm run dev
```

## Development Workflow

1. Branch from an up-to-date `main` (`feat/<slug>`, `fix/<slug>`, `docs/<slug>`, or `chore/<slug>`).
2. Read [`CODING_STANDARDS.md`](./CODING_STANDARDS.md) and [`GLOSSARY.md`](./GLOSSARY.md) before editing domain rules or UI copy.
3. Run checks before opening a PR:
   ```bash
   TZ=UTC npm run verify
   TZ=UTC npm run e2e:chromium -- --no-build
   ```
4. Keep commits focused and include tests covering empty, loading, error, and happy paths (plus keyboard/focus behavior for interactive UI).

## License

By contributing, you agree that your contributions will be licensed under the [MIT License](./LICENSE).
