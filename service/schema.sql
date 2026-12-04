-- Personal Productivity schema, version 1.
-- Applied on every service boot; every statement must be idempotent.

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  day TEXT NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  annotation TEXT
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
  day TEXT NOT NULL,
  start_min INTEGER NOT NULL,
  end_min INTEGER NOT NULL,
  title TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS blocks_day_start ON blocks (day, start_min);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', '1');
