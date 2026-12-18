/**
 * The shape of the SQLite checkpoint. This is a VIEW: it is rebuilt by replaying
 * the event log, and can be thrown away and rebuilt at any time without losing
 * a fact (spec v2, "Storage").
 *
 * The projection tables below are the v1 shapes from `service/schema.sql`, kept
 * as far as they still apply, because the domain rules and their tests are
 * carried over. `events` is the v2 shape: `seq` orders the log, `ts` is UTC,
 * `payload` carries the local `dayKey`, and `schema` is the event-log schema.
 * The v1 `events` columns (`at`, `day`, `type`, `annotation`) are gone: the
 * first three are now `ts`, `payload.dayKey` and `kind`, and the annotation was
 * never written.
 *
 * Every statement is idempotent: a checkpoint is opened, never migrated in
 * place. A checkpoint whose `PRAGMA quick_check` fails is deleted and the view
 * is replayed from seq 0.
 */
export const VIEW_SCHEMA_VERSION = 4

export const VIEW_SCHEMA_SQL = `
-- The event log, mirrored into the view. This is the one table the engine
-- always writes: the record lives in IndexedDB, this is the replayed copy.
-- seq INTEGER PRIMARY KEY is the rowid, so replay order is seq order.
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY,
  id TEXT UNIQUE NOT NULL,
  ts TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  schema INTEGER NOT NULL
);

-- blocks is a PROJECTION of the event log, never an authored record.
CREATE TABLE IF NOT EXISTS blocks (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  idea_id TEXT,
  day TEXT NOT NULL,
  start_min INTEGER NOT NULL,
  end_min INTEGER NOT NULL,
  title TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS blocks_day_start ON blocks (day, start_min);

-- sessions is a PROJECTION of the event log. stopped_at NULL means open, which
-- is what makes a block current; at most one row may be open at a time.
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  block_id TEXT NOT NULL,
  day TEXT NOT NULL,
  started_at TEXT NOT NULL,
  stopped_at TEXT
);

CREATE INDEX IF NOT EXISTS sessions_day_start ON sessions (day, started_at);
CREATE INDEX IF NOT EXISTS sessions_block_open ON sessions (block_id, stopped_at);

-- A partial unique index on stopped_at would enforce nothing (NULLs are
-- distinct). Indexing the constant that open rows share does enforce it.
CREATE UNIQUE INDEX IF NOT EXISTS one_open_session
  ON sessions ((CASE WHEN stopped_at IS NULL THEN 1 END));

-- ideas is a PROJECTION of the event log. Dropping an idea keeps its row,
-- records why and when; nothing here is deleted. q_order is the queue position
-- (0 first), tags is a JSON array of short labels.
CREATE TABLE IF NOT EXISTS ideas (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('open', 'done', 'dropped')),
  action_taken TEXT NOT NULL DEFAULT '',
  q_order INTEGER NOT NULL DEFAULT 0,
  tags TEXT NOT NULL DEFAULT '[]',
  drop_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  dropped_at TEXT
);

CREATE INDEX IF NOT EXISTS ideas_status_created ON ideas (status, created_at);
CREATE INDEX IF NOT EXISTS ideas_queue ON ideas (q_order, id);

-- Independent markdown notes per day (ADR 0009, evolving ADR 0003).
CREATE TABLE IF NOT EXISTS notes (
  id TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  markdown TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS notes_day_created ON notes (day, created_at DESC);

-- Tick state for '- [ ]' lines, keyed per note and by the line's label, never
-- by its line number.
CREATE TABLE IF NOT EXISTS note_checks (
  note_id TEXT NOT NULL,
  check_key TEXT NOT NULL,
  checked INTEGER NOT NULL,
  PRIMARY KEY (note_id, check_key)
);

-- backlog_items is a PROJECTION of the event log. One block never enters the
-- backlog twice, and a resolved item keeps its row.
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

CREATE UNIQUE INDEX IF NOT EXISTS backlog_items_rescheduled_block
  ON backlog_items (rescheduled_block_id)
  WHERE rescheduled_block_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS backlog_items_status_entered
  ON backlog_items (status, entered_at);

-- urgent_queue is a PROJECTION of the event log: a queued block waits behind
-- the session that was running, and consuming is recorded, never deleted.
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

CREATE UNIQUE INDEX IF NOT EXISTS urgent_queue_block
  ON urgent_queue (block_id);

-- habits and habit_ticks are PROJECTIONS of the event log. A habit is retired,
-- never deleted; a tick is one row per (habit, day) and is never faked with a
-- zero-length block.
CREATE TABLE IF NOT EXISTS habits (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  sort_order INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  retired_at TEXT
);

CREATE INDEX IF NOT EXISTS habits_order ON habits (sort_order, id);

CREATE TABLE IF NOT EXISTS habit_ticks (
  habit_id TEXT NOT NULL,
  day TEXT NOT NULL,
  ticked_at TEXT NOT NULL,
  PRIMARY KEY (habit_id, day)
);

CREATE INDEX IF NOT EXISTS habit_ticks_day ON habit_ticks (day);

-- v1 stored the shape of its SQLite file here. v2 has two numbers: the shape of
-- this view (view_schema) and the event-log schema carried by every event
-- (SUPPORTED_SCHEMA in core/events.ts). They are kept apart on purpose: bumping
-- the event log must never look like a file migration.
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT INTO meta (key, value) VALUES ('view_schema', '${VIEW_SCHEMA_VERSION}')
  ON CONFLICT (key) DO UPDATE SET value = excluded.value;
`

/**
 * The tables and columns a usable checkpoint must carry. It mirrors
 * `VIEW_SCHEMA_SQL` statement for statement and exists so boot can refuse a
 * checkpoint that is missing a projection table or a column instead of
 * serving a view whose next query throws.
 *
 * `tests/view-shape.test.ts` asserts that every table created by the SQL above
 * is listed here, so the two cannot drift apart unnoticed.
 */
export const REQUIRED_VIEW_SHAPE: Readonly<Record<string, readonly string[]>> = {
  events: ['seq', 'id', 'ts', 'kind', 'payload', 'schema'],
  blocks: ['id', 'task_id', 'idea_id', 'day', 'start_min', 'end_min', 'title'],
  sessions: ['id', 'block_id', 'day', 'started_at', 'stopped_at'],
  ideas: [
    'id',
    'title',
    'body',
    'status',
    'action_taken',
    'q_order',
    'tags',
    'drop_reason',
    'created_at',
    'updated_at',
    'dropped_at',
  ],
  notes: ['id', 'day', 'title', 'markdown', 'created_at', 'updated_at'],
  note_checks: ['note_id', 'check_key', 'checked'],
  backlog_items: [
    'id',
    'block_id',
    'cause',
    'note',
    'status',
    'day',
    'start_min',
    'end_min',
    'title',
    'entered_at',
    'updated_at',
    'resolved_at',
    'rescheduled_block_id',
    'rescheduled_day',
    'late',
    'drop_reason',
  ],
  urgent_queue: [
    'id',
    'session_id',
    'block_id',
    'day',
    'title',
    'created_at',
    'consumed_at',
  ],
  habits: ['id', 'title', 'sort_order', 'created_at', 'retired_at'],
  habit_ticks: ['habit_id', 'day', 'ticked_at'],
  meta: ['key', 'value'],
}
