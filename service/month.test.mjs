import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createBlock } from './blocks.mjs';
import { dayOf, weekDays } from './day.mjs';
import { closeDb, openDb } from './db.mjs';
import { monthCells, monthKeyFrom, readMonthProjection } from './month.mjs';
import { startSession, stopSession } from './sessions.mjs';
import { sealDay } from './seal.mjs';
import { writeNote } from './notes.mjs';
import { startServer } from './server.mjs';

/**
 * The month grid is a read over day projections, so these tests work at the
 * module boundary (a database in memory) for the arithmetic and at the HTTP
 * boundary for the route the grid actually calls.
 *
 * The fixture month is December 2026: it begins on a Tuesday, so a Monday-first
 * grid must reach back into 30 November, and it ends on a Thursday, so the grid
 * runs into January. The clock is pinned to 2026-12-04 20:00, which is inside
 * that month under the 05:00 rule (ADR 0002).
 */

const FIXTURE_NOW = new Date(2026, 11, 4, 20, 0, 0, 0);
const DECEMBER = '2026-12';
/** A day in the fixture month that has already ended at FIXTURE_NOW. */
const ENDED = '2026-12-02';

/** @type {import('node:sqlite').DatabaseSync | undefined} */
let db;

afterEach(() => {
  if (db) {
    closeDb(db);
    db = undefined;
  }
});

function freshDb() {
  db = openDb(':memory:');
  return /** @type {import('node:sqlite').DatabaseSync} */ (db);
}

/**
 * @param {import('node:sqlite').DatabaseSync} database
 * @param {string} day
 * @param {Record<string, unknown>} [overrides]
 */
function seed(database, day, overrides = {}) {
  const created = createBlock(
    database,
    { day, startMin: 540, endMin: 600, title: 'Deep work', ...overrides },
    FIXTURE_NOW,
  );
  expect(created.ok).toBe(true);
  return /** @type {NonNullable<typeof created> & { ok: true }} */ (created).block;
}

/**
 * @param {import('node:sqlite').DatabaseSync} database
 * @param {string} blockId
 * @param {Date} start
 * @param {Date} end
 */
function record(database, blockId, start, end) {
  expect(startSession(database, blockId, start)?.ok).toBe(true);
  expect(stopSession(database, blockId, end)?.ok).toBe(true);
}

describe('the month grid is whole Monday-to-Sunday weeks', () => {
  it('reaches back to the Monday before the 1st and forward past the last day', () => {
    const cells = monthCells(DECEMBER);
    expect(cells[0]).toBe('2026-11-30');
    expect(cells[cells.length - 1]).toBe('2027-01-03');
    expect(cells.length % 7).toBe(0);
  });

  it('keeps every cell a midnight day, so a month edge holds only its own day', () => {
    // 23:59 on 30 November belongs to 30 November's cell.
    expect(dayOf(new Date(2026, 10, 30, 23, 59, 0))).toBe('2026-11-30');
    expect(dayOf(new Date(2026, 11, 1, 0, 0, 0))).toBe('2026-12-01');
    // And 23:59 on 31 December still belongs to 31 December's cell.
    expect(dayOf(new Date(2026, 11, 31, 23, 59, 0))).toBe('2026-12-31');
    expect(dayOf(new Date(2027, 0, 1, 0, 0, 0))).toBe('2027-01-01');

    const cells = monthCells(DECEMBER);
    expect(cells).toContain('2026-12-01');
    expect(cells).toContain('2026-12-31');
  });

  it('agrees with the week board about which days are in a week', () => {
    // The grid's first row is exactly the week containing 1 December.
    expect(monthCells(DECEMBER).slice(0, 7)).toEqual(weekDays('2026-12-01'));
  });

  it('names a month from a month key or from any day in it', () => {
    expect(monthKeyFrom('2026-12')).toBe(DECEMBER);
    expect(monthKeyFrom('2026-12-04')).toBe(DECEMBER);
    expect(monthKeyFrom('2026-13')).toBeNull();
    expect(monthKeyFrom('2026-12-32')).toBeNull();
    expect(monthKeyFrom('nope')).toBeNull();
  });
});

describe('readMonthProjection', () => {
  it('reads an empty month as months worth of empty days, not an error', () => {
    const database = freshDb();
    const month = readMonthProjection(database, DECEMBER, FIXTURE_NOW);
    expect(month.ok).toBe(true);
    if (!month.ok) return;

    expect(month.value.month).toBe(DECEMBER);
    expect(month.value.days).toHaveLength(monthCells(DECEMBER).length);
    expect(month.value.days.map((day) => day.day)).toEqual(monthCells(DECEMBER));
    for (const day of month.value.days) {
      expect(day.stats).toEqual({ plannedMinutes: 0, workedMinutes: 0 });
      expect(day.sealed).toBe(false);
      expect(day.hasNote).toBe(false);
      expect(day.slips).toBe(0);
    }
    expect(month.value.stats).toEqual({
      plannedMinutes: 0,
      workedMinutes: 0,
      slips: 0,
      plannedDays: 0,
    });
  });

  it('reads one planned day and leaves every other cell empty', () => {
    const database = freshDb();
    seed(database, '2026-12-03', { startMin: 540, endMin: 660, title: 'Design review' });

    const month = readMonthProjection(database, DECEMBER, FIXTURE_NOW);
    expect(month.ok).toBe(true);
    if (!month.ok) return;

    const planned = month.value.days.filter((day) => day.stats.plannedMinutes > 0);
    expect(planned).toHaveLength(1);
    expect(planned[0]?.day).toBe('2026-12-03');
    expect(planned[0]?.stats).toEqual({ plannedMinutes: 120, workedMinutes: 0 });
    expect(month.value.stats).toMatchObject({ plannedMinutes: 120, plannedDays: 1 });
  });

  it('sums the same per-day derivation the week board draws', () => {
    const database = freshDb();
    const block = seed(database, '2026-12-03', { startMin: 540, endMin: 600 });
    record(database, block.id, new Date(2026, 11, 3, 9, 0, 0), new Date(2026, 11, 3, 9, 30, 0));

    const month = readMonthProjection(database, DECEMBER, FIXTURE_NOW);
    expect(month.ok).toBe(true);
    if (!month.ok) return;

    const day = month.value.days.find((entry) => entry.day === '2026-12-03');
    // Planned 60, worked 30: the same two figures the day view and the week
    // column report for the same day.
    expect(day?.stats).toEqual({ plannedMinutes: 60, workedMinutes: 30 });
    expect(month.value.stats).toMatchObject({ plannedMinutes: 60, workedMinutes: 30 });
  });

  it('draws a planned day with no worked minutes, which is not an empty cell', () => {
    const database = freshDb();
    seed(database, '2026-12-03', { startMin: 540, endMin: 600 });

    const month = readMonthProjection(database, DECEMBER, FIXTURE_NOW);
    expect(month.ok).toBe(true);
    if (!month.ok) return;

    const day = month.value.days.find((entry) => entry.day === '2026-12-03');
    expect(day?.stats.plannedMinutes).toBe(60);
    expect(day?.stats.workedMinutes).toBe(0);
  });

  it('counts a slip on a day that ran short, and none on a day that did not', () => {
    const database = freshDb();
    const slipped = seed(database, ENDED, { startMin: 540, endMin: 600, title: 'Ran short' });
    // Ten of sixty minutes is a slip band (0 < coverage < 0.5).
    record(
      database,
      slipped.id,
      new Date(2026, 11, 2, 9, 0, 0),
      new Date(2026, 11, 2, 9, 10, 0),
    );
    const clean = seed(database, ENDED, { startMin: 660, endMin: 720, title: 'Done' });
    record(database, clean.id, new Date(2026, 11, 2, 11, 0, 0), new Date(2026, 11, 2, 12, 0, 0));

    const month = readMonthProjection(database, DECEMBER, FIXTURE_NOW);
    expect(month.ok).toBe(true);
    if (!month.ok) return;

    const day = month.value.days.find((entry) => entry.day === ENDED);
    // One slip, not two: the fully covered block is not a slip.
    expect(day?.slips).toBe(1);
    expect(month.value.stats.slips).toBe(1);
  });

  it('marks a sealed cell and leaves its minutes readable', () => {
    const database = freshDb();
    seed(database, ENDED);
    expect(sealDay(database, ENDED, FIXTURE_NOW).ok).toBe(true);

    const month = readMonthProjection(database, DECEMBER, FIXTURE_NOW);
    expect(month.ok).toBe(true);
    if (!month.ok) return;

    const day = month.value.days.find((entry) => entry.day === ENDED);
    expect(day?.sealed).toBe(true);
    expect(day?.stats.plannedMinutes).toBe(60);
    expect(month.value.days.filter((entry) => entry.sealed)).toHaveLength(1);
  });

  it('marks a cell that has a note, and only that cell', () => {
    const database = freshDb();
    expect(writeNote(database, '2026-12-03', { markdown: '# A thought' }, FIXTURE_NOW).ok).toBe(
      true,
    );

    const month = readMonthProjection(database, DECEMBER, FIXTURE_NOW);
    expect(month.ok).toBe(true);
    if (!month.ok) return;

    const noted = month.value.days.filter((entry) => entry.hasNote);
    expect(noted).toHaveLength(1);
    expect(noted[0]?.day).toBe('2026-12-03');
  });

  it('says which day the history began on, so earlier weeks are not a false zero', () => {
    const database = freshDb();
    seed(database, '2026-12-03');

    const month = readMonthProjection(database, DECEMBER, FIXTURE_NOW);
    expect(month.ok).toBe(true);
    if (!month.ok) return;
    expect(month.value.firstRecordedDay).toBe('2026-12-03');

    const blank = readMonthProjection(freshDb(), DECEMBER, FIXTURE_NOW);
    expect(blank.ok).toBe(true);
    if (!blank.ok) return;
    expect(blank.value.firstRecordedDay).toBeNull();
  });

  it('names the same month from any day in it', () => {
    const database = freshDb();
    for (const day of ['2026-12-01', '2026-12-04', '2026-12-31']) {
      const month = readMonthProjection(database, day, FIXTURE_NOW);
      expect(month.ok).toBe(true);
      if (!month.ok) return;
      expect(month.value.month).toBe(DECEMBER);
      expect(month.value.days).toEqual(monthCells(DECEMBER).map((entry) => expect.objectContaining({ day: entry })));
    }
  });

  it('rejects a month that is not one rather than guessing', () => {
    const database = freshDb();
    expect(readMonthProjection(database, '2026-13', FIXTURE_NOW)).toMatchObject({
      ok: false,
      error: 'invalid_month',
    });
    expect(readMonthProjection(database, 'not-a-month', FIXTURE_NOW)).toMatchObject({
      ok: false,
      error: 'invalid_month',
    });
  });
});

describe('the month route', () => {
  /** @type {Awaited<ReturnType<typeof startServer>> | undefined} */
  let app;
  /** @type {string | undefined} */
  let dir;

  async function boot() {
    dir = await mkdtemp(join(tmpdir(), 'ppd-month-'));
    app = await startServer({
      dbPath: join(dir, 'test.db'),
      port: 0,
      now: () => new Date(FIXTURE_NOW),
    });
    return app;
  }

  afterEach(async () => {
    if (app) {
      await app.close();
      app = undefined;
    }
    if (dir) {
      await rm(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  it('answers GET /api/month/:month with whole weeks around the month', async () => {
    const server = await boot();
    const response = await fetch(`${server.url}/api/month/${DECEMBER}`);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.month).toBe(DECEMBER);
    expect(body.days).toHaveLength(monthCells(DECEMBER).length);
    expect(body.stats).toMatchObject({ plannedMinutes: 0, workedMinutes: 0, slips: 0 });
    expect(body).toHaveProperty('firstRecordedDay');
  });

  it('names the month from a day key too, so any day reaches its grid', async () => {
    const server = await boot();
    const response = await fetch(`${server.url}/api/month/2026-12-04`);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ month: DECEMBER });
  });

  it('answers 400 for a malformed month and 405 for a write', async () => {
    const server = await boot();
    expect((await fetch(`${server.url}/api/month/2026-13`)).status).toBe(400);
    expect((await fetch(`${server.url}/api/month/nope`)).status).toBe(400);

    const wrong = await fetch(`${server.url}/api/month/${DECEMBER}`, { method: 'POST' });
    expect(wrong.status).toBe(405);
    expect(wrong.headers.get('allow')).toBe('GET, OPTIONS');
  });

  it('never marks a future day as slipped when a block is deferred to 00:00-01:00 tomorrow (#56)', () => {
    const database = freshDb();
    // FIXTURE_NOW is 2026-12-04 20:00; 2026-12-05 00:00-01:00 is in the future.
    seed(database, '2026-12-05', { startMin: 0, endMin: 60, title: 'Tomorrow early' });

    const month = readMonthProjection(database, DECEMBER, FIXTURE_NOW);
    expect(month.ok).toBe(true);
    if (!month.ok) return;

    const tomorrow = month.value.days.find((entry) => entry.day === '2026-12-05');
    expect(tomorrow).toMatchObject({
      day: '2026-12-05',
      sealed: false,
      slips: 0,
      stats: { plannedMinutes: 60, workedMinutes: 0 },
    });
    expect(month.value.stats.slips).toBe(0);
  });
});
