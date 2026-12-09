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

const SQL = await initSqlJs();

export const DRIVER_NAME = 'sqljs';

/** `node:sqlite` reports every failure with this code; so do we. */
const NODE_SQLITE_ERROR = 'ERR_SQLITE_ERROR';

/** SQLITE_ERROR: generic, and the fallback when sql.js throws a bare string. */
const SQLITE_ERROR = 1;

/**
 * Give a thrown thing the shape `node:sqlite` gives: an `Error` carrying
 * `code` and `errcode`. sql.js already attaches its symbolic code and the
 * extended result code, so the only work is picking them up — and turning the
 * handful of bare strings sql.js throws ("Statement closed") into Errors,
 * because the modules test `error instanceof Error`.
 *
 * The symbolic code is kept as `sqliteCode`; `code` is normalised to the Node
 * name so a caller can branch on one value whichever driver is running.
 *
 * @param {unknown} thrown
 * @returns {Error & { code: string, errcode: number, sqliteCode?: string }}
 */
function normalizeError(thrown) {
  const error = thrown instanceof Error ? thrown : new Error(String(thrown));
  const thrownCode = /** @type {{ code?: unknown, errcode?: unknown }} */ (error).code;
  const sqliteCode = typeof thrownCode === 'string' ? thrownCode : undefined;
  const errcode = /** @type {{ errcode?: unknown }} */ (error).errcode;
  const normalized = /** @type {Error & { code: string, errcode: number, sqliteCode?: string }} */ (
    error
  );
  normalized.code = NODE_SQLITE_ERROR;
  normalized.errcode = typeof errcode === 'number' ? errcode : SQLITE_ERROR;
  if (sqliteCode !== undefined) normalized.sqliteCode = sqliteCode;
  return normalized;
}

/** Statements that cannot write. Anything else is assumed to have written. */
const READ_ONLY_KEYWORDS = new Set(['select', 'pragma', 'explain', 'values']);

/**
 * A word that only appears in a write, for a script whose first keyword is a
 * read. `WITH ... INSERT` is already caught by its first keyword; this catches
 * a read keyword followed by writes, at the cost of an unnecessary export when
 * the word sits inside a string literal.
 */
const WRITE_HINT =
  /\b(insert|update|delete|replace|create|drop|alter|vacuum|reindex|attach|detach)\b/i;

/**
 * The first SQL keyword, skipping whitespace and comments.
 *
 * @param {string} sql
 * @returns {string} lower case, or '' for an empty script
 */
function firstKeyword(sql) {
  let index = 0;
  while (index < sql.length) {
    const rest = sql.slice(index);
    const space = /^\s+/.exec(rest);
    if (space) {
      index += space[0].length;
      continue;
    }
    if (rest.startsWith('--')) {
      const newline = rest.indexOf('\n');
      index = newline === -1 ? sql.length : index + newline + 1;
      continue;
    }
    if (rest.startsWith('/*')) {
      const close = rest.indexOf('*/');
      index = close === -1 ? sql.length : index + close + 2;
      continue;
    }
    break;
  }
  const word = /^[A-Za-z_]+/.exec(sql.slice(index));
  return word ? word[0].toLowerCase() : '';
}

/**
 * Whether running `sql` can have changed the database.
 *
 * @param {string} sql
 * @returns {boolean}
 */
function writes(sql) {
  const keyword = firstKeyword(sql);
  if (!READ_ONLY_KEYWORDS.has(keyword)) return true;
  return WRITE_HINT.test(sql);
}

/**
 * Bindings as sql.js wants them: an array, with `undefined` as NULL, which is
 * what `node:sqlite` does with it. sql.js throws on `undefined`.
 *
 * @param {unknown[]} args
 * @returns {(string | number | null | Uint8Array | boolean)[]}
 */
function bindings(args) {
  return /** @type {any} */ (args.map((value) => (value === undefined ? null : value)));
}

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
  /** One statement per distinct SQL text: the modules never free theirs. */
  #statements = new Map();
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
  }

  get driver() {
    return DRIVER_NAME;
  }

  /** How many statements are open right now. Reuse is what keeps this flat. */
  get statementCount() {
    return this.#statements.size;
  }

  /**
   * @param {string} script one or more statements
   */
  exec(script) {
    this.#assertOpen();
    const sql = String(script);
    try {
      this.#db.exec(sql);
    } catch (error) {
      throw normalizeError(error);
    }

    const keyword = firstKeyword(sql);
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
    if (writes(sql)) {
      this.#dirty = true;
      if (this.#depth === 0) this.#commit();
    }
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
    const text = String(sql);
    const statement = this.#statementFor(text);
    const driver = this;
    return {
      run: (...args) => driver.#run(text, statement, args),
      get: (...args) => driver.#get(statement, args),
      all: (...args) => driver.#all(statement, args),
      free: () => driver.#freeStatement(text, statement),
    };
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
    try {
      return this.#db.export();
    } catch (error) {
      throw normalizeError(error);
    }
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
    this.#statements.clear();
    try {
      this.#db.close();
    } catch {
      // Closing twice is not an error worth reporting.
    }
  }

  #assertOpen() {
    if (this.#closed) throw normalizeError(new Error('Database closed'));
  }

  /**
   * @param {string} text
   * @returns {import('sql.js').Statement}
   */
  #statementFor(text) {
    const cached = this.#statements.get(text);
    if (cached) return cached;
    let statement;
    try {
      statement = this.#db.prepare(text);
    } catch (error) {
      throw normalizeError(error);
    }
    this.#statements.set(text, statement);
    return statement;
  }

  /**
   * @param {string} text
   * @param {import('sql.js').Statement} statement
   */
  #freeStatement(text, statement) {
    this.#statements.delete(text);
    try {
      statement.free();
    } catch {
      // Already freed with the database.
    }
  }

  /**
   * `run` returns `{ changes }` from `sqlite3_changes`, the same number
   * `node:sqlite` reports: the rows the statement just inserted, updated or
   * deleted. Three rebuild loops read it to count what they replayed.
   *
   * @param {string} text
   * @param {import('sql.js').Statement} statement
   * @param {unknown[]} args
   * @returns {{ changes: number }}
   */
  #run(text, statement, args) {
    try {
      statement.bind(bindings(args));
      statement.step();
      statement.reset();
    } catch (error) {
      throw normalizeError(error);
    }
    const changes = this.#db.getRowsModified();
    if (writes(text)) {
      this.#dirty = true;
      if (this.#depth === 0) this.#commit();
    }
    return { changes };
  }

  /**
   * One row, or `undefined` when there is none — the two differences from
   * sql.js that used to bite: its `get()` does not step without parameters, and
   * reports "no row" as an empty array. The statement is reset afterwards so a
   * single-row read never leaves a cursor open on a table another statement is
   * about to write.
   *
   * @param {import('sql.js').Statement} statement
   * @param {unknown[]} args
   * @returns {Record<string, unknown> | undefined}
   */
  #get(statement, args) {
    try {
      statement.bind(bindings(args));
      if (!statement.step()) {
        statement.reset();
        return undefined;
      }
      const row = /** @type {Record<string, unknown>} */ (statement.getAsObject());
      statement.reset();
      return row;
    } catch (error) {
      throw normalizeError(error);
    }
  }

  /**
   * Every row as a plain object, `[]` when there are none.
   *
   * @param {import('sql.js').Statement} statement
   * @param {unknown[]} args
   * @returns {Record<string, unknown>[]}
   */
  #all(statement, args) {
    /** @type {Record<string, unknown>[]} */
    const rows = [];
    try {
      statement.bind(bindings(args));
      while (statement.step()) {
        rows.push(/** @type {Record<string, unknown>} */ (statement.getAsObject()));
      }
      statement.reset();
    } catch (error) {
      throw normalizeError(error);
    }
    return rows;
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
