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
function migrate(db) {
  addBlocksIdeaId(db);
  enforceIdeasStatusCheck(db);
  movePickedIdeaIds(db);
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
