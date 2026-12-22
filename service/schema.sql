-- Personal Productivity schema, version 9.
-- Applied on every service boot; every statement must be idempotent.

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  day TEXT NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  -- Unused. An annotation is its own `event_annotated` event (ADR 0001), not
  -- a column written on the row it describes: a row in this table is immutable
  -- once appended. The column is kept so older databases need no migration.
  annotation TEXT,
  -- Optional canonical HLC timestamp (ADR 0010). Nullable for legacy events
  -- and direct single-device service writes; replay sorts by COALESCE(hlc, at), id.
  hlc TEXT
);

CREATE INDEX IF NOT EXISTS events_day_at ON events (day, at);

-- blocks is a PROJECTION of the event log, never an authored record. Every
-- fact lives in `events` (ADR 0001); a row here is derived from those events
-- and the whole table may be dropped and rebuilt without losing anything.
-- Creating, moving or resizing a block appends an event; this table follows.
-- Do not write a block here as the source of truth.
CREATE TABLE IF NOT EXISTS blocks (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  -- The idea this block was picked from, if any. Separate from task_id on
  -- purpose: a task and an idea are different things, and the backlog will
  -- use task_id for tasks only. No foreign key: the projection can be rebuilt
  -- in either order.
  idea_id TEXT,
  day TEXT NOT NULL,
  start_min INTEGER NOT NULL,
  end_min INTEGER NOT NULL,
  title TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS blocks_day_start ON blocks (day, start_min);

-- sessions is a PROJECTION of the event log too (ADR 0001): session_started and
-- session_stopped are the facts, this row is the derived span. `day` is the day
-- the session began, so a session that crosses 05:00 stays on one day.
-- stopped_at NULL means the session is open, which is what makes a block
-- current. At most one row may be open at a time, and the database holds that
-- invariant, not the write path alone.
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  block_id TEXT NOT NULL,
  day TEXT NOT NULL,
  started_at TEXT NOT NULL,
  stopped_at TEXT
);

CREATE INDEX IF NOT EXISTS sessions_day_start ON sessions (day, started_at);
CREATE INDEX IF NOT EXISTS sessions_block_open ON sessions (block_id, stopped_at);

-- One open session. A partial unique index on `stopped_at` (WHERE stopped_at
-- IS NULL) is accepted by SQLite but enforces nothing: NULLs are distinct in a
-- unique index, so two open rows never collide. Indexing an expression that is
-- 1 while the session is open and NULL once it stopped does enforce it: every
-- open row shares one key, and stopped rows stay unconstrained.
CREATE UNIQUE INDEX IF NOT EXISTS one_open_session
  ON sessions ((CASE WHEN stopped_at IS NULL THEN 1 END));

-- ideas is also a PROJECTION of the event log, never an authored record. The
-- idea events are `idea_created`, `idea_edited`, `idea_status_changed`,
-- `idea_action_taken`, `idea_tags_changed`, `idea_reordered` and
-- `idea_picked`. Dropping an idea changes its status and records the reason
-- and `dropped_at`; no row is ever deleted here. `q_order` is the queue
-- position, 0 first; a reorder rewrites the whole order in one event.
CREATE TABLE IF NOT EXISTS ideas (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('open', 'done', 'dropped')),
  action_taken TEXT NOT NULL DEFAULT '',
  q_order INTEGER NOT NULL DEFAULT 0,
  -- A JSON array of short tags. Kept as text because a tag is a label, not a
  -- relation: it is always read with the idea it belongs to.
  tags TEXT NOT NULL DEFAULT '[]',
  drop_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  dropped_at TEXT
);

CREATE INDEX IF NOT EXISTS ideas_status_created ON ideas (status, created_at);

-- Independent markdown notes per calendar day (ADR 0009, evolving ADR 0003).
-- A note is a mutable record, not a projection: it is authored, updated in
-- place, and is not rebuilt from the event log. Creating, writing and deleting
-- a note append `note_created`, `note_written` and `note_deleted` events so
-- the facts stay in the record. Older v8 databases have notes keyed by `day`;
-- service/db.mjs migrates each such row to `id = day` and re-keys note_checks
-- from `day` to `note_id` on boot, preserving every note and tick.
CREATE TABLE IF NOT EXISTS notes (
  id TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  markdown TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS notes_day_created ON notes (day, created_at DESC);

-- Tick state for `- [ ]` lines, stored beside the markdown because markdown
-- cannot hold it (ADR 0003). A row is keyed by note and by a key derived from
-- the line's label, never by its line number: inserting a line above a ticked
-- box must not hand its tick to another line. A row whose line was edited away
-- is kept, not pruned, so undoing the edit brings the tick back; a tick is
-- never silently dropped by a text edit.
CREATE TABLE IF NOT EXISTS note_checks (
  note_id TEXT NOT NULL,
  check_key TEXT NOT NULL,
  checked INTEGER NOT NULL,
  PRIMARY KEY (note_id, check_key)
);

-- backlog_items is a PROJECTION of the event log, never an authored record.
-- A backlog item is a block that ended without reaching done, carrying the
-- cause that put it there and an optional note. The entry events are
-- `block_missed` and `block_interrupted`; the three verbs write
-- `block_rescheduled`, `block_completed` and `block_dropped`; a note writes
-- `backlog_note_written`. Nothing is ever deleted: a resolved item keeps its
-- row, its note and its reason, and rescheduling points it at a new block.
--
-- block_id is unique: one block never enters the backlog twice. A block an
-- item was rescheduled to reopens that same row instead of creating another.
-- No foreign keys: both projections are rebuilt from the log, in any order.
CREATE TABLE IF NOT EXISTS backlog_items (
  id TEXT PRIMARY KEY,
  block_id TEXT NOT NULL,
  cause TEXT NOT NULL CHECK (cause IN ('missed', 'interrupted')),
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('open', 'rescheduled', 'done', 'dropped')),
  day TEXT NOT NULL,
  start_min INTEGER NOT NULL,
  end_min INTEGER NOT NULL,
  title TEXT NOT NULL,
  entered_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  resolved_at TEXT,
  rescheduled_block_id TEXT,
  rescheduled_day TEXT,
  late INTEGER NOT NULL DEFAULT 0,
  drop_reason TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS backlog_items_block
  ON backlog_items (block_id);

-- One item may claim a rescheduled block. A partial unique index leaves every
-- un-rescheduled row (NULL) unconstrained, since NULLs are distinct.
CREATE UNIQUE INDEX IF NOT EXISTS backlog_items_rescheduled_block
  ON backlog_items (rescheduled_block_id)
  WHERE rescheduled_block_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS backlog_items_status_entered
  ON backlog_items (status, entered_at);

-- urgent_queue is a PROJECTION of the event log, never an authored record.
-- A queued urgent block waits behind the session that was running when the
-- person answered "keep running". `session_id` is the session it waits for;
-- `block_id` is the urgent block that exists on the day but is not current.
-- The facts are `urgent_queued` and `urgent_started`; consuming is recorded,
-- never deleted, so a consumed row keeps its block and its moment.
--
-- More than one item may wait behind the same session. When that session
-- ends, the oldest starts and the rest are consumed without starting, because
-- exactly one session may be open (ADR 0001).
CREATE TABLE IF NOT EXISTS urgent_queue (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  block_id TEXT NOT NULL,
  day TEXT NOT NULL,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  consumed_at TEXT
);

CREATE INDEX IF NOT EXISTS urgent_queue_session
  ON urgent_queue (session_id, consumed_at);

-- One queued block is queued once. A block is never listed twice.
CREATE UNIQUE INDEX IF NOT EXISTS urgent_queue_block
  ON urgent_queue (block_id);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- habits is a PROJECTION of the event log, like blocks and ideas. A habit is a
-- standing commitment a person ticks on a day; a tick is its own fact and is
-- never faked with a zero-length block. The events are `habit_created`,
-- `habit_renamed`, `habit_retired`, `habit_ticked` and `habit_unticked`.
--
-- Nothing is deleted here: retiring a habit keeps it and its ticks, because the
-- history is the point. `sort_order` is a display fact, not a fact about time.
CREATE TABLE IF NOT EXISTS habits (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  sort_order INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  retired_at TEXT
);

CREATE INDEX IF NOT EXISTS habits_order ON habits (sort_order, id);

-- habit_ticks is a PROJECTION of the event log too. One row per (habit, day):
-- the primary key is what makes a repeated tick harmless, so a double click has
-- one fact, not two. An untick is recorded as an event and removes its row; the
-- log keeps both, and the pair's absence is the state "not ticked".
CREATE TABLE IF NOT EXISTS habit_ticks (
  habit_id TEXT NOT NULL,
  day TEXT NOT NULL,
  ticked_at TEXT NOT NULL,
  PRIMARY KEY (habit_id, day)
);

CREATE INDEX IF NOT EXISTS habit_ticks_day ON habit_ticks (day);

INSERT INTO meta (key, value) VALUES ('schema_version', '9')
  ON CONFLICT (key) DO UPDATE SET value = excluded.value;
