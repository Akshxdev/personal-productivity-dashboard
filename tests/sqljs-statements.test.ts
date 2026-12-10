import { afterEach, describe, expect, it } from 'vitest'
import { loadSqlJs } from '../engine/sql'
import { SqlJsStatements } from '../service/sqljs-statements.mjs'

/**
 * The statement layer the service's sql.js driver and the router's mirror both
 * use. Two rules it exists for, and that a private copy would eventually lose:
 *
 * - one statement per distinct SQL text, so a module that never frees its
 *   `prepare()` cannot leak a WASM statement per call;
 * - a throw is normalised to the `node:sqlite` shape *and* resets the cursor,
 *   so the cached statement is still usable afterwards.
 */

const open: Array<SqlJsStatements> = []

afterEach(() => {
  for (const statements of open.splice(0)) statements.close()
})

async function mirror(): Promise<SqlJsStatements> {
  const SQL = await loadSqlJs()
  const statements = new SqlJsStatements(new SQL.Database())
  open.push(statements)
  statements.exec('CREATE TABLE t (a INTEGER, b TEXT);')
  return statements
}

describe('the shared sql.js statement layer', () => {
  it('reuses one statement per SQL text instead of preparing a new one', async () => {
    const statements = await mirror()
    for (let index = 0; index < 5; index += 1) {
      statements.prepare('INSERT INTO t (a, b) VALUES (?, ?)').run(index, `row ${index}`)
    }
    expect(statements.statementCount).toBe(1)

    for (let index = 0; index < 20; index += 1) {
      expect(statements.prepare('SELECT a FROM t WHERE a = ?').get(index % 5)).toBeDefined()
      expect(statements.prepare('SELECT a FROM t ORDER BY a').all()).toHaveLength(5)
    }
    expect(statements.statementCount).toBe(3)
  })

  it('binds a missing argument as NULL, the way node:sqlite does', async () => {
    const statements = await mirror()
    statements.prepare('INSERT INTO t (a, b) VALUES (?, ?)').run(1, undefined as never)
    const row = statements.prepare('SELECT a, b FROM t').get()
    expect(row).toEqual({ a: 1, b: null })
  })

  it('answers an empty read as undefined for one row and [] for all rows', async () => {
    const statements = await mirror()
    expect(statements.prepare('SELECT a FROM t WHERE a = ?').get(7)).toBeUndefined()
    expect(statements.prepare('SELECT a FROM t').all()).toEqual([])
  })

  it('normalises a throw to the node:sqlite code and keeps the statement usable', async () => {
    const statements = await mirror()
    statements.prepare('INSERT INTO t (a) VALUES (?)').run(1)

    // A collision on the primary key: the failure the recycle path exists for.
    statements.exec('CREATE UNIQUE INDEX t_a ON t (a);')
    let thrown: unknown
    try {
      statements.prepare('INSERT INTO t (a) VALUES (?)').run(1)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(Error)
    expect((thrown as { code?: unknown }).code).toBe('ERR_SQLITE_ERROR')
    expect(typeof (thrown as { errcode?: unknown }).errcode).toBe('number')

    // The cached statement was reset, so a legal row still lands through it.
    expect(statements.prepare('INSERT INTO t (a) VALUES (?)').run(2)).toEqual({ changes: 1 })
    expect(statements.prepare('SELECT a FROM t ORDER BY a').all()).toEqual([{ a: 1 }, { a: 2 }])
  })

  it('turns the bare strings sql.js throws into Errors', async () => {
    const statements = await mirror()
    const statement = statements.prepare('SELECT a FROM t')
    statement.free()
    let thrown: unknown
    try {
      statement.all()
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(Error)
    expect((thrown as { code?: unknown }).code).toBe('ERR_SQLITE_ERROR')
  })

  it('frees the statements it cached when the database closes', async () => {
    const statements = await mirror()
    statements.prepare('SELECT a FROM t').all()
    expect(statements.statementCount).toBe(1)
    statements.close()
    expect(statements.statementCount).toBe(0)
    // Closing twice is not an error: a mirror can be dropped twice.
    expect(() => statements.close()).not.toThrow()
  })
})
