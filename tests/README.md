# Engine tests (#18)

`engine.test.ts` drives the real `Engine` over `support/memory-journal.ts`, with
Node's real `navigator.locks` when available (and a per-name FIFO in-memory
fallback in `support/harness.ts` on Node 22 CI) and `BroadcastChannel`. What that
does and does not prove:

- **Proved:** the write path (lock, replay of `seq > localSeq`, seq assignment,
  apply, release, broadcast), atomic commits, the checkpoint rule, boot from
  checkpoint plus tail, corrupt-checkpoint recovery, the schema guard, and the
  `strict` / `relaxed` durability the engine asks the journal for.
- **Not proved here:** `engine/journal.ts` itself — the IndexedDB store, its
  `by_seq` unique index, and `IDBTransaction.durability`. Node has no
  IndexedDB, and ticket #18 may not add a fake-IndexedDB dependency. The
  in-memory journal enforces the same two rules (one atomic commit; a duplicate
  id or `seq` is a `ConstraintError`, never an overwrite), and the IndexedDB
  path is covered by the E2E ticket (#33) and by the spike in
  `spike/SPIKE-RESULTS.md`.
- The 10,000-event figure is therefore engine plus sql.js plus a stand-in
  journal. It is not an IndexedDB write benchmark; the spike measured that
  separately.

`support/memory-journal.ts` is test-only and is not part of the worker bundle.
