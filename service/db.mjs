import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_DB_PATH = fileURLToPath(new URL('./ppd.db', import.meta.url));

const SCHEMA_PATH = fileURLToPath(new URL('./schema.sql', import.meta.url));

/**
 * Which SQLite engine to run the service modules on.
 *
 * `node` is the default: the local service's own `node:sqlite`. `sqljs` is the
 * engine the browser runs, driven from Node here so the same modules are proven
 * against both. Only the chosen engine is loaded, so the service's boot does
 * not pay for the WASM, and a browser build of these modules never imports
 * `node:sqlite`.
 */
export const DRIVER = process.env.PPD_DRIVER === 'sqljs' ? 'sqljs' : 'node';

/** @type {typeof import('node:sqlite') | null} */
const nodeSqlite = DRIVER === 'node' ? await import('node:sqlite') : null;

/** @type {typeof import('./driver-sqljs.mjs') | null} */
const sqljs = DRIVER === 'sqljs' ? await import('./driver-sqljs.mjs') : null;

/**
 * The five methods every service module uses. `node:sqlite`'s `DatabaseSync`
 * fits it as it is; `service/driver-sqljs.mjs` implements it on sql.js.
 *
 * @typedef {object} ServiceDb
 * @property {(script: string) => unknown} exec
 * @property {(sql: string) => {
 *   run: (...args: unknown[]) => { changes: number },
 *   get: (...args: unknown[]) => any,
 *   all: (...args: unknown[]) => any[],
 * }} prepare
 * @property {() => void} close
 */

/**
 * Open (or create) the SQLite database and apply the schema.
 * The schema is idempotent, so booting repeatedly is safe.
 *
 * The path follows `PPD_DB` when the caller does not name one, so the driver
 * can be pointed at a fixture file with an environment variable alone.
 *
 * @param {string} [filePath]
 * @returns {ServiceDb}
 */
export function openDb(filePath = process.env.PPD_DB || DEFAULT_DB_PATH) {
  return DRIVER === 'sqljs' ? openSqlJsDb(filePath) : openNodeDb(filePath);
}

/**
 * `node:sqlite` on a real file, with WAL.
 *
 * @param {string} filePath
 * @returns {ServiceDb}
 */
function openNodeDb(filePath) {
  if (filePath !== ':memory:') {
    mkdirSync(dirname(filePath), { recursive: true });
  }

  const { DatabaseSync } = /** @type {typeof import('node:sqlite')} */ (nodeSqlite);
  const db = new DatabaseSync(filePath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 2000;');
  prepareLegacyNotes(db);
  db.exec(readFileSync(SCHEMA_PATH, 'utf8'));
  migrate(db);

  return db;
}

/**
 * sql.js in memory, with the file as the record.
 *
 * An existing file is opened from its bytes; a missing one starts empty and the
 * schema is applied. The bytes that came out of the engine are written back
 * after every write transaction and on close, so a reopen — the catch-up test,
 * the legacy-file test — sees exactly what the last commit agreed to.
 *
 * WAL is off on purpose: sql.js has no write-ahead log, and the journal mode of
 * the bytes it exports is the in-memory one. Nothing here is a concurrent
 * writer, so there is nothing to lose.
 *
 * @param {string} filePath
 * @returns {ServiceDb}
 */
function openSqlJsDb(filePath) {
  const driver = /** @type {typeof import('./driver-sqljs.mjs')} */ (sqljs);
  const inMemory = filePath === ':memory:';
  if (!inMemory) mkdirSync(dirname(filePath), { recursive: true });

  const existing = !inMemory && existsSync(filePath);
  const db = driver.openSqlJsDriver({
    bytes: existing ? new Uint8Array(readFileSync(filePath)) : null,
  });

  db.exec('PRAGMA foreign_keys = ON;');
  prepareLegacyNotes(db);
  db.exec(readFileSync(SCHEMA_PATH, 'utf8'));
  migrate(db);

  if (!inMemory) {
    db.setPersistence((bytes) => writeDatabase(filePath, bytes));
    // Applying the schema and the migrations is a real change to an existing
    // file and the creation of a new one; write it once, now.
    db.flush();
  }

  return db;
}

/**
 * Replace the database file with `bytes`.
 *
 * Written beside the file and renamed over it, so a crash mid-write leaves the
 * previous database rather than half of the new one.
 *
 * @param {string} filePath
 * @param {Uint8Array} bytes
 */
function writeDatabase(filePath, bytes) {
  const temporary = `${filePath}.writing`;
  writeFileSync(temporary, bytes);
  renameSync(temporary, filePath);
}

/**
 * @param {ServiceDb} db
 * @param {string} table
 * @param {string} column
 * @returns {boolean}
 */
function hasColumn(db, table, column) {
  // The table names here are constants, never user input.
  const rows = db.prepare(`PRAGMA table_info(${table})`).all();
  return rows.some((row) => String(row.name) === column);
}

/**
 * @param {ServiceDb} db
 * @param {string} table
 * @returns {boolean}
 */
function hasTable(db, table) {
  const row = db
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table);
  return row !== undefined && row !== null;
}

/**
 * ADR 0009: v8 keyed notes and note_checks by `day`. schema.sql creates the
 * v9 tables with `CREATE TABLE IF NOT EXISTS`, which cannot change an older
 * table, and its `notes_day_created` index needs the new columns. Rename the
 * legacy tables aside before schema.sql runs; migrate() then copies their rows
 * into the v9 tables inside one transaction. Renaming happens atomically, and
 * a interrupted migration leaves the legacy table for the next boot.
 *
 * @param {ServiceDb} db
 */
function prepareLegacyNotes(db) {
  const legacyNotes = hasTable(db, 'notes') && !hasColumn(db, 'notes', 'id');
  const legacyChecks = hasTable(db, 'note_checks') && !hasColumn(db, 'note_checks', 'note_id');
  if (!legacyNotes && !legacyChecks) return;

  db.exec('BEGIN IMMEDIATE');
  try {
    if (legacyNotes) {
      db.exec('ALTER TABLE notes RENAME TO notes_legacy_v8');
    }
    if (legacyChecks) {
      db.exec('ALTER TABLE note_checks RENAME TO note_checks_legacy_v8');
    }
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The transaction was already closed; the original error is the useful one.
    }
    throw error;
  }
}

/**
 * Copy the v8 notes and checkbox ticks into the v9 tables. Each old day-keyed
 * note keeps its old day as its new id (deterministic, and matching how a
 * replayed legacy `note_written` event rebuilds it), title '', created_at
 * equal to updated_at, and note_checks re-keyed from day to note_id. Runs in
 * one transaction and is safe to retry.
 *
 * @param {ServiceDb} db
 */
function migrateLegacyNotes(db) {
  const legacyNotes = hasTable(db, 'notes_legacy_v8');
  const legacyChecks = hasTable(db, 'note_checks_legacy_v8');
  if (!legacyNotes && !legacyChecks) return;

  db.exec('BEGIN IMMEDIATE');
  try {
    if (legacyNotes) {
      const rows = db
        .prepare('SELECT day, markdown, updated_at FROM notes_legacy_v8')
        .all();
      const insert = db.prepare(
        `INSERT OR IGNORE INTO notes (id, day, title, markdown, created_at, updated_at)
         VALUES (?, ?, '', ?, ?, ?)`,
      );
      for (const row of rows) {
        const day = String(row.day);
        const updatedAt = String(row.updated_at);
        insert.run(day, day, String(row.markdown), updatedAt, updatedAt);
      }
    }
    if (legacyChecks) {
      const rows = db
        .prepare('SELECT day, check_key, checked FROM note_checks_legacy_v8')
        .all();
      const insert = db.prepare(
        `INSERT INTO note_checks (note_id, check_key, checked)
         VALUES (?, ?, ?)
         ON CONFLICT (note_id, check_key) DO UPDATE SET checked = excluded.checked`,
      );
      for (const row of rows) {
        insert.run(String(row.day), String(row.check_key), Number(row.checked));
      }
    }
    if (legacyNotes) db.exec('DROP TABLE notes_legacy_v8');
    if (legacyChecks) db.exec('DROP TABLE note_checks_legacy_v8');
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The transaction was already closed; the original error is the useful one.
    }
    throw error;
  }
}

/**
 * SQLite cannot add a column with IF NOT EXISTS; the column list is the guard.
 * Existing databases predate blocks.idea_id.
 *
 * @param {ServiceDb} db
 */
function addBlocksIdeaId(db) {
  if (hasColumn(db, 'blocks', 'idea_id')) return;
  db.exec('ALTER TABLE blocks ADD COLUMN idea_id TEXT');
}

/**
 * The first version of the ideas projection had no CHECK on its status, so a
 * corrupt row could be read as an idea that reopened itself. Rebuild the table
 * with the constraint, preserving the rows. A row that violates the constraint
 * fails the migration and the boot reports it instead of hiding it.
 *
 * @param {ServiceDb} db
 */
function enforceIdeasStatusCheck(db) {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ideas'")
    .get();
  if (!row) return;
  if (/check\s*\(\s*status\s+in/i.test(String(row.sql))) return;

  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(
      `CREATE TABLE ideas_migrated (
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
       )`,
    );
    db.exec(
      `INSERT INTO ideas_migrated
         (id, title, body, status, action_taken, created_at, updated_at, dropped_at)
       SELECT id, title, body, status, action_taken, created_at, updated_at, dropped_at
         FROM ideas`,
    );
    db.exec('DROP TABLE ideas');
    db.exec('ALTER TABLE ideas_migrated RENAME TO ideas');
    db.exec(
      'CREATE INDEX IF NOT EXISTS ideas_status_created ON ideas (status, created_at)',
    );
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The transaction was already closed; the original error is the useful one.
    }
    throw error;
  }
}

/**
 * The queue position, tags and drop reason arrived after the first ideas
 * projection. SQLite cannot add a column with IF NOT EXISTS, so the column
 * list is the guard. The defaults are real values: an old row is Q1-or-later,
 * untagged and has no drop reason until the next event says otherwise.
 *
 * @param {ServiceDb} db
 */
function addIdeasQueueColumns(db) {
  if (!hasColumn(db, 'ideas', 'q_order')) {
    db.exec('ALTER TABLE ideas ADD COLUMN q_order INTEGER NOT NULL DEFAULT 0');
  }
  if (!hasColumn(db, 'ideas', 'tags')) {
    db.exec("ALTER TABLE ideas ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'");
  }
  if (!hasColumn(db, 'ideas', 'drop_reason')) {
    db.exec('ALTER TABLE ideas ADD COLUMN drop_reason TEXT');
  }
  db.exec('CREATE INDEX IF NOT EXISTS ideas_queue ON ideas (q_order, id)');
}

/**
 * Rows written before `q_order` existed all carry 0. Their creation order is
 * the order they were shown in, so give them distinct queue positions once.
 * A queue that already has distinct positions is left alone.
 *
 * @param {ServiceDb} db
 */
function backfillQueueOrder(db) {
  const row = db
    .prepare(
      'SELECT count(*) AS n, count(DISTINCT q_order) AS positions FROM ideas',
    )
    .get();
  if (!row || Number(row.n) <= 1 || Number(row.positions) > 1) return;

  const ids = db
    .prepare('SELECT id FROM ideas ORDER BY created_at, id')
    .all()
    .map((entry) => String(entry.id));
  const update = db.prepare('UPDATE ideas SET q_order = ? WHERE id = ?');
  ids.forEach((id, index) => update.run(index, id));
}

/**
 * The first ideas build stored the idea id in blocks.task_id. Move those links
 * into blocks.idea_id so task_id only ever means a task. The join against
 * ideas keeps a real task id from being mistaken for one; no tasks exist yet,
 * but the next ticket will create them.
 *
 * @param {ServiceDb} db
 */
function movePickedIdeaIds(db) {
  db.exec(
    `UPDATE blocks
        SET idea_id = task_id, task_id = NULL
      WHERE task_id IS NOT NULL
        AND idea_id IS NULL
        AND task_id IN (SELECT id FROM ideas)`,
  );
}

/**
 * Bring an older database up to the shape schema.sql describes. Each step is
 * guarded by the shape it needs, so this is safe to run on every boot and a
 * migration that failed is attempted again next boot.
 *
 * @param {ServiceDb} db
 */
function addEventsHlc(db) {
  if (hasColumn(db, 'events', 'hlc')) return;
  db.exec('ALTER TABLE events ADD COLUMN hlc TEXT');
}

function migrate(db) {
  addEventsHlc(db);
  addBlocksIdeaId(db);
  enforceIdeasStatusCheck(db);
  addIdeasQueueColumns(db);
  backfillQueueOrder(db);
  movePickedIdeaIds(db);
  migrateLegacyNotes(db);
}

/**
 * @param {ServiceDb} db
 * @returns {string | null}
 */
export function readSchemaVersion(db) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version');
  return row ? String(row.value) : null;
}

/**
 * @param {ServiceDb} db
 */
export function closeDb(db) {
  try {
    db.close();
  } catch {
    // Already closed: closing twice is not an error worth reporting.
  }
}
