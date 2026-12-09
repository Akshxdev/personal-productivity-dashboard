import { describe, expect, it } from 'vitest'
import { REQUIRED_VIEW_SHAPE, VIEW_SCHEMA_SQL } from '../core/schema'

/**
 * Boot refuses a checkpoint that is missing a table from REQUIRED_VIEW_SHAPE.
 * If the SQL grew a table and the list did not, that table would be optional by
 * accident; this test makes the two move together.
 */
describe('schema: the required shape matches the checkpoint SQL', () => {
  it('lists every table the SQL creates', () => {
    const created = [
      ...VIEW_SCHEMA_SQL.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g),
    ].map((match) => match[1]!)
    expect(created.length).toBeGreaterThan(0)
    expect(Object.keys(REQUIRED_VIEW_SHAPE).sort()).toEqual(created.sort())
  })
})
