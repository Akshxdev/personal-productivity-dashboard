import initSqlJs from 'sql.js'
import type { Database, SqlJsStatic } from 'sql.js'
import type { EventRow } from '../core/events'
import { VIEW_SCHEMA_SQL } from '../core/schema'
import { applyProjectors, validateProjectors } from './projection'

const INSERT_EVENT =
  'INSERT INTO events (seq, id, ts, kind, payload, schema) VALUES (?, ?, ?, ?, ?, ?)'

let sqlPromise: Promise<SqlJsStatic> | null = null

function isNodeRuntime(): boolean {
  const runtime = globalThis as {
    process?: { versions?: { node?: string } }
  }
  return typeof runtime.process?.versions?.node === 'string'
}

/**
 * Load sql.js once per thread. Node resolves the wasm beside its own script;
 * a browser bundle needs the emitted asset URL, which Vite supplies for
 * `?url` imports.
 */
async function loadSqlJs(): Promise<SqlJsStatic> {
  if (!sqlPromise) {
    sqlPromise = (async () => {
      if (isNodeRuntime()) return initSqlJs()
      const { default: wasmUrl } = await import('sql.js/dist/sql-wasm.wasm?url')
      return initSqlJs({
        locateFile: (file) => (file.endsWith('.wasm') ? wasmUrl : file),
      })
    })()
    sqlPromise.catch(() => {
      sqlPromise = null
    })
  }
  return sqlPromise
}

/**
 * The replayed SQLite view. It is in memory, disposable, and never the record:
 * if it is lost, boot replays the journal and rebuilds it.
 */
export class View {
  private constructor(private readonly db: Database) {}

  /**
   * Open a view from checkpoint bytes, or an empty view when `bytes` is
   * omitted. Opening garbage throws; the caller decides whether that counts as
   * a corrupt checkpoint.
   */
  static async open(bytes?: Uint8Array): Promise<View> {
    const SQL = await loadSqlJs()
    const view = new View(bytes ? new SQL.Database(bytes) : new SQL.Database())
    if (!bytes) view.db.run(VIEW_SCHEMA_SQL)
    return view
  }

  /** True when the checkpoint carries the v2 events table. */
  isUsable(): boolean {
    try {
      const result = this.db.exec('PRAGMA table_info(events)')
      const columns = (result[0]?.values ?? []).map((row) => String(row[1]))
      return columns.includes('seq') && columns.includes('schema')
    } catch {
      return false
    }
  }

  /**
   * `PRAGMA quick_check` is the cheap integrity pass. One row reading `ok` is a
   * healthy file; anything else means the checkpoint must be rebuilt.
   */
  quickCheck(): { ok: boolean; detail: string } {
    try {
      const result = this.db.exec('PRAGMA quick_check')
      const values = result[0]?.values ?? []
      const ok = values.length === 1 && values[0]?.[0] === 'ok'
      return { ok, detail: JSON.stringify(values) }
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) }
    }
  }

  /** Reject an event against freshly replayed state, before it is committed. */
  validate(row: EventRow): void {
    validateProjectors(this.db, row)
  }

  /**
   * Apply events in one transaction: either the whole batch is in the view or
   * none of it is. Used by boot replay, tail catch-up and the write path.
   */
  applyMany(rows: readonly EventRow[]): void {
    if (rows.length === 0) return
    const statement = this.db.prepare(INSERT_EVENT)
    this.db.run('BEGIN')
    try {
      for (const row of rows) {
        statement.run([row.seq, row.id, row.ts, row.kind, row.payload, row.schema])
        applyProjectors(this.db, row)
      }
      this.db.run('COMMIT')
    } catch (error) {
      try {
        this.db.run('ROLLBACK')
      } catch {
        // Already rolled back; the projection error is the useful one.
      }
      throw error
    } finally {
      statement.free()
    }
  }

  export(): Uint8Array {
    return this.db.export()
  }

  count(): number {
    return this.scalar('SELECT count(*) FROM events')
  }

  maxSeq(): number {
    return this.scalar('SELECT coalesce(max(seq), 0) FROM events')
  }

  /**
   * A canonical dump of every table, for the replay test: two views built from
   * the same log must serialise to the same string.
   */
  snapshot(): string {
    const tables = this.db.exec(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    const dump: Record<string, unknown[]> = {}
    for (const row of tables[0]?.values ?? []) {
      const name = String(row[0])
      const quoted = `"${name.replace(/"/g, '""')}"`
      const result = this.db.exec(`SELECT * FROM ${quoted} ORDER BY rowid`)
      dump[name] = result[0]?.values ?? []
    }
    return JSON.stringify(dump)
  }

  close(): void {
    this.db.close()
  }

  private scalar(sql: string): number {
    const result = this.db.exec(sql)
    return Number(result[0]?.values[0]?.[0] ?? 0)
  }
}
