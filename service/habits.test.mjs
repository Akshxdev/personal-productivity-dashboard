import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { closeDb, openDb } from './db.mjs';
import { startServer } from './server.mjs';
import { createBlock } from './blocks.mjs';
import { startSession, stopSession } from './sessions.mjs';
import { readDayLog } from './log.mjs';
import { sealDay } from './seal.mjs';
import {
  CLEAN_DAY_COVERAGE,
  cleanDayOf,
  createHabit,
  findHabit,
  readDaySchedule,
  readHabits,
  readHabitsSurface,
  rebuildHabits,
  shiftDay,
  streakFrom,
  updateHabit,
  validateHabitTitle,
  writeHabitTick,
} from './habits.mjs';

/**
 * Habits, clean days and the streak. The streak rule is the owner's, pinned on
 * 2026-12-05: a day with no blocks is OFF and neutral, a scheduled day extends
 * when its criteria are met and breaks them when they are not, and only a
 * sealed day is judged.
 */

/** @type {import('node:sqlite').DatabaseSync | undefined} */
let db;
/** @type {string | undefined} */
let dir;

afterEach(async () => {
  if (db) {
    closeDb(db);
    db = undefined;
  }
  if (dir) {
    await rm(dir, { recursive: true, force: true });
    dir = undefined;
  }
});

async function open() {
  dir = await mkdtemp(join(tmpdir(), 'ppd-habits-'));
  db = openDb(join(dir, 'test.db'));
  return db;
}

/** Local noon: the day key is the calendar date. */
function at(year, month, day, hour = 12, minute = 0) {
  return new Date(year, month - 1, day, hour, minute, 0, 0);
}

/**
 * A block of `duration` minutes at 09:00, worked for `worked` minutes. One
 * closed session, written the way the service writes one: the test never
 * inserts a session row directly.
 *
 * @param {import('node:sqlite').DatabaseSync} database
 * @param {string} day
 * @param {{ planned?: number, worked?: number, startMin?: number, title?: string }} [options]
 */
function schedule(database, day, options = {}) {
  const planned = options.planned ?? 60;
  const worked = options.worked ?? planned;
  const startMin = options.startMin ?? 540;
  const created = createBlock(database, {
    day,
    startMin,
    endMin: startMin + planned,
    title: options.title ?? `Block on ${day}`,
  });
  expect(created.ok).toBe(true);
  const block = /** @type {{ ok: true, block: { id: string } }} */ (created).block;

  if (worked > 0) {
    const start = new Date(`${day}T09:00:00`);
    const startInstant = new Date(start.getTime() + (startMin - 540) * 60_000);
    const endInstant = new Date(startInstant.getTime() + worked * 60_000);
    const started = startSession(database, block.id, startInstant);
    expect(started?.ok).toBe(true);
    const stopped = stopSession(database, block.id, endInstant);
    expect(stopped?.ok).toBe(true);
  }

  return block.id;
}

/** A sealed day, sealed the way the service seals one. */
function seal(database, day) {
  const result = sealDay(database, day, at(2026, 12, 20));
  expect(result.ok).toBe(true);
}

/**
 * Build a run of days from a compact plan. Each entry is a whole day:
 * `{ met: true }`, `{ met: false }` or `{ off: true }`.
 *
 * @param {import('node:sqlite').DatabaseSync} database
 * @param {string} firstDay
 * @param {Array<{ met?: boolean, off?: boolean }>} plan
 * @returns {string[]} the day keys, oldest first
 */
function history(database, firstDay, plan) {
  /** @type {string[]} */
  const days = [];
  let day = firstDay;
  for (const entry of plan) {
    days.push(day);
    if (entry.off === true) {
      // An off day has no plan at all.
    } else if (entry.met === true) {
      schedule(database, day, { planned: 60, worked: 60 });
    } else {
      // Scheduled and not met: a block is planned and nothing is worked.
      schedule(database, day, { planned: 60, worked: 0 });
    }
    day = shiftDay(day, 1);
  }
  for (const key of days) seal(database, key);
  return days;
}

/** The surface for the day after the last entry: every entry is sealed. */
function surfaceAfter(database, lastDay) {
  const today = shiftDay(lastDay, 1);
  return readHabitsSurface(database, today, at(2026, 12, 20));
}

describe('the streak rule', () => {
  it('three met days, then an off day, then a met day is 4', async () => {
    const database = await open();
    const days = history(database, '2026-12-01', [
      { met: true },
      { met: true },
      { met: true },
      { off: true },
      { met: true },
    ]);
    const surface = surfaceAfter(database, days[days.length - 1]);
    expect(surface.streak.current).toBe(4);
    expect(surface.streak.best).toBe(4);
  });

  it('three met days, then an off day, then a failed day is 0', async () => {
    const database = await open();
    const days = history(database, '2026-12-01', [
      { met: true },
      { met: true },
      { met: true },
      { off: true },
      { met: false },
    ]);
    const surface = surfaceAfter(database, days[days.length - 1]);
    expect(surface.streak.current).toBe(0);
    // The run that happened is still the best one.
    expect(surface.streak.best).toBe(3);
  });

  it('a week of off days leaves the streak unchanged', async () => {
    const database = await open();
    const days = history(database, '2026-12-01', [{ met: true }, { met: true }]);
    // Seven empty days after the run. They are sealed, and they are off.
    let day = shiftDay(days[days.length - 1], 1);
    const offDays = [];
    for (let index = 0; index < 7; index += 1) {
      offDays.push(day);
      seal(database, day);
      day = shiftDay(day, 1);
    }
    expect(offDays).toHaveLength(7);

    const surface = surfaceAfter(database, offDays[offDays.length - 1]);
    expect(surface.streak.current).toBe(2);
    expect(surface.streak.best).toBe(2);
  });

  it('the first scheduled day after an empty history starts at 1', async () => {
    const database = await open();
    const days = history(database, '2026-12-01', [{ met: true }]);
    const surface = surfaceAfter(database, days[0]);
    expect(surface.streak.current).toBe(1);
    expect(surface.streak.best).toBe(1);
  });

  it('a day that cannot be judged yet neither extends nor breaks', () => {
    const result = streakFrom([
      { day: '2026-12-01', scheduled: true, judged: true, met: true },
      { day: '2026-12-02', scheduled: true, judged: false, met: false },
    ]);
    // The unsealed running day is skipped: the streak is still the run that
    // ended at the last judged day, not zero.
    expect(result.current).toBe(1);
  });

  it('the running day never breaks a streak, even after its blocks are over', async () => {
    const database = await open();
    const days = history(database, '2026-12-01', [{ met: true }, { met: true }]);
    const today = shiftDay(days[days.length - 1], 1);
    // Today has a block that has already ended, unworked, and the day is not
    // sealed. The clock alone must not break the run: the seal is the judge.
    schedule(database, today, { planned: 60, worked: 0 });

    // The clock is on the same day, so the day on screen is genuinely today.
    const surface = readHabitsSurface(database, today, at(2026, 12, 3, 12));
    expect(surface.streak.current).toBe(2);
    const entry = surface.days.find((day) => day.day === today);
    expect(entry).toMatchObject({ scheduled: true, sealed: false, judged: false, clean: false });
  });

  it('the running day extends once it already meets the criteria', async () => {
    const database = await open();
    const days = history(database, '2026-12-01', [{ met: true }]);
    const today = shiftDay(days[0], 1);
    // Today is planned and fully worked, but not sealed: the day is in the
    // future of the injected clock, so every block has ended.
    schedule(database, today, { planned: 60, worked: 60 });

    const surface = readHabitsSurface(database, today, at(2026, 12, 3, 12));
    expect(surface.streak.current).toBe(2);
  });

  it('an off day between two met days is skipped, not counted', async () => {
    const database = await open();
    const days = history(database, '2026-12-01', [
      { met: true },
      { off: true },
      { met: true },
    ]);
    const surface = surfaceAfter(database, days[days.length - 1]);
    expect(surface.streak.current).toBe(2);
    expect(surface.days.filter((entry) => entry.scheduled)).toHaveLength(2);
  });

  it('names the last judged day so a zero streak can say why', async () => {
    const database = await open();
    const days = history(database, '2026-12-01', [
      { met: true },
      { off: true },
      { met: false },
    ]);
    const surface = surfaceAfter(database, days[days.length - 1]);
    expect(surface.streak.current).toBe(0);
    expect(surface.lastJudgedDay).toBe(days[days.length - 1]);
  });

  it('has no judged day before the first scheduled day', async () => {
    const database = await open();
    // A sealed off day is not judged by the streak: there was nothing to judge.
    seal(database, '2026-12-01');
    const surface = readHabitsSurface(database, '2026-12-02', at(2026, 12, 20));
    expect(surface.streak).toEqual({ current: 0, best: 0 });
    expect(surface.lastJudgedDay).toBeNull();
  });

  it('reports the last judged day from the one streak walk', () => {
    const result = streakFrom([
      { day: '2026-12-01', scheduled: true, judged: true, met: true },
      { day: '2026-12-02', scheduled: false, judged: true, met: false },
      { day: '2026-12-03', scheduled: true, judged: true, met: false },
      { day: '2026-12-04', scheduled: true, judged: false, met: true },
    ]);
    expect(result.lastJudgedDay).toBe('2026-12-03');
  });
});

describe('the completion criteria are one constant', () => {
  it('is the ticket body number, named once', () => {
    expect(CLEAN_DAY_COVERAGE).toBe(0.9);
  });

  it('treats exactly 0.9 coverage as met and one minute less as not met', () => {
    const exact = cleanDayOf(
      { scheduled: true, busy: [{ endMin: 600, coverage: CLEAN_DAY_COVERAGE }] },
      { sealed: true, isToday: false, nowMinutes: 0 },
    );
    expect(exact.met).toBe(true);
    expect(exact.belowThreshold).toBe(0);

    // 89 of 100 minutes is 0.89: one minute short of the boundary.
    const short = cleanDayOf(
      { scheduled: true, busy: [{ endMin: 600, coverage: 89 / 100 }] },
      { sealed: true, isToday: false, nowMinutes: 0 },
    );
    expect(short.met).toBe(false);
    expect(short.belowThreshold).toBe(1);
  });

  it('counts a missed block as a fail even when another block is perfect', () => {
    const result = cleanDayOf(
      {
        scheduled: true,
        busy: [
          { endMin: 600, coverage: 1 },
          { endMin: 700, coverage: 0 },
        ],
      },
      { sealed: true, isToday: false, nowMinutes: 0 },
    );
    expect(result.met).toBe(false);
    expect(result.misses).toBe(1);
  });

  it('a day with blocks and no sessions is a fail', async () => {
    const database = await open();
    schedule(database, '2026-12-02', { planned: 60, worked: 0 });
    seal(database, '2026-12-02');
    const surface = readHabitsSurface(database, '2026-12-03', at(2026, 12, 20));
    const day = surface.days.find((entry) => entry.day === '2026-12-02');
    expect(day).toMatchObject({ scheduled: true, judged: true, clean: false, misses: 1 });
  });

  it('a sealed day with no blocks is off, not a zero', async () => {
    const database = await open();
    seal(database, '2026-12-02');
    const surface = readHabitsSurface(database, '2026-12-03', at(2026, 12, 20));
    const day = surface.days.find((entry) => entry.day === '2026-12-02');
    expect(day).toMatchObject({ scheduled: false, sealed: true, clean: false });
  });
});

describe('the day schedule read', () => {
  it('says a day with nothing planned is not scheduled', async () => {
    const database = await open();
    expect(readDaySchedule(database, '2026-12-02')).toEqual({ scheduled: false, busy: [] });
  });

  it('is scheduled by planned minutes, not by a session', async () => {
    const database = await open();
    schedule(database, '2026-12-02', { planned: 60, worked: 0 });
    const read = readDaySchedule(database, '2026-12-02');
    expect(read.scheduled).toBe(true);
    expect(read.busy[0]?.coverage).toBe(0);
  });

  it('derives coverage from the closed sessions', async () => {
    const database = await open();
    schedule(database, '2026-12-02', { planned: 60, worked: 30 });
    const read = readDaySchedule(database, '2026-12-02');
    expect(read.busy[0]?.coverage).toBeCloseTo(0.5);
  });
});

describe('habits are their own ticks', () => {
  it('creates a habit and reads it back', async () => {
    const database = await open();
    const created = createHabit(database, { title: '  Read 20 pages ' });
    expect(created.ok).toBe(true);
    const habit = /** @type {{ ok: true, habit: { id: string, title: string, order: number } }} */ (
      created
    ).habit;
    expect(habit.title).toBe('Read 20 pages');
    expect(habit.order).toBe(0);
    expect(readHabits(database)).toHaveLength(1);
  });

  it('refuses an empty title', () => {
    expect(validateHabitTitle('   ').ok).toBe(false);
  });

  it('refuses a tick on a habit that does not exist', async () => {
    const database = await open();
    const result = writeHabitTick(database, {
      habitId: 'no-such-habit',
      day: '2026-12-02',
      ticked: true,
    });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toBe('habit_not_found');
    expect(result.ok === false && result.status).toBe(404);
  });

  it('records a tick once, even when it is sent twice', async () => {
    const database = await open();
    const created = createHabit(database, { title: 'Walk before nine' });
    const habitId = /** @type {{ habit: { id: string } }} */ (created).habit.id;

    const first = writeHabitTick(
      database,
      { habitId, day: '2026-12-02', ticked: true },
      at(2026, 12, 2),
    );
    expect(first.ok).toBe(true);
    expect(first.ok === true && first.changed).toBe(true);

    const again = writeHabitTick(
      database,
      { habitId, day: '2026-12-02', ticked: true },
      at(2026, 12, 2),
    );
    expect(again.ok).toBe(true);
    expect(again.ok === true && again.changed).toBe(false);

    // One fact, one row: a double click is not two ticks.
    const rows = database
      .prepare('SELECT COUNT(*) AS count FROM habit_ticks WHERE habit_id = ?')
      .get(habitId);
    expect(Number(rows?.count)).toBe(1);
    const events = database
      .prepare("SELECT COUNT(*) AS count FROM events WHERE type = 'habit_ticked'")
      .all();
    expect(Number(events[0]?.count)).toBe(1);
  });

  it('untick removes the tick and keeps both facts in the log', async () => {
    const database = await open();
    const created = createHabit(database, { title: 'No phone at desk' });
    const habitId = /** @type {{ habit: { id: string } }} */ (created).habit.id;

    writeHabitTick(database, { habitId, day: '2026-12-02', ticked: true }, at(2026, 12, 2));
    const unticked = writeHabitTick(
      database,
      { habitId, day: '2026-12-02', ticked: false },
      at(2026, 12, 2),
    );
    expect(unticked.ok).toBe(true);
    expect(unticked.ok === true && unticked.surface.habits[0]?.ticks).toEqual([]);

    const log = readDayLog(database, '2026-12-02', at(2026, 12, 20));
    const sentences = log.entries.map((entry) => entry.sentence);
    expect(sentences).toContain('Ticked "No phone at desk"');
    expect(sentences).toContain('Unticked "No phone at desk"');
  });

  it('refuses to edit a sealed day', async () => {
    const database = await open();
    const created = createHabit(database, { title: 'Read 20 pages' });
    const habitId = /** @type {{ habit: { id: string } }} */ (created).habit.id;
    seal(database, '2026-12-02');

    const ticked = writeHabitTick(database, { habitId, day: '2026-12-02', ticked: true });
    expect(ticked.ok).toBe(false);
    expect(ticked.ok === false && ticked.error).toBe('day_sealed');
    expect(ticked.ok === false && ticked.status).toBe(409);
  });

  it('is not a block: ticking a habit leaves the plan and its coverage alone', async () => {
    const database = await open();
    const created = createHabit(database, { title: 'Read 20 pages' });
    const habitId = /** @type {{ habit: { id: string } }} */ (created).habit.id;

    // Half the planned work is done: a tick must not add a block, a minute or
    // a fraction of coverage to the day it names.
    schedule(database, '2026-12-02', { planned: 60, worked: 30 });
    const before = readDaySchedule(database, '2026-12-02');
    expect(before.busy[0]?.coverage).toBeCloseTo(0.5);

    writeHabitTick(database, { habitId, day: '2026-12-02', ticked: true }, at(2026, 12, 2));

    const after = readDaySchedule(database, '2026-12-02');
    expect(after).toEqual(before);
    const blocks = database.prepare('SELECT COUNT(*) AS count FROM blocks').get();
    expect(Number(blocks?.count)).toBe(1);
  });

  it('retires a habit without losing its ticks', async () => {
    const database = await open();
    const created = createHabit(database, { title: 'Read 20 pages' });
    const habitId = /** @type {{ habit: { id: string } }} */ (created).habit.id;
    writeHabitTick(database, { habitId, day: '2026-12-02', ticked: true }, at(2026, 12, 2));

    const retired = updateHabit(database, habitId, { retire: true }, at(2026, 12, 3));
    expect(retired?.ok).toBe(true);
    expect(findHabit(database, habitId)?.retiredAt).not.toBeNull();

    const surface = readHabitsSurface(database, '2026-12-03', at(2026, 12, 20));
    expect(surface.habits[0]?.ticks).toEqual(['2026-12-02']);

    // A retired habit takes no new ticks, and is not deleted.
    const ticked = writeHabitTick(database, { habitId, day: '2026-12-03', ticked: true });
    expect(ticked.ok).toBe(false);
    expect(ticked.ok === false && ticked.error).toBe('habit_retired');
  });

  it('renames a habit and records the rename', async () => {
    const database = await open();
    const created = createHabit(database, { title: 'Read 20 pages' });
    const habitId = /** @type {{ habit: { id: string } }} */ (created).habit.id;

    const renamed = updateHabit(database, habitId, { title: 'Read 30 pages' }, at(2026, 12, 3));
    expect(renamed?.ok).toBe(true);
    expect(findHabit(database, habitId)?.title).toBe('Read 30 pages');

    const log = readDayLog(database, '2026-12-03', at(2026, 12, 20));
    expect(log.entries.some((entry) => entry.sentence.includes('Renamed the habit'))).toBe(true);
  });

  it('refuses duplicate active habit names (case-insensitive) but allows reusing a retired name', async () => {
    const database = await open();
    const first = createHabit(database, { title: 'Drink Water' });
    expect(first.ok).toBe(true);
    const firstId = /** @type {{ habit: { id: string } }} */ (first).habit.id;

    const dup = createHabit(database, { title: '  drink water  ' });
    expect(dup.ok).toBe(false);
    expect(dup.ok === false && dup.error).toBe('duplicate_habit');
    expect(dup.ok === false && dup.status).toBe(409);

    const second = createHabit(database, { title: 'Read' });
    expect(second.ok).toBe(true);
    const secondId = /** @type {{ habit: { id: string } }} */ (second).habit.id;
    const dupRename = updateHabit(database, secondId, { title: 'DRINK WATER' });
    expect(dupRename?.ok).toBe(false);
    expect(dupRename && !dupRename.ok && dupRename.error).toBe('duplicate_habit');

    // Renaming a habit to the same name with different casing is allowed.
    const recase = updateHabit(database, firstId, { title: 'Drink water' });
    expect(recase?.ok).toBe(true);

    // Retiring frees the name for a new standing habit.
    expect(updateHabit(database, firstId, { retire: true })?.ok).toBe(true);
    const reused = createHabit(database, { title: 'Drink Water' });
    expect(reused.ok).toBe(true);
  });

  it('answers a surface with no habits defined', async () => {
    const database = await open();
    const surface = readHabitsSurface(database, '2026-12-03', at(2026, 12, 20));
    expect(surface.habits).toEqual([]);
    expect(surface.days).toHaveLength(7);
    expect(surface.streak).toEqual({ current: 0, best: 0 });
  });

  it('draws seven days ending on the requested day', async () => {
    const database = await open();
    const surface = readHabitsSurface(database, '2026-12-03', at(2026, 12, 20));
    expect(surface.window).toEqual({ from: '2026-11-27', to: '2026-12-03' });
    expect(surface.days.map((entry) => entry.day)).toEqual([
      '2026-11-27',
      '2026-11-28',
      '2026-11-29',
      '2026-11-30',
      '2026-12-01',
      '2026-12-02',
      '2026-12-03',
    ]);
  });

  it('rebuilds the whole projection from the log', async () => {
    const database = await open();
    const created = createHabit(database, { title: 'Read 20 pages' });
    const habitId = /** @type {{ habit: { id: string } }} */ (created).habit.id;
    writeHabitTick(database, { habitId, day: '2026-12-02', ticked: true }, at(2026, 12, 2));
    writeHabitTick(database, { habitId, day: '2026-12-03', ticked: true }, at(2026, 12, 3));
    writeHabitTick(database, { habitId, day: '2026-12-03', ticked: false }, at(2026, 12, 3));

    database.prepare('DELETE FROM habit_ticks').run();
    database.prepare('DELETE FROM habits').run();

    const rebuilt = rebuildHabits(database);
    expect(rebuilt.value).toBeGreaterThan(0);

    const habits = readHabits(database);
    expect(habits).toHaveLength(1);
    expect(habits[0]?.title).toBe('Read 20 pages');

    const rows = database
      .prepare('SELECT day FROM habit_ticks WHERE habit_id = ? ORDER BY day')
      .all(habitId);
    expect(rows.map((row) => String(row.day))).toEqual(['2026-12-02']);
  });

  it('keeps a habit tick on its own day across a 05:00 boundary', async () => {
    const database = await open();
    const created = createHabit(database, { title: 'Walk before nine' });
    const habitId = /** @type {{ habit: { id: string } }} */ (created).habit.id;

    // 04:59 belongs to the day that began yesterday; 05:00 begins today.
    const beforeBoundary = at(2026, 12, 3, 4, 59);
    const afterBoundary = at(2026, 12, 3, 5, 0);
    expect(shiftDay('2026-12-02', 0)).toBe('2026-12-02');

    writeHabitTick(database, { habitId, day: '2026-12-02', ticked: true }, beforeBoundary);
    writeHabitTick(database, { habitId, day: '2026-12-03', ticked: true }, afterBoundary);

    const surface = readHabitsSurface(database, '2026-12-03', afterBoundary);
    expect(surface.habits[0]?.ticks).toEqual(['2026-12-02', '2026-12-03']);
    expect(surface.days.find((entry) => entry.day === '2026-12-02')?.ticks[habitId]).toBe(true);
    expect(surface.days.find((entry) => entry.day === '2026-12-03')?.ticks[habitId]).toBe(true);
  });
});

describe('the habits HTTP surface', () => {
  /** @type {Awaited<ReturnType<typeof startServer>> | undefined} */
  let app;
  /** @type {string | undefined} */
  let httpDir;

  afterEach(async () => {
    if (app) {
      await app.close();
      app = undefined;
    }
    if (httpDir) {
      await rm(httpDir, { recursive: true, force: true });
      httpDir = undefined;
    }
  });

  async function bootHttp() {
    httpDir = await mkdtemp(join(tmpdir(), 'ppd-habits-http-'));
    app = await startServer({
      dbPath: join(httpDir, 'test.db'),
      port: 0,
      now: () => new Date(2026, 11, 10, 12, 0, 0, 0),
    });
    return app;
  }

  function post(url, body) {
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  function patch(url, body) {
    return fetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('reads an empty surface as habits: [], seven days and a zero streak', async () => {
    const server = await bootHttp();
    const response = await fetch(`${server.url}/api/habits`);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      today: '2026-12-10',
      habits: [],
      streak: { current: 0, best: 0 },
      lastJudgedDay: null,
    });
  });

  it('creates a habit, ticks it and answers the derived surface', async () => {
    const server = await bootHttp();
    const created = await post(`${server.url}/api/habits`, { title: 'Read 20 pages' });
    expect(created.status).toBe(201);
    const habit = await created.json();

    const ticked = await post(`${server.url}/api/habits/ticks`, {
      habitId: habit.id,
      day: '2026-12-10',
      ticked: true,
    });
    expect(ticked.status).toBe(200);
    const surface = await ticked.json();
    expect(surface.habits[0]).toMatchObject({ id: habit.id, ticks: ['2026-12-10'] });
    expect(surface.days.find((day) => day.day === '2026-12-10').ticks[habit.id]).toBe(true);
  });

  it('answers 404 for a tick on a habit that does not exist', async () => {
    const server = await bootHttp();
    const response = await post(`${server.url}/api/habits/ticks`, {
      habitId: 'nope',
      day: '2026-12-10',
      ticked: true,
    });
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ error: 'habit_not_found' });
  });

  it('refuses a tick on a sealed day', async () => {
    const server = await bootHttp();
    const habit = await (await post(`${server.url}/api/habits`, { title: 'Walk' })).json();
    // 2026-12-09 has ended. Sealing is the service's catch-up, and this test
    // asks for it rather than assuming boot timing.
    seal(server.db, '2026-12-09');
    const response = await post(`${server.url}/api/habits/ticks`, {
      habitId: habit.id,
      day: '2026-12-09',
      ticked: true,
    });
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: 'day_sealed' });
  });

  it('refuses an invalid tick body and an invalid day', async () => {
    const server = await bootHttp();
    const habit = await (await post(`${server.url}/api/habits`, { title: 'Walk' })).json();

    const badTick = await post(`${server.url}/api/habits/ticks`, {
      habitId: habit.id,
      day: '2026-12-10',
      ticked: 'yes',
    });
    expect(badTick.status).toBe(400);

    const badDay = await post(`${server.url}/api/habits/ticks`, {
      habitId: habit.id,
      day: '2026-02-30',
      ticked: true,
    });
    expect(badDay.status).toBe(400);
  });

  it('refuses an empty habit title', async () => {
    const server = await bootHttp();
    const response = await post(`${server.url}/api/habits`, { title: '  ' });
    expect(response.status).toBe(400);
  });

  it('answers 405 for a method a path does not take, and 404 for a delete', async () => {
    const server = await bootHttp();
    const created = await (await post(`${server.url}/api/habits`, { title: 'Walk' })).json();

    const put = await fetch(`${server.url}/api/habits`, { method: 'PUT' });
    expect(put.status).toBe(405);

    const deleted = await fetch(`${server.url}/api/habits/${created.id}`, { method: 'DELETE' });
    expect(deleted.status).toBe(404);
    await expect(deleted.json()).resolves.toMatchObject({ error: 'not_found' });
  });

  it('retires a habit through PATCH and keeps its ticks', async () => {
    const server = await bootHttp();
    const created = await (await post(`${server.url}/api/habits`, { title: 'Walk' })).json();
    await post(`${server.url}/api/habits/ticks`, {
      habitId: created.id,
      day: '2026-12-10',
      ticked: true,
    });

    const retired = await patch(`${server.url}/api/habits/${created.id}`, { retire: true });
    expect(retired.status).toBe(200);
    const retiredHabit = await retired.json();
    expect(retiredHabit).toMatchObject({ id: created.id });
    expect(retiredHabit.retiredAt).not.toBeNull();

    const surface = await (await fetch(`${server.url}/api/habits`)).json();
    expect(surface.habits[0].ticks).toEqual(['2026-12-10']);
  });

  it('answers 404 when patching a habit that does not exist', async () => {
    const server = await bootHttp();
    const response = await patch(`${server.url}/api/habits/nope`, { title: 'X' });
    expect(response.status).toBe(404);
  });

  it('rebuilds the habit projections from the log over HTTP', async () => {
    const server = await bootHttp();
    const habit = await (await post(`${server.url}/api/habits`, { title: 'Read' })).json();
    await post(`${server.url}/api/habits/ticks`, {
      habitId: habit.id,
      day: '2026-12-10',
      ticked: true,
    });

    server.db.prepare('DELETE FROM habit_ticks').run();
    server.db.prepare('DELETE FROM habits').run();

    const rebuilt = await post(`${server.url}/api/habits/rebuild`, {});
    expect(rebuilt.status).toBe(200);
    const body = await rebuilt.json();
    expect(body.rebuilt).toBeGreaterThan(0);

    const surface = await (await fetch(`${server.url}/api/habits`)).json();
    expect(surface.habits[0]).toMatchObject({ id: habit.id, ticks: ['2026-12-10'] });
  });

  it('answers 400 for a malformed day on the read', async () => {
    const server = await bootHttp();
    const response = await fetch(`${server.url}/api/habits?day=2026-13-01`);
    expect(response.status).toBe(400);
  });
});

describe('future days are never judged by streak (#56)', () => {
  it('never marks a future day clean/failed or advances lastJudgedDay when viewing tomorrow', async () => {
    const database = await open();
    // Yesterday (Dec 10) was clean and sealed; today is Friday Dec 11 at 20:06.
    schedule(database, '2026-12-10', { planned: 60, worked: 60 });
    sealDay(database, '2026-12-10', at(2026, 12, 11, 20, 6));

    // User defers a block to Saturday Dec 12 00:00-01:00 and navigates to Dec 12.
    schedule(database, '2026-12-12', { startMin: 0, planned: 60, worked: 0 });
    const friday2006 = at(2026, 12, 11, 20, 6);

    const onFuture = readHabitsSurface(database, '2026-12-12', friday2006);
    expect(onFuture.streak).toEqual({ current: 1, best: 1 });
    expect(onFuture.lastJudgedDay).toBe('2026-12-10');
    const dec12 = onFuture.days.find((entry) => entry.day === '2026-12-12');
    expect(dec12).toMatchObject({
      day: '2026-12-12',
      scheduled: true,
      sealed: false,
      clean: false,
      judged: false,
      misses: 0,
    });
  });

  it('cleanDayOf never judges a future day even when scheduled with 0 coverage', () => {
    expect(
      cleanDayOf(
        { scheduled: true, busy: [{ endMin: 60, coverage: 0 }] },
        { sealed: false, isToday: false, isFuture: true, nowMinutes: 1206 },
      ),
    ).toEqual({ judged: false, met: false, misses: 0, belowThreshold: 0 });
  });
});
