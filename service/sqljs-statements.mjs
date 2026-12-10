/**
 * The statement layer over one sql.js database, shared by the service's sql.js
 * driver (`service/driver-sqljs.mjs`) and the worker's router
 * (`engine/router.mjs`).
 *
 * `service/*.mjs` speak to SQLite through five methods: `exec`, `prepare`, and
 * the prepared statement's `run`, `get` and `all`. This file supplies them from
 * sql.js, so the same rules run on the browser's WASM engine as well as on
 * `node:sqlite`.
 *
 * Why it is one file and not two: the v1 modules never free a statement, so a
 * `prepare()` that allocates a fresh WASM statement on every call leaks until
 * the database is closed. Caching one statement per distinct SQL text, resetting
 * the cursor on every path — including a throw — and normalising a thrown value
 * into the `code`/`errcode` shape `node:sqlite` uses are one rule. A second copy
 * drifts from the first, and the drift is invisible until a page has been open
 * for an hour. Both callers therefore build this wrapper; nothing here knows
 * about the schema, the domain, transactions or the filesystem.
 *
 * The sql.js module itself is *not* imported here: a caller hands over the
 * `Database` it already opened. That keeps one wasm instance per bundle, which
 * is what lets the worker resolve its URL.
 */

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
export function normalizeError(thrown) {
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
export function firstKeyword(sql) {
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
export function writes(sql) {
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
 * A `node:sqlite`-shaped statement surface over one sql.js `Database`.
 *
 * One statement per distinct SQL text is kept and reused; `free()` lets a
 * caller hand one back before the database is closed. Every path resets the
 * cursor, including a throw, so a failed read cannot leave a row lock that the
 * next write waits on.
 *
 * ## Hooks
 *
 * The driver attaches a file to the database, so it needs to know when a change
 * happened. Both hooks run only after the statement succeeded:
 *
 * - `afterScript(keyword, wrote)` — once per `exec`, with the script's first
 *   keyword and whether it can have written.
 * - `afterRun(wrote)` — once per `run`.
 */
export class SqlJsStatements {
  /** @type {import('sql.js').Database} */
  #db;
  /** One statement per distinct SQL text: the modules never free theirs. */
  #statements = new Map();
  /** @type {{ afterScript?: (keyword: string, wrote: boolean) => void, afterRun?: (wrote: boolean) => void }} */
  #hooks;

  /**
   * @param {import('sql.js').Database} database an open sql.js database
   * @param {{ afterScript?: (keyword: string, wrote: boolean) => void, afterRun?: (wrote: boolean) => void }} [hooks]
   */
  constructor(database, hooks = {}) {
    this.#db = database;
    this.#hooks = hooks;
  }

  /** How many statements are open right now. Reuse is what keeps this flat. */
  get statementCount() {
    return this.#statements.size;
  }

  /**
   * @param {string} script one or more statements
   */
  exec(script) {
    const sql = String(script);
    try {
      this.#db.exec(sql);
    } catch (error) {
      throw normalizeError(error);
    }
    this.#hooks.afterScript?.(firstKeyword(sql), writes(sql));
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

  /** The whole database as bytes, in the format `new SQL.Database(bytes)` reads. */
  export() {
    try {
      return this.#db.export();
    } catch (error) {
      throw normalizeError(error);
    }
  }

  /** Free every statement and close the database. Closing twice is not an error. */
  close() {
    this.#statements.clear();
    try {
      this.#db.close();
    } catch {
      // Already closed by its owner; there is nothing left to release.
    }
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
      // A statement that threw may still hold its cursor and its bindings.
      // Reset before reporting, or the next use of the cached statement starts
      // from where the failure left it.
      try {
        statement.reset();
      } catch {
        // Nothing to reset; the original error is the useful one.
      }
      throw normalizeError(error);
    }
    const changes = this.#db.getRowsModified();
    this.#hooks.afterRun?.(writes(text));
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
      try {
        statement.reset();
      } catch {
        // Nothing to reset; the original error is the useful one.
      }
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
      try {
        statement.reset();
      } catch {
        // Nothing to reset; the original error is the useful one.
      }
      throw normalizeError(error);
    }
    return rows;
  }
}
