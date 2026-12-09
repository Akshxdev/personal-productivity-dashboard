import initSqlJs from 'sql.js'
import type { SqlJsStatic } from 'sql.js'

/**
 * Load sql.js once per thread. Node resolves the wasm beside its own script; a
 * browser bundle needs the emitted asset URL, which Vite supplies for a `?url`
 * import. The view and the router both open databases, and they must share one
 * instance: sql.js keeps its own module state, and a second instance would
 * double the wasm footprint for no benefit.
 */
let sqlPromise: Promise<SqlJsStatic> | null = null

function isNodeRuntime(): boolean {
  const runtime = globalThis as {
    process?: { versions?: { node?: string } }
  }
  return typeof runtime.process?.versions?.node === 'string'
}

export function loadSqlJs(): Promise<SqlJsStatic> {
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
