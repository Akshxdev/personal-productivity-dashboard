/**
 * Minimal declaration for sql.js 1.17.0. The package ships no types and the
 * owner-approved dependency list for ticket #18 is `sql.js` only, so this file
 * declares exactly the surface the engine uses. If a later ticket needs more of
 * the API, add it here rather than casting to `any`.
 */
declare module 'sql.js' {
  export type SqlValue = number | string | Uint8Array | null

  export interface QueryExecResult {
    columns: string[]
    values: SqlValue[][]
  }

  export interface Statement {
    bind(values?: SqlValue[] | Record<string, SqlValue>): boolean
    step(): boolean
    run(values?: SqlValue[]): void
    getAsObject(values?: SqlValue[]): Record<string, SqlValue>
    free(): void
  }

  export interface Database {
    run(sql: string, params?: SqlValue[] | Record<string, SqlValue>): Database
    exec(sql: string, params?: SqlValue[]): QueryExecResult[]
    prepare(sql: string): Statement
    export(): Uint8Array
    close(): void
  }

  export interface SqlJsStatic {
    Database: new (data?: ArrayLike<number> | ArrayBuffer | null) => Database
  }

  export interface SqlJsConfig {
    locateFile?: (file: string) => string
  }

  export default function initSqlJs(config?: SqlJsConfig): Promise<SqlJsStatic>
}

/** Vite hands `?url` imports back as a string URL to the emitted asset. */
declare module '*?url' {
  const url: string
  export default url
}
