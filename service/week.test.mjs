import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readBacklog, rescheduleBacklogItem, sweepMissedBacklog } from './backlog.mjs';
import { createBlock, rebuildDay } from './blocks.mjs';
import { addDays, dayOf, weekDays, weekStart } from './day.mjs';
import { closeDb, openDb } from './db.mjs';
import { appendEvent } from './events.mjs';
import { sealDay } from './seal.mjs';
import { startSession, stopSession } from './sessions.mjs';
import { readWeekProjection, copyDayPlan, moveBlockToDay } from './week.mjs';
import { startServer } from './server.mjs';

/**
 * The week board is a read over seven day projections, so these tests work at
 * the module boundary (a database in memory) for the arithmetic and at the HTTP
 * boundary for the routes the board actually calls.
 *
 * The fixture week is Monday 2026-11-30 to Sunday 2026-12-06, which crosses a
 * month boundary on its own and lets the edges be named exactly. The clock is
 * pinned to 2026-12-04 20:00, which is inside that week under the 05:00 rule
 * (ADR 0002), so no fixture day is "already sealed" by the wall clock.
 */

const FIXTURE_NOW = new Date(2026, 11, 4, 20, 0, 0, 0);
const MONDAY = '2026-11-30';
const SUNDAY = '2026-12-06';
const WEDNESDAY = '2026-12-02';
const THURSDAY = '2026-12-03';
const FRIDAY = '2026-12-04';
const SATURDAY = '2026-12-05';
/** A day inside the fixture week that has already ended at FIXTURE_NOW. */
const ENDED = WEDNESDAY;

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
    {
      day,
      startMin: 540,
      endMin: 600,
      title: 'Deep work',
      ...overrides,
    },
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

function countEvents(database, type) {
  return Number(
    database.prepare('SELECT COUNT(*) AS n FROM events WHERE type = ?').get(type).n,
  );
}

describe('the week is Monday to Sunday around a day key', () => {
  it('puts a midweek day in the week that starts on Monday', () => {
    expect(weekStart(WEDNESDAY)).toBe(MONDAY);
    expect(weekDays(WEDNESDAY)).toEqual([
      '2026-11-30',
      '2026-12-01',
      '2026-12-02',
      '2026-12-03',
      '2026-12-04',
      '2026-12-05',
      '2026-12-06',
    ]);
  });

  it('keeps Monday as its own start and Sunday in the week that began six days earlier', () => {
    expect(weekStart(MONDAY)).toBe(MONDAY);
    expect(weekStart(SUNDAY)).toBe(MONDAY);
    expect(addDays(MONDAY, 6)).toBe(SUNDAY);
    expect(addDays(SUNDAY, 1)).toBe('2026-12-07');
  });

  it('crosses a month boundary without losing a day', () => {
    const days = weekDays('2026-12-01');
    expect(days[0]).toBe(MONDAY);
    expect(days[1]).toBe('2026-12-01');
    expect(days.at(-1)).toBe(SUNDAY);
  });

  it('follows the midnight boundary at both edges of the week', () => {
    // 23:59 on Sunday is still Sunday, so it belongs to the previous week.
    expect(dayOf(new Date(2026, 10, 29, 23, 59, 0))).toBe('2026-11-29');
    expect(weekStart(dayOf(new Date(2026, 10, 29, 23, 59, 0)))).toBe('2026-11-23');

    // At midnight the same clock is Monday, and the week has begun.
    expect(dayOf(new Date(2026, 10, 30, 0, 0, 0))).toBe(MONDAY);
    expect(weekStart(dayOf(new Date(2026, 10, 30, 0, 0, 0)))).toBe(MONDAY);

    // 23:59 the following Sunday still belongs to the fixture week.
    expect(dayOf(new Date(2026, 11, 6, 23, 59, 0))).toBe(SUNDAY);
    expect(weekStart(dayOf(new Date(2026, 11, 6, 23, 59, 0)))).toBe(MONDAY);

    // At midnight that Monday starts the next week.
    expect(dayOf(new Date(2026, 11, 7, 0, 0, 0))).toBe('2026-12-07');
    expect(weekStart(dayOf(new Date(2026, 11, 7, 0, 0, 0)))).toBe('2026-12-07');
  });
});

describe('readWeekProjection', () => {
  it('reads an empty week as seven empty days, not an error and not a gap', () => {
    const database = freshDb();
    const week = readWeekProjection(database, WEDNESDAY, FIXTURE_NOW);

    expect(week.ok).toBe(true);
    if (!week.ok) return;

    expect(week.value.start).toBe(MONDAY);
    expect(week.value.end).toBe(SUNDAY);
    expect(week.value.days).toHaveLength(7);
    expect(week.value.days.map((day) => day.day)).toEqual(weekDays(MONDAY));
    for (const day of week.value.days) {
      expect(day.blocks).toEqual([]);
      expect(day.stats).toEqual({ plannedMinutes: 0, workedMinutes: 0 });
      expect(day.sealed).toBe(false);
    }
    expect(week.value.stats).toEqual({ plannedMinutes: 0, workedMinutes: 0 });
  });

  it('names the same week from any day in it', () => {
    const database = freshDb();
    for (const day of weekDays(MONDAY)) {
      const week = readWeekProjection(database, day, FIXTURE_NOW);
      expect(week.ok).toBe(true);
      if (!week.ok) return;
      expect(week.value.start).toBe(MONDAY);
      expect(week.value.end).toBe(SUNDAY);
    }
  });

  it('reads one planned day and leaves the other six empty', () => {
    const database = freshDb();
    seed(database, THURSDAY, { startMin: 540, endMin: 660, title: 'Design review' });

    const week = readWeekProjection(database, THURSDAY, FIXTURE_NOW);
    expect(week.ok).toBe(true);
    if (!week.ok) return;

    const planned = week.value.days.filter((day) => day.blocks.length > 0);
    expect(planned).toHaveLength(1);
    expect(planned[0].day).toBe(THURSDAY);
    expect(planned[0].blocks[0]).toMatchObject({
      title: 'Design review',
      startMin: 540,
      endMin: 660,
      day: THURSDAY,
    });
    expect(planned[0].stats).toEqual({ plannedMinutes: 120, workedMinutes: 0 });
    // The week total is the sum of the columns, never a stored number.
    expect(week.value.stats).toEqual({ plannedMinutes: 120, workedMinutes: 0 });
  });

  it('draws planned-but-unworked bars: planned minutes with no worked minutes', () => {
    const database = freshDb();
    seed(database, THURSDAY, { startMin: 540, endMin: 600 });

    const week = readWeekProjection(database, THURSDAY, FIXTURE_NOW);
    expect(week.ok).toBe(true);
    if (!week.ok) return;

    const day = week.value.days.find((entry) => entry.day === THURSDAY);
    expect(day?.stats).toEqual({ plannedMinutes: 60, workedMinutes: 0 });
    // A day whose window has not come is not yet judged; a planned block is
    // still planned time on the bar either way.
    expect(day?.blocks[0].plannedMinutes).toBe(60);
    expect(day?.blocks[0].workedMinutes).toBe(0);
  });

  it('puts worked minutes on the day the session ran, beside the planned time', () => {
    const database = freshDb();
    const block = seed(database, THURSDAY, { startMin: 540, endMin: 600 });
    record(
      database,
      block.id,
      new Date(2026, 11, 3, 9, 0, 0),
      new Date(2026, 11, 3, 9, 30, 0),
    );

    const week = readWeekProjection(database, THURSDAY, FIXTURE_NOW);
    expect(week.ok).toBe(true);
    if (!week.ok) return;

    const day = week.value.days.find((entry) => entry.day === THURSDAY);
    expect(day?.stats).toEqual({ plannedMinutes: 60, workedMinutes: 30 });
    expect(day?.blocks[0]).toMatchObject({ workedMinutes: 30, coverage: 0.5 });
    expect(week.value.stats).toEqual({ plannedMinutes: 60, workedMinutes: 30 });
  });

  it('marks a sealed column and leaves its blocks readable', () => {
    const database = freshDb();
    seed(database, THURSDAY);
    expect(sealDay(database, THURSDAY, FIXTURE_NOW).ok).toBe(true);

    const week = readWeekProjection(database, THURSDAY, FIXTURE_NOW);
    expect(week.ok).toBe(true);
    if (!week.ok) return;

    const day = week.value.days.find((entry) => entry.day === THURSDAY);
    expect(day?.sealed).toBe(true);
    expect(day?.blocks).toHaveLength(1);
    expect(week.value.days.filter((entry) => entry.sealed)).toHaveLength(1);
  });

  it('rejects a day that is not a day key rather than guessing a week', () => {
    const database = freshDb();
    expect(readWeekProjection(database, '2026-02-30', FIXTURE_NOW)).toMatchObject({
      ok: false,
      error: 'invalid_day',
    });
    expect(readWeekProjection(database, 'not-a-day', FIXTURE_NOW)).toMatchObject({
      ok: false,
      error: 'invalid_day',
    });
  });

  it('agrees with the day projection for every column', () => {
    const database = freshDb();
    seed(database, MONDAY, { startMin: 300, endMin: 360, title: 'Early' });
    seed(database, SUNDAY, { startMin: 1200, endMin: 1260, title: 'Late' });

    const week = readWeekProjection(database, MONDAY, FIXTURE_NOW);
    expect(week.ok).toBe(true);
    if (!week.ok) return;

    for (const day of week.value.days) {
      const single = database
        .prepare('SELECT COUNT(*) AS n FROM blocks WHERE day = ?')
        .get(day.day);
      expect(day.blocks).toHaveLength(Number(single.n));
    }
  });
});

describe('copyDayPlan', () => {
  it('copies a weekday plan onto another day as fresh, editable blocks', () => {
    const database = freshDb();
    const first = seed(database, THURSDAY, { startMin: 540, endMin: 600, title: 'Deep work' });
    const second = seed(database, THURSDAY, { startMin: 660, endMin: 720, title: 'Review' });

    const copied = copyDayPlan(database, THURSDAY, FRIDAY, FIXTURE_NOW);
    expect(copied.ok).toBe(true);
    if (!copied.ok) return;

    expect(copied.from).toBe(THURSDAY);
    expect(copied.day).toBe(FRIDAY);
    expect(copied.copied).toBe(2);

    // New ids: editing a copy never edits the original.
    const ids = copied.blocks.map((block) => block.id);
    expect(ids).not.toContain(first.id);
    expect(ids).not.toContain(second.id);
    expect(new Set(ids).size).toBe(2);

    expect(copied.blocks.map((block) => [block.day, block.startMin, block.endMin, block.title])).toEqual([
      [FRIDAY, 540, 600, 'Deep work'],
      [FRIDAY, 660, 720, 'Review'],
    ]);

    // The source is untouched.
    const source = readWeekProjection(database, THURSDAY, FIXTURE_NOW);
    expect(source.ok).toBe(true);
    if (!source.ok) return;
    expect(source.value.days.find((day) => day.day === THURSDAY)?.blocks).toHaveLength(2);
  });

  it('writes exactly one block_created per copied block, all on the target day', () => {
    const database = freshDb();
    seed(database, THURSDAY, { title: 'One' });
    seed(database, THURSDAY, { startMin: 660, endMin: 720, title: 'Two' });

    const before = countEvents(database, 'block_created');
    const copied = copyDayPlan(database, THURSDAY, FRIDAY, FIXTURE_NOW);
    expect(copied.ok).toBe(true);

    expect(countEvents(database, 'block_created')).toBe(before + 2);
    const created = database
      .prepare("SELECT day, payload FROM events WHERE type = 'block_created' ORDER BY rowid")
      .all()
      .slice(before)
      .map((row) => ({ day: String(row.day), payload: JSON.parse(String(row.payload)) }));
    expect(created).toHaveLength(2);
    for (const event of created) {
      expect(event.day).toBe(FRIDAY);
      expect(event.payload.day).toBe(FRIDAY);
    }
  });

  it('never copies a session or an outcome: the copies start unworked', () => {
    const database = freshDb();
    const block = seed(database, THURSDAY, { startMin: 540, endMin: 600 });
    record(
      database,
      block.id,
      new Date(2026, 11, 3, 9, 0, 0),
      new Date(2026, 11, 3, 9, 45, 0),
    );

    const copied = copyDayPlan(database, THURSDAY, FRIDAY, FIXTURE_NOW);
    expect(copied.ok).toBe(true);
    if (!copied.ok) return;

    expect(copied.blocks[0]).toMatchObject({
      workedMinutes: 0,
      coverage: 0,
      plannedMinutes: 60,
    });
    expect(countEvents(database, 'session_started')).toBe(1);
    expect(countEvents(database, 'session_stopped')).toBe(1);
  });

  it('refuses a copy onto a sealed day, in one clear sentence', () => {
    const database = freshDb();
    seed(database, THURSDAY, { title: 'Deep work' });
    // A day may only be sealed once it has ended, so the sealed target is an
    // ended day inside the same week.
    expect(sealDay(database, ENDED, FIXTURE_NOW).ok).toBe(true);
    const before = countEvents(database, 'block_created');

    const copied = copyDayPlan(database, THURSDAY, ENDED, FIXTURE_NOW);
    expect(copied).toMatchObject({
      ok: false,
      error: 'day_sealed',
      status: 409,
      detail: `${ENDED} is sealed. A sealed day cannot be changed.`,
    });
    expect(countEvents(database, 'block_created')).toBe(before);
    // Nothing landed on the sealed day.
    expect(
      database.prepare('SELECT COUNT(*) AS n FROM blocks WHERE day = ?').get(ENDED).n,
    ).toBe(0);
  });

  it('refuses a copy onto the same day: that is a duplicate, not a copy', () => {
    const database = freshDb();
    seed(database, THURSDAY);
    const before = countEvents(database, 'block_created');

    const copied = copyDayPlan(database, THURSDAY, THURSDAY, FIXTURE_NOW);
    expect(copied).toMatchObject({ ok: false, error: 'same_day', status: 409 });
    expect(copied.ok).toBe(false);
    if (copied.ok) return;
    expect(copied.detail).toContain('Pick a different day');
    expect(countEvents(database, 'block_created')).toBe(before);
    expect(
      database.prepare('SELECT COUNT(*) AS n FROM blocks WHERE day = ?').get(THURSDAY).n,
    ).toBe(1);
  });

  it('copies an empty day as nothing, and that is a success', () => {
    const database = freshDb();
    const before = countEvents(database, 'block_created');

    const copied = copyDayPlan(database, THURSDAY, FRIDAY, FIXTURE_NOW);
    expect(copied.ok).toBe(true);
    if (!copied.ok) return;

    expect(copied.copied).toBe(0);
    expect(copied.blocks).toEqual([]);
    expect(countEvents(database, 'block_created')).toBe(before);
  });

  it('rejects a malformed day on either side', () => {
    const database = freshDb();
    expect(copyDayPlan(database, '2026-02-30', FRIDAY, FIXTURE_NOW)).toMatchObject({
      ok: false,
      error: 'invalid_day',
    });
    expect(copyDayPlan(database, THURSDAY, 'nope', FIXTURE_NOW)).toMatchObject({
      ok: false,
      error: 'invalid_day',
    });
  });

  it('rebuilds the copies from the target day log alone', () => {
    const database = freshDb();
    seed(database, THURSDAY, { startMin: 540, endMin: 600, title: 'Deep work' });
    const copied = copyDayPlan(database, THURSDAY, FRIDAY, FIXTURE_NOW);
    expect(copied.ok).toBe(true);
    if (!copied.ok) return;

    database.prepare('DELETE FROM blocks WHERE day = ?').run(FRIDAY);
    expect(
      database.prepare('SELECT COUNT(*) AS n FROM blocks WHERE day = ?').get(FRIDAY).n,
    ).toBe(0);

    expect(rebuildDay(database, FRIDAY)).toMatchObject({ ok: true, value: 1 });
    const rebuilt = database
      .prepare('SELECT id, start_min, end_min, title FROM blocks WHERE day = ?')
      .all(FRIDAY);
    expect(rebuilt).toEqual([
      { id: copied.blocks[0].id, start_min: 540, end_min: 600, title: 'Deep work' },
    ]);
  });
});

describe('moveBlockToDay', () => {
  it('moves a block between days and writes block_moved on both days', () => {
    const database = freshDb();
    const block = seed(database, THURSDAY, { startMin: 540, endMin: 600, title: 'Deep work' });

    const moved = moveBlockToDay(database, block.id, { day: FRIDAY }, FIXTURE_NOW);
    expect(moved).not.toBeNull();
    expect(moved?.ok).toBe(true);
    if (!moved || !moved.ok) return;

    expect(moved.moved).toBe(true);
    expect(moved.block).toMatchObject({
      id: block.id,
      day: FRIDAY,
      startMin: 540,
      endMin: 600,
      title: 'Deep work',
    });

    const rows = database
      .prepare("SELECT day FROM events WHERE type = 'block_moved' ORDER BY day")
      .all()
      .map((row) => String(row.day));
    expect(rows).toEqual([THURSDAY, FRIDAY]);
  });

  it('keeps the sessions on the day they ran when the block leaves', () => {
    const database = freshDb();
    const block = seed(database, THURSDAY, { startMin: 540, endMin: 600 });
    record(
      database,
      block.id,
      new Date(2026, 11, 3, 9, 0, 0),
      new Date(2026, 11, 3, 9, 30, 0),
    );

    expect(moveBlockToDay(database, block.id, { day: FRIDAY }, FIXTURE_NOW)?.ok).toBe(true);

    const week = readWeekProjection(database, THURSDAY, FIXTURE_NOW);
    expect(week.ok).toBe(true);
    if (!week.ok) return;

    const thursday = week.value.days.find((day) => day.day === THURSDAY);
    const friday = week.value.days.find((day) => day.day === FRIDAY);
    // The plan moved; the worked grams stayed where the work happened.
    expect(thursday?.blocks).toEqual([]);
    expect(thursday?.stats).toEqual({ plannedMinutes: 0, workedMinutes: 30 });
    expect(friday?.stats).toEqual({ plannedMinutes: 60, workedMinutes: 0 });
  });

  it('is a no-op when the target is the block day already', () => {
    const database = freshDb();
    const block = seed(database, THURSDAY);

    const moved = moveBlockToDay(database, block.id, { day: THURSDAY }, FIXTURE_NOW);
    expect(moved).toMatchObject({ ok: true, moved: false });
    expect(countEvents(database, 'block_moved')).toBe(0);
  });

  it('refuses a move onto a sealed day or off a sealed day', () => {
    const database = freshDb();
    // Both blocks must exist before the days seal: a sealed day refuses the
    // create too, which is the same rule.
    const onto = seed(database, FRIDAY, { title: 'Into the past' });
    const off = seed(database, THURSDAY, { title: 'Leaving the past' });
    expect(sealDay(database, ENDED, FIXTURE_NOW).ok).toBe(true);
    expect(sealDay(database, THURSDAY, FIXTURE_NOW).ok).toBe(true);

    expect(moveBlockToDay(database, onto.id, { day: ENDED }, FIXTURE_NOW)).toMatchObject({
      ok: false,
      error: 'day_sealed',
      status: 409,
    });
    expect(moveBlockToDay(database, off.id, { day: FRIDAY }, FIXTURE_NOW)).toMatchObject({
      ok: false,
      error: 'day_sealed',
      status: 409,
    });

    expect(countEvents(database, 'block_moved')).toBe(0);
  });

  it('answers null for a block that does not exist', () => {
    const database = freshDb();
    expect(moveBlockToDay(database, 'nope', { day: FRIDAY }, FIXTURE_NOW)).toBeNull();
  });

  it('rebuilds both days from their own logs after a cross-day move', () => {
    const database = freshDb();
    const block = seed(database, THURSDAY, { title: 'Deep work' });
    expect(moveBlockToDay(database, block.id, { day: FRIDAY }, FIXTURE_NOW)?.ok).toBe(true);

    database.prepare('DELETE FROM blocks').run();
    expect(rebuildDay(database, THURSDAY)).toMatchObject({ ok: true });
    expect(rebuildDay(database, FRIDAY)).toMatchObject({ ok: true, value: 1 });

    expect(
      database.prepare('SELECT COUNT(*) AS n FROM blocks WHERE day = ?').get(THURSDAY).n,
    ).toBe(0);
    const onFriday = database
      .prepare('SELECT id, title FROM blocks WHERE day = ?')
      .all(FRIDAY);
    expect(onFriday).toEqual([{ id: block.id, title: 'Deep work' }]);
  });
});

describe('the backlog strip', () => {
  it('lists open items oldest first, with a cause and an age', () => {
    const database = freshDb();
    // Three blocks end unstarted, on three different past days.
    seed(database, MONDAY, { startMin: 300, endMin: 360, title: 'Oldest' });
    seed(database, '2026-12-01', { startMin: 300, endMin: 360, title: 'Middle' });
    seed(database, THURSDAY, { startMin: 300, endMin: 360, title: 'Newest' });
    // The age is the item's `enteredAt`, so each sweep happens at its own
    // moment: the oldest block enters the queue first.
    const sweeps = [
      [MONDAY, new Date(2026, 11, 2, 12, 0, 0)],
      ['2026-12-01', new Date(2026, 11, 3, 12, 0, 0)],
      [THURSDAY, new Date(2026, 11, 4, 12, 0, 0)],
    ];
    for (const [day, when] of sweeps) {
      expect(sweepMissedBacklog(database, day, when).ok).toBe(true);
    }

    const items = readBacklog(database).filter((item) => item.status === 'open');
    const titles = items.map((item) => item.title);
    // The service's read order is oldest first, and the board keeps it.
    expect(titles).toEqual(['Oldest', 'Middle', 'Newest']);
    for (const item of items) {
      expect(item.cause).toBe('missed');
      expect(Number.isNaN(Date.parse(item.enteredAt))).toBe(false);
    }
  });

  it('reschedules through the same verb the backlog panel uses', () => {
    const database = freshDb();
    seed(database, THURSDAY, { startMin: 300, endMin: 360, title: 'Slipped' });
    expect(sweepMissedBacklog(database, THURSDAY, FIXTURE_NOW).ok).toBe(true);
    const [item] = readBacklog(database).filter((entry) => entry.status === 'open');
    expect(item).toBeDefined();

    const result = rescheduleBacklogItem(
      database,
      item.id,
      { day: FRIDAY },
      FIXTURE_NOW,
    );
    expect(result?.ok).toBe(true);

    // The reschedule writes the same event the backlog panel's verb writes,
    // on the target day, and the block lands there.
    expect(countEvents(database, 'block_rescheduled')).toBe(1);
    const [event] = database
      .prepare("SELECT day, payload FROM events WHERE type = 'block_rescheduled'")
      .all();
    expect(String(event.day)).toBe(FRIDAY);
    expect(JSON.parse(String(event.payload))).toMatchObject({
      backlogId: item.id,
      day: FRIDAY,
      cause: 'missed',
    });
    const landed = database
      .prepare('SELECT id, title FROM blocks WHERE day = ?')
      .all(FRIDAY);
    expect(landed).toEqual([{ id: result?.ok ? result.block.id : '', title: 'Slipped' }]);
  });
});

describe('the week routes', () => {
  /** @type {Awaited<ReturnType<typeof startServer>> | undefined} */
  let app;
  /** @type {string | undefined} */
  let dir;

  async function boot() {
    dir = await mkdtemp(join(tmpdir(), 'ppd-week-'));
    app = await startServer({
      dbPath: join(dir, 'test.db'),
      port: 0,
      now: () => new Date(FIXTURE_NOW),
    });
    return app;
  }

  /**
   * @param {Awaited<ReturnType<typeof boot>>} server
   * @param {string} [url]
   * @param {unknown} [body]
   * @param {string} [method]
   */
  function request(server, url, body, method = 'GET') {
    return fetch(`${server.url}${url}`, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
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

  it('answers GET /api/week/:date with seven days', async () => {
    const server = await boot();
    const response = await request(server, `/api/week/${WEDNESDAY}`);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      start: MONDAY,
      end: SUNDAY,
      stats: { plannedMinutes: 0, workedMinutes: 0 },
    });
    const body = await (await request(server, `/api/day/${WEDNESDAY}`)).json();
    expect(body.date).toBe(WEDNESDAY);
  });

  it('answers 400 for a malformed week date and 405 for a write', async () => {
    const server = await boot();
    const bad = await request(server, '/api/week/2026-02-30');
    expect(bad.status).toBe(400);

    const wrong = await request(server, `/api/week/${WEDNESDAY}`, { day: FRIDAY }, 'POST');
    expect(wrong.status).toBe(405);
    expect(wrong.headers.get('allow')).toBe('GET, OPTIONS');
  });

  it('copies through POST /api/day/:date/copy', async () => {
    const server = await boot();
    const created = await request(
      server,
      '/api/blocks',
      { day: THURSDAY, startMin: 540, endMin: 600, title: 'Deep work' },
      'POST',
    );
    expect(created.status).toBe(201);

    const copy = await request(server, `/api/day/${THURSDAY}/copy`, { to: FRIDAY }, 'POST');
    expect(copy.status).toBe(201);
    await expect(copy.json()).resolves.toMatchObject({
      from: THURSDAY,
      day: FRIDAY,
      copied: 1,
    });

    const day = await (await request(server, `/api/day/${FRIDAY}`)).json();
    expect(day.blocks).toHaveLength(1);
    expect(day.blocks[0].title).toBe('Deep work');
  });

  it('refuses a copy onto a sealed day and onto the same day', async () => {
    const server = await boot();
    await request(
      server,
      '/api/blocks',
      { day: THURSDAY, startMin: 540, endMin: 600, title: 'Deep work' },
      'POST',
    );
    // 2026-12-05 has not ended at the fixture clock, so seal 11-30 instead,
    // which has.
    expect((await request(server, `/api/day/${WEDNESDAY}/seal`, undefined, 'POST')).status).toBe(
      200,
    );

    const sealed = await request(
      server,
      `/api/day/${THURSDAY}/copy`,
      { to: WEDNESDAY },
      'POST',
    );
    expect(sealed.status).toBe(409);
    await expect(sealed.json()).resolves.toMatchObject({
      error: 'day_sealed',
      detail: `${WEDNESDAY} is sealed. A sealed day cannot be changed.`,
    });

    const same = await request(server, `/api/day/${THURSDAY}/copy`, { to: THURSDAY }, 'POST');
    expect(same.status).toBe(409);
    await expect(same.json()).resolves.toMatchObject({ error: 'same_day' });
  });

  it('moves through POST /api/blocks/:id/move', async () => {
    const server = await boot();
    // The service sweeps before every request, so a block on a day that has
    // already ended would be sealed under it. Move within the running week
    // instead: Friday is today at the fixture clock.
    const block = await (
      await request(
        server,
        '/api/blocks',
        { day: FRIDAY, startMin: 540, endMin: 600, title: 'Deep work' },
        'POST',
      )
    ).json();

    const moved = await request(server, `/api/blocks/${block.id}/move`, { day: SATURDAY }, 'POST');
    expect(moved.status).toBe(200);
    await expect(moved.json()).resolves.toMatchObject({ id: block.id, day: SATURDAY });

    const friday = await (await request(server, `/api/day/${FRIDAY}`)).json();
    expect(friday.blocks).toEqual([]);
    const saturday = await (await request(server, `/api/day/${SATURDAY}`)).json();
    expect(saturday.blocks).toHaveLength(1);
  });

  it('answers 404 for an unknown block move', async () => {
    const server = await boot();
    const response = await request(server, '/api/blocks/nope/move', { day: FRIDAY }, 'POST');
    expect(response.status).toBe(404);
  });

  it('keeps future-day blocks unjudged (outcome null) in week and day reads (#56)', () => {
    const database = openDb(':memory:');
    try {
      const created = createBlock(
        database,
        { day: SATURDAY, startMin: 0, endMin: 60, title: 'Saturday 00:00' },
        FIXTURE_NOW,
      );
      expect(created.ok).toBe(true);
      const week = readWeekProjection(database, FRIDAY, FIXTURE_NOW);
      expect(week.ok).toBe(true);
      if (!week.ok) return;
      const sat = week.value.days.find((entry) => entry.day === SATURDAY);
      expect(sat?.blocks[0]?.outcome).toBeNull();
    } finally {
      closeDb(database);
    }
  });
});
