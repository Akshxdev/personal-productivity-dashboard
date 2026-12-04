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

  return db;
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
