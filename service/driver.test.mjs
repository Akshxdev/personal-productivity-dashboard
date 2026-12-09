import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DRIVER, closeDb, openDb } from './db.mjs';
import { openSqlJsDriver } from './driver-sqljs.mjs';

/**
 * The transport itself, tested through the same five methods the service
 * modules use. Every test runs on both drivers, because the point of the driver
 * is that nothing above it knows which one is running.
 *
 * The shapes pinned here are the ones a module already depends on: `run`
 * answers `{ changes }`, `get` answers one row or `undefined`, `all` answers an
 * array, a failure is an `Error` carrying `code` and `errcode`, and a committed
 * write is in the file a reopen reads.
 */

const AT = '2026-12-04T09:00:00.000Z';

/** @type {string | undefined} */
let dir;

afterEach(async () => {
  if (dir) {
    await rm(dir, { recursive: true, force: true });
    dir = undefined;
  }
});

async function tempPath() {
  dir = await mkdtemp(join(tmpdir(), 'ppd-driver-'));
  return join(dir, 'test.db');
}

/**
 * @param {import('./db.mjs').ServiceDb} db
 */
function insertEvent(db) {
  return db.prepare(
    'INSERT INTO events (id, at, day, type, payload) VALUES (?, ?, ?, ?, ?)',
  );
}

describe('the driver in use', () => {
  it('is the one the environment names, and is loaded at all', () => {
    expect(DRIVER).toBe(process.env.PPD_DRIVER ?? 'node');
    const db = openDb(':memory:');
    try {
      expect(db.prepare('SELECT COUNT(*) AS n FROM events').get().n).toBe(0);
    } finally {
      closeDb(db);
    }
  });
});

describe('run answers the changes a rebuild loop reads', () => {
  it('counts an insert, and a write that matched nothing', () => {
    const db = openDb(':memory:');
    try {
      const insert = insertEvent(db);
      expect(Number(insert.run('one', AT, '2026-12-04', 'event_annotated', '{}').changes)).toBe(1);

      const update = db.prepare('UPDATE events SET type = ? WHERE id = ?');
      expect(Number(update.run('event_annotated', 'missing').changes)).toBe(0);
      expect(Number(update.run('event_annotated', 'one').changes)).toBe(1);
    } finally {
      closeDb(db);
    }
  });
});

describe('get answers one row or undefined', () => {
  it('steps even when there is nothing to bind', () => {
    const db = openDb(':memory:');
    try {
      // sql.js does not step a statement that was given no parameters, so an
      // unbound `get()` would answer `[]` — a row with no columns, once turned
      // into an object. The transport must not have that hole.
      expect(db.prepare('SELECT COUNT(*) AS n FROM events').get().n).toBe(0);
    } finally {
      closeDb(db);
    }
  });

  it('answers undefined for no row, and rebinds on the same statement', () => {
    const db = openDb(':memory:');
    try {
      insertEvent(db).run('one', AT, '2026-12-04', 'event_annotated', '{}');
      const find = db.prepare('SELECT id FROM events WHERE id = ?');

      expect(find.get('one')).toEqual({ id: 'one' });
      expect(find.get('missing')).toBeUndefined();
      // A prepared statement that cached its bindings would answer `one` here.
      expect(find.get('missing')).toBeUndefined();
      expect(find.get('one')).toEqual({ id: 'one' });
    } finally {
      closeDb(db);
    }
  });
});

describe('all answers every row', () => {
  it('returns an array, empty when nothing matches', () => {
    const db = openDb(':memory:');
    try {
      insertEvent(db).run('one', AT, '2026-12-04', 'event_annotated', '{}');
      insertEvent(db).run('two', AT, '2026-12-04', 'event_annotated', '{}');

      expect(db.prepare('SELECT id FROM events ORDER BY id').all()).toEqual([
        { id: 'one' },
        { id: 'two' },
      ]);
      expect(db.prepare('SELECT id FROM events WHERE id = ?').all('missing')).toEqual([]);
      // The schema check in db.mjs reads a PRAGMA this way.
      const columns = db.prepare('PRAGMA table_info(blocks)').all().map((row) => String(row.name));
      expect(columns).toContain('idea_id');
    } finally {
      closeDb(db);
    }
  });
});

describe('statement lifecycle', () => {
  it('prepares one statement per SQL text, however many times a loop asks', () => {
    const driver = openSqlJsDriver();
    try {
      driver.exec('CREATE TABLE t (id TEXT PRIMARY KEY, n INTEGER)');
      for (let index = 0; index < 500; index += 1) {
        driver.prepare('INSERT INTO t VALUES (?, ?)').run(`row-${index}`, index);
      }
      expect(driver.statementCount).toBe(1);

      driver.prepare('SELECT n FROM t WHERE id = ?').get('row-1');
      expect(driver.statementCount).toBe(2);
      expect(driver.prepare('SELECT COUNT(*) AS n FROM t').get().n).toBe(500);
    } finally {
      driver.close();
    }
  });

  it('frees what it prepared on close, and refuses work afterwards', () => {
    const driver = openSqlJsDriver();
    driver.exec('CREATE TABLE t (id TEXT PRIMARY KEY)');
    driver.prepare('INSERT INTO t VALUES (?)').run('one');
    driver.close();

    expect(() => driver.prepare('SELECT id FROM t')).toThrow(/closed/i);
  });
});

describe('a committed write is in the file a reopen reads', () => {
  it('sees it from another handle before this one closes', async () => {
    const path = await tempPath();
    const first = openDb(path);
    try {
      first.exec('BEGIN IMMEDIATE');
      insertEvent(first).run('one', AT, '2026-12-04', 'event_annotated', '{}');
      first.exec('COMMIT');

      const second = openDb(path);
      try {
        expect(second.prepare('SELECT COUNT(*) AS n FROM events').get().n).toBe(1);
      } finally {
        closeDb(second);
      }
    } finally {
      closeDb(first);
    }
  });

  it('keeps it across a close and a reopen', async () => {
    const path = await tempPath();
    const first = openDb(path);
    try {
      insertEvent(first).run('one', AT, '2026-12-04', 'event_annotated', '{}');
    } finally {
      closeDb(first);
    }

    const reopened = openDb(path);
    try {
      expect(reopened.prepare('SELECT id FROM events').get()).toEqual({ id: 'one' });
    } finally {
      closeDb(reopened);
    }
  });

  it('writes nothing from a rolled-back transaction', async () => {
    const path = await tempPath();
    const first = openDb(path);
    try {
      first.exec('BEGIN IMMEDIATE');
      insertEvent(first).run('gone', AT, '2026-12-04', 'event_annotated', '{}');
      first.exec('ROLLBACK');
    } finally {
      closeDb(first);
    }

    const reopened = openDb(path);
    try {
      expect(reopened.prepare('SELECT COUNT(*) AS n FROM events').get().n).toBe(0);
    } finally {
      closeDb(reopened);
    }
  });
});

describe('a refusal is an Error with code and errcode', () => {
  it('reports a unique violation the way node:sqlite does', () => {
    const db = openDb(':memory:');
    try {
      insertEvent(db).run('dup', AT, '2026-12-04', 'event_annotated', '{}');
      /** @type {unknown} */
      let refusal;
      try {
        insertEvent(db).run('dup', AT, '2026-12-04', 'event_annotated', '{}');
      } catch (error) {
        refusal = error;
      }

      expect(refusal).toBeInstanceOf(Error);
      const error = /** @type {Error & { code: string, errcode: number }} */ (refusal);
      expect(error.code).toBe('ERR_SQLITE_ERROR');
      expect(typeof error.errcode).toBe('number');
      // sessions.mjs and backlog.mjs read this sentence to name the refusal.
      expect(error.message).toMatch(/UNIQUE constraint failed/i);
    } finally {
      closeDb(db);
    }
  });
});
