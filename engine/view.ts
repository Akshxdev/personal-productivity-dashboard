import initSqlJs from 'sql.js'
import type { Database, SqlJsStatic } from 'sql.js'
import type { EventRow } from '../core/events'
import { VIEW_SCHEMA_SQL, REQUIRED_VIEW_SHAPE } from '../core/schema'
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

  /**
   * Every table and column the v2 view needs, missing ones named. A checkpoint
   * that fails this is not a view this build can serve, whatever its bytes
   * pass for otherwise.
   */
  shapeProblems(): string[] {
    const problems: string[] = []
    let present: Map<string, Set<string>>
    try {
      present = this.columnsByTable()
    } catch (error) {
      return [`could not read the schema: ${messageOf(error)}`]
    }

    for (const [table, columns] of Object.entries(REQUIRED_VIEW_SHAPE)) {
      const actual = present.get(table)
      if (!actual) {
        problems.push(`missing table ${table}`)
        continue
      }
      for (const column of columns) {
        if (!actual.has(column)) problems.push(`missing column ${table}.${column}`)
      }
    }
    return problems
  }

  /** The `view_schema` the checkpoint says it was written with, if any. */
  viewSchema(): number | null {
    try {
      const result = this.db.exec("SELECT value FROM meta WHERE key = 'view_schema'")
      const raw = result[0]?.values[0]?.[0]
      return raw === undefined ? null : Number(raw)
    } catch {
      return null
    }
  }

  /**
   * `PRAGMA integrity_check` is the full pass, and it is what boot uses.
   * `quick_check` skips comparing index content with table rows, so a
   * checkpoint whose index disagrees with its table reads as healthy there and
   * as broken here. One `ok` row means healthy; anything else is the detail.
   */
  integrityCheck(): { ok: boolean; detail: string } {
    try {
      const result = this.db.exec('PRAGMA integrity_check')
      const values = result[0]?.values ?? []
      const ok = values.length === 1 && values[0]?.[0] === 'ok'
      return { ok, detail: JSON.stringify(values) }
    } catch (error) {
      return { ok: false, detail: messageOf(error) }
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

  /** The lowest seq stored, or 0 when the view is empty. */
  minSeq(): number {
    return this.scalar('SELECT coalesce(min(seq), 0) FROM events')
  }

  /** The highest event-log schema in the view, or 0 when it is empty. */
  maxSchema(): number {
    return this.scalar('SELECT coalesce(max(schema), 0) FROM events')
  }

  /** The event id at `seq`, or null when the view has no such row. */
  idAt(seq: number): string | null {
    const statement = this.db.prepare('SELECT id FROM events WHERE seq = ?')
    try {
      statement.bind([seq])
      if (!statement.step()) return null
      const row = statement.getAsObject()
      return row.id === undefined || row.id === null ? null : String(row.id)
    } finally {
      statement.free()
    }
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

  private columnsByTable(): Map<string, Set<string>> {
    const tables = this.db.exec(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    const present = new Map<string, Set<string>>()
    for (const row of tables[0]?.values ?? []) {
      const table = String(row[0])
      const info = this.db.exec(`PRAGMA table_info("${table.replace(/"/g, '""')}")`)
      const columns = new Set<string>()
      for (const column of info[0]?.values ?? []) columns.add(String(column[1]))
      present.set(table, columns)
    }
    return present
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
