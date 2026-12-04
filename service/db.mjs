import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

export const DEFAULT_DB_PATH = fileURLToPath(new URL('./ppd.db', import.meta.url));

const SCHEMA_PATH = fileURLToPath(new URL('./schema.sql', import.meta.url));

/**
 * Open (or create) the SQLite database and apply the schema.
 * The schema is idempotent, so booting repeatedly is safe.
 *
 * @param {string} [filePath]
 * @returns {DatabaseSync}
 */
export function openDb(filePath = DEFAULT_DB_PATH) {
  if (filePath !== ':memory:') {
    mkdirSync(dirname(filePath), { recursive: true });
  }

  const db = new DatabaseSync(filePath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 2000;');
  db.exec(readFileSync(SCHEMA_PATH, 'utf8'));
  migrate(db);

  return db;
}

/**
 * @param {DatabaseSync} db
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
 * SQLite cannot add a column with IF NOT EXISTS; the column list is the guard.
 * Existing databases predate blocks.idea_id.
 *
 * @param {DatabaseSync} db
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
 * @param {DatabaseSync} db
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
 * The first ideas build stored the idea id in blocks.task_id. Move those links
 * into blocks.idea_id so task_id only ever means a task. The join against
 * ideas keeps a real task id from being mistaken for one; no tasks exist yet,
 * but the next ticket will create them.
 *
 * @param {DatabaseSync} db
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
 * @param {DatabaseSync} db
 */
function migrate(db) {
  addBlocksIdeaId(db);
  enforceIdeasStatusCheck(db);
  movePickedIdeaIds(db);
}

/**
 * @param {DatabaseSync} db
 * @returns {string | null}
 */
export function readSchemaVersion(db) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version');
  return row ? String(row.value) : null;
}

/**
 * @param {DatabaseSync} db
 */
export function closeDb(db) {
  try {
    db.close();
  } catch {
    // Already closed: closing twice is not an error worth reporting.
  }
}
