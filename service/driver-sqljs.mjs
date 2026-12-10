/**
 * A sql.js transport for the service modules.
 *
 * `service/*.mjs` speak to SQLite through five methods: `exec`, `prepare`, and
 * the prepared statement's `run`, `get` and `all`. This file supplies them from
 * sql.js, so the same rules — the modules are unchanged — run on the browser's
 * WASM engine as well as on `node:sqlite`.
 *
 * Positional bindings only. Nothing here knows about the schema, the domain or
 * the filesystem: a caller hands over bytes and, if it wants a file, a function
 * that writes them back.
 */
import initSqlJs from 'sql.js';
import {
  SqlJsStatements,
  normalizeError,
} from './sqljs-statements.mjs';

const SQL = await initSqlJs();

export const DRIVER_NAME = 'sqljs';

/**
 * A `node:sqlite`-shaped handle over a sql.js database.
 *
 * In memory only. `setPersistence(fn)` connects it to a file: `fn` is called
 * with the exported bytes after a write transaction commits, after a write
 * outside a transaction, and on close. That is the moment a reopen can see it.
 */
export class SqlJsDb {
  /** @type {import('sql.js').Database} */
  #db;
  /** The statement cache, error normalising and reset-on-throw, shared. */
  #statements;
  /** Transaction nesting, counted from `exec('BEGIN ...')`. */
  #depth = 0;
  /** A change has been made that the file has not seen yet. */
  #dirty = false;
  #closed = false;
  /** @type {null | ((bytes: Uint8Array) => void)} */
  #persist = null;

  /**
   * @param {Uint8Array | null} [bytes] an existing database file, or nothing
   */
  constructor(bytes = null) {
    try {
      this.#db = bytes ? new SQL.Database(bytes) : new SQL.Database();
    } catch (error) {
      throw normalizeError(error);
    }
    this.#statements = new SqlJsStatements(this.#db, {
      afterScript: (keyword, wrote) => this.#afterScript(keyword, wrote),
      afterRun: (wrote) => this.#afterRun(wrote),
    });
  }

  get driver() {
    return DRIVER_NAME;
  }

  /** How many statements are open right now. Reuse is what keeps this flat. */
  get statementCount() {
    return this.#statements.statementCount;
  }

  /**
   * @param {string} script one or more statements
   */
  exec(script) {
    this.#assertOpen();
    this.#statements.exec(script);
  }

  /**
   * Prepare — or reuse — one statement. The returned object is the five-method
   * surface the modules use; `free` is available for a caller that wants it
   * back immediately.
   *
   * @param {string} sql
   * @returns {{
   *   run: (...args: unknown[]) => { changes: number },
   *   get: (...args: unknown[]) => Record<string, unknown> | undefined,
   *   all: (...args: unknown[]) => Record<string, unknown>[],
   *   free: () => void,
   * }}
   */
  prepare(sql) {
    this.#assertOpen();
    return this.#statements.prepare(sql);
  }

  /**
   * Connect the database to a file. The callback receives the exported bytes
   * and is responsible for writing them. If it throws, the caller sees it: a
   * write that could not be saved must not be reported as saved.
   *
   * @param {(bytes: Uint8Array) => void} persist
   */
  setPersistence(persist) {
    this.#persist = persist;
  }

  /** The whole database as bytes, in the format `new SQL.Database(bytes)` reads. */
  export() {
    this.#assertOpen();
    return this.#statements.export();
  }

  /** Write the file now if anything has changed since the last write. */
  flush() {
    if (this.#closed) return;
    if (!this.#persist) return;
    if (!this.#dirty) return;
    this.#commit();
  }

  close() {
    if (this.#closed) return;
    // A transaction still open when the handle dies is a transaction that never
    // committed, on this driver and on `node:sqlite` alike: end it first, so the
    // bytes written are the bytes that were agreed to.
    if (this.#depth > 0) {
      try {
        this.#db.exec('ROLLBACK');
      } catch {
        // Already closed by SQLite; the state to save is the one on disk.
      }
      this.#depth = 0;
      this.#dirty = false;
    }
    this.flush();
    this.#closed = true;
    this.#statements.close();
  }

  #assertOpen() {
    if (this.#closed) throw normalizeError(new Error('Database closed'));
  }

  /**
   * The depth and commit bookkeeping a script needs: `BEGIN` opens a
   * transaction, `COMMIT` ends it, and a write outside one is durable at once.
   *
   * @param {string} keyword
   * @param {boolean} wrote
   */
  #afterScript(keyword, wrote) {
    if (keyword === 'begin' || keyword === 'savepoint') {
      this.#depth += 1;
      return;
    }
    if (keyword === 'commit' || keyword === 'end') {
      this.#depth = Math.max(0, this.#depth - 1);
      if (this.#depth === 0) this.#commit();
      return;
    }
    if (keyword === 'rollback' || keyword === 'release') {
      this.#depth = Math.max(0, this.#depth - 1);
      if (this.#depth === 0) this.#dirty = false;
      return;
    }
    if (wrote) {
      this.#dirty = true;
      if (this.#depth === 0) this.#commit();
    }
  }

  /**
   * A `run` outside a transaction is a change the file has to see now.
   *
   * @param {boolean} wrote
   */
  #afterRun(wrote) {
    if (!wrote) return;
    this.#dirty = true;
    if (this.#depth === 0) this.#commit();
  }

  /**
   * Export and hand the bytes to the file, if there is one. Before a file is
   * attached the change stays dirty instead of being forgotten, so the opening
   * schema and migrations are written by the first `flush()` or `close()`.
   */
  #commit() {
    if (!this.#persist) return;
    this.#dirty = false;
    this.#persist(this.export());
  }
}

/**
 * @param {{ bytes?: Uint8Array | null }} [options]
 * @returns {SqlJsDb}
 */
export function openSqlJsDriver(options = {}) {
  return new SqlJsDb(options.bytes ?? null);
}
