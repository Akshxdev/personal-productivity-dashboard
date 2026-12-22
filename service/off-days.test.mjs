import { afterEach, describe, expect, it } from 'vitest';
import { closeDb, openDb } from './db.mjs';
import { createBlock, rebuildDay, updateBlock } from './blocks.mjs';
import { addDays } from './day.mjs';
import { appendEvent, withEventActor } from './events.mjs';
import { createIdea, pickIdea } from './ideas.mjs';
import {
  readBacklog,
  rebuildBacklog,
  rescheduleBacklogItem,
  sweepMissedBacklog,
} from './backlog.mjs';
import { readDayLog } from './log.mjs';
import {
  isDayMarkedOff,
  markDayOff,
  markedOffDays,
  unmarkDayOff,
} from './off-days.mjs';
import { isDaySealed, sealDay } from './seal.mjs';
import { startSession, stopSession } from './sessions.mjs';
import { readWeekProjection, copyDayPlan, moveBlockToDay } from './week.mjs';
import { readMonthProjection } from './month.mjs';
import { readHabitsSurface } from './habits.mjs';
import { startUrgent } from './interrupt.mjs';
import { startServer } from './server.mjs';

/** @type {import('node:sqlite').DatabaseSync | undefined} */
let db;
/** @type {Awaited<ReturnType<typeof startServer>> | undefined} */
let app;

afterEach(async () => {
  if (app) {
    await app.close();
    app = undefined;
  }
  if (db) {
    closeDb(db);
    db = undefined;
  }
});

function freshDb() {
  db = openDb(':memory:');
  return db;
}

/** Local noon: the day key is the calendar date. */
function at(year, month, day, hour = 12, minute = 0) {
  return new Date(year, month - 1, day, hour, minute, 0, 0);
}

const NOW = at(2026, 12, 4, 12, 0);
const DAY = '2026-12-04';

function seedBlock(database, day, startMin = 540, endMin = 600, title = 'Planned') {
  const created = createBlock(database, { day, startMin, endMin, title }, NOW);
  expect(created.ok).toBe(true);
  return /** @type {{ ok: true, block: { id: string } }} */ (created).block;
}

function events(database, type) {
  return database
    .prepare('SELECT day, payload FROM events WHERE type = ? ORDER BY at, rowid')
    .all(type)
    .map((row) => ({ day: String(row.day), payload: JSON.parse(String(row.payload)) }));
}

describe('explicit Off days are event-sourced and reversible', () => {
  it('marks and resumes a day with day_marked_off / day_unmarked_off events', () => {
    const database = freshDb();
    expect(isDayMarkedOff(database, DAY)).toBe(false);

    const marked = markDayOff(database, DAY, {}, NOW);
    expect(marked).toMatchObject({
      ok: true,
      day: DAY,
      markedOff: true,
      alreadyMarked: false,
      movedToBacklog: 0,
    });
    expect(isDayMarkedOff(database, DAY)).toBe(true);
    expect(events(database, 'day_marked_off')).toEqual([
      { day: DAY, payload: { day: DAY } },
    ]);

    const again = markDayOff(database, DAY, {}, NOW);
    expect(again).toMatchObject({ ok: true, alreadyMarked: true });
    expect(events(database, 'day_marked_off')).toHaveLength(1);

    const resumed = unmarkDayOff(database, DAY, NOW);
    expect(resumed).toMatchObject({
      ok: true,
      day: DAY,
      markedOff: false,
      alreadyUnmarked: false,
    });
    expect(isDayMarkedOff(database, DAY)).toBe(false);
    expect(events(database, 'day_unmarked_off')).toEqual([
      { day: DAY, payload: { day: DAY } },
    ]);

    const resumedAgain = unmarkDayOff(database, DAY, NOW);
    expect(resumedAgain).toMatchObject({ ok: true, alreadyUnmarked: true });
    expect(events(database, 'day_unmarked_off')).toHaveLength(1);
  });

  it('lets the latest event by (hlc/at, id) win when timestamps tie', () => {
    const database = freshDb();
    const stamp = NOW.toISOString();
    const insert = database.prepare(
      'INSERT INTO events (id, at, day, type, payload) VALUES (?, ?, ?, ?, ?)',
    );

    insert.run(
      '01900000-0000-7000-8000-000000000001',
      stamp,
      DAY,
      'day_marked_off',
      JSON.stringify({ day: DAY }),
    );
    expect(isDayMarkedOff(database, DAY)).toBe(true);

    insert.run(
      '01900000-0000-7000-8000-000000000002',
      stamp,
      DAY,
      'day_unmarked_off',
      JSON.stringify({ day: DAY }),
    );
    expect(isDayMarkedOff(database, DAY)).toBe(false);

    insert.run(
      '01900000-0000-7000-8000-000000000003',
      stamp,
      DAY,
      'day_marked_off',
      JSON.stringify({ day: DAY }),
    );
    expect(isDayMarkedOff(database, DAY)).toBe(true);

    const other = addDays(DAY, 1);
    markDayOff(database, other, {}, at(2026, 12, 4, 13));
    expect([...markedOffDays(database, '2026-12-01', '2026-12-10')].sort()).toEqual(
      [DAY, other].sort(),
    );
  });

  it('refuses an invalid day key', () => {
    const database = freshDb();
    expect(markDayOff(database, '2026-02-30', {}, NOW)).toMatchObject({
      ok: false,
      error: 'invalid_day',
    });
    expect(unmarkDayOff(database, 'not-a-day', NOW)).toMatchObject({
      ok: false,
      error: 'invalid_day',
    });
  });

  it('refuses marking or resuming a sealed day', () => {
    const database = freshDb();
    expect(sealDay(database, '2026-12-02', NOW).ok).toBe(true);
    expect(isDaySealed(database, '2026-12-02')).toBe(true);

    expect(markDayOff(database, '2026-12-02', {}, NOW)).toMatchObject({
      ok: false,
      error: 'day_sealed',
      status: 409,
    });
    expect(unmarkDayOff(database, '2026-12-02', NOW)).toMatchObject({
      ok: false,
      error: 'day_sealed',
      status: 409,
    });
    expect(events(database, 'day_marked_off')).toHaveLength(0);
    expect(events(database, 'day_unmarked_off')).toHaveLength(0);
  });

  it('records the actor written by withEventActor', () => {
    const database = freshDb();
    withEventActor('agent', () => markDayOff(database, DAY, {}, NOW));
    withEventActor('agent', () => unmarkDayOff(database, DAY, NOW));

    expect(events(database, 'day_marked_off')[0]?.payload).toMatchObject({
      day: DAY,
      actor: 'agent',
    });
    expect(events(database, 'day_unmarked_off')[0]?.payload).toMatchObject({
      day: DAY,
      actor: 'agent',
    });

    const log = readDayLog(database, DAY, NOW);
    const marked = log.entries.find((entry) => entry.type === 'day_marked_off');
    const resumed = log.entries.find((entry) => entry.type === 'day_unmarked_off');
    expect(marked).toMatchObject({
      sentence: 'Marked day as off',
      actor: 'agent',
    });
    expect(resumed).toMatchObject({
      sentence: 'Resumed day',
      actor: 'agent',
    });
  });
});

describe('marking a day with planned blocks', () => {
  it('answers day_has_blocks with the count and changes nothing', () => {
    const database = freshDb();
    seedBlock(database, DAY, 540, 600, 'One');
    seedBlock(database, DAY, 660, 720, 'Two');

    const result = markDayOff(database, DAY, {}, NOW);
    expect(result).toMatchObject({
      ok: false,
      error: 'day_has_blocks',
      status: 409,
      blockCount: 2,
    });
    expect(isDayMarkedOff(database, DAY)).toBe(false);
    expect(database.prepare('SELECT COUNT(*) AS n FROM blocks WHERE day = ?').get(DAY).n).toBe(2);
    expect(events(database, 'day_marked_off')).toHaveLength(0);
  });

  it('refuses with session_running while a session is active', () => {
    const database = freshDb();
    const block = seedBlock(database, DAY, 540, 600, 'Running');
    expect(startSession(database, block.id, NOW)?.ok).toBe(true);

    const result = markDayOff(database, DAY, { movePlannedToBacklog: true }, NOW);
    expect(result).toMatchObject({
      ok: false,
      error: 'session_running',
      status: 409,
    });
    expect(isDayMarkedOff(database, DAY)).toBe(false);
    expect(database.prepare('SELECT COUNT(*) AS n FROM blocks WHERE day = ?').get(DAY).n).toBe(1);
    expect(readBacklog(database)).toHaveLength(0);
  });

  it('moves every planned block to the backlog and clears the day in one transaction', () => {
    const database = freshDb();
    const first = seedBlock(database, DAY, 540, 600, 'First');
    const second = seedBlock(database, DAY, 660, 720, 'Second');

    const result = markDayOff(database, DAY, { movePlannedToBacklog: true }, NOW);
    expect(result).toMatchObject({
      ok: true,
      day: DAY,
      markedOff: true,
      movedToBacklog: 2,
    });
    expect(isDayMarkedOff(database, DAY)).toBe(true);
    expect(database.prepare('SELECT COUNT(*) AS n FROM blocks WHERE day = ?').get(DAY).n).toBe(0);

    const backlog = readBacklog(database);
    expect(backlog).toHaveLength(2);
    expect(backlog.map((item) => item.blockId).sort()).toEqual([first.id, second.id].sort());
    for (const item of backlog) {
      expect(item).toMatchObject({ cause: 'interrupted', status: 'open' });
    }
    expect(events(database, 'block_interrupted')).toHaveLength(2);
    expect(events(database, 'block_removed')).toHaveLength(2);
    expect(events(database, 'day_marked_off')).toHaveLength(1);

    // Replay is the proof: rebuilding both projections from the log restores
    // the empty plan and the same backlog items.
    expect(rebuildDay(database, DAY).ok).toBe(true);
    expect(rebuildBacklog(database).ok).toBe(true);
    expect(database.prepare('SELECT COUNT(*) AS n FROM blocks WHERE day = ?').get(DAY).n).toBe(0);
    expect(readBacklog(database).map((item) => item.blockId).sort()).toEqual(
      [first.id, second.id].sort(),
    );
    expect(isDayMarkedOff(database, DAY)).toBe(true);
  });

  it('ignores interrupted blocks when counting or sweeping blocks on markDayOff', () => {
    const database = freshDb();
    const first = seedBlock(database, DAY, 540, 600, 'Active One');
    expect(startSession(database, first.id, NOW)?.ok).toBe(true);

    // Send `Active One` to backlog via urgent interruption, then end `Urgent A`.
    const step1 = startUrgent(
      database,
      { title: 'Urgent A', resolution: 'backlog', interruptId: 'int-1' },
      new Date('2026-12-04T09:15:00Z'),
    );
    expect(step1.ok).toBe(true);

    const step2 = startUrgent(
      database,
      { title: 'Urgent B', resolution: 'end', interruptId: 'int-2' },
      new Date('2026-12-04T09:30:00Z'),
    );
    expect(step2.ok).toBe(true);
    expect(stopSession(database, step2.block.id, new Date('2026-12-04T09:35:00Z')).ok).toBe(true);

    // Only Urgent B is active on the day; Active One (backlog) and Urgent A (ended) are interrupted.
    const refused = markDayOff(database, DAY, {}, NOW);
    expect(refused).toMatchObject({
      ok: false,
      error: 'day_has_blocks',
      blockCount: 1,
    });

    const moved = markDayOff(database, DAY, { movePlannedToBacklog: true }, NOW);
    expect(moved).toMatchObject({
      ok: true,
      markedOff: true,
      movedToBacklog: 1,
    });
    const openTitles = readBacklog(database)
      .filter((item) => item.status === 'open')
      .map((item) => item.title)
      .sort();
    expect(openTitles).toEqual(['Active One', 'Urgent B']);
    const ended = readBacklog(database).find((item) => item.title === 'Urgent A');
    expect(ended?.status).toBe('dropped');
  });
});

describe('an Off day refuses blocks until resumed', () => {
  it('refuses create, update, session start, idea pick, move, copy, reschedule and urgent', () => {
    const database = freshDb();
    // A block exists before the day is marked Off: it exercises the guards on
    // writes to an already-Off day. Marking Off directly from the log keeps the
    // block in place for the update/start checks.
    const existing = seedBlock(database, DAY, 540, 600, 'Existing');
    appendEvent(database, {
      at: NOW.toISOString(),
      day: DAY,
      type: 'day_marked_off',
      payload: { day: DAY },
    });
    expect(isDayMarkedOff(database, DAY)).toBe(true);

    const expected = {
      ok: false,
      error: 'day_marked_off',
      detail: 'Resume the day before scheduling blocks on it.',
      status: 409,
    };

    expect(
      createBlock(database, { day: DAY, startMin: 600, endMin: 660, title: 'New' }, NOW),
    ).toMatchObject(expected);
    expect(
      updateBlock(database, existing.id, { startMin: 555, endMin: 615 }, NOW),
    ).toMatchObject(expected);
    expect(
      updateBlock(database, existing.id, { title: 'Renamed' }, NOW),
    ).toMatchObject(expected);
    expect(startSession(database, existing.id, NOW)).toMatchObject(expected);

    const idea = createIdea(database, { title: 'Idea' }, NOW);
    expect(idea.ok).toBe(true);
    expect(
      pickIdea(database, idea.ok ? idea.idea.id : '', { day: DAY }, NOW),
    ).toMatchObject(expected);

    const sourceDay = addDays(DAY, 1);
    const movable = seedBlock(database, sourceDay, 540, 600, 'Movable');
    expect(moveBlockToDay(database, movable.id, { day: DAY }, NOW)).toMatchObject(expected);

    expect(copyDayPlan(database, sourceDay, DAY, NOW)).toMatchObject(expected);

    // A backlog item rescheduled onto the Off day is refused before any slot.
    const backlogSource = seedBlock(database, '2026-12-02', 540, 600, 'Slipped');
    const missed = sweepMissedBacklog(database, '2026-12-02', NOW);
    expect(missed).toMatchObject({ ok: true });
    const item = readBacklog(database).find((entry) => entry.blockId === backlogSource.id);
    expect(item).toBeDefined();
    expect(
      rescheduleBacklogItem(database, item ? item.id : '', { day: DAY }, NOW),
    ).toMatchObject(expected);

    // Urgent work starts on "today"; marking today Off refuses it too.
    const today = '2026-12-04';
    markDayOff(database, today, {}, NOW);
    expect(startUrgent(database, { title: 'Urgent' }, NOW)).toMatchObject(expected);

    // Removing the seed is still possible so an old plan can be cleaned up.
    expect(isDayMarkedOff(database, DAY)).toBe(true);
  });

  it('allows writes again once the day is resumed', () => {
    const database = freshDb();
    expect(markDayOff(database, DAY, {}, NOW).ok).toBe(true);
    expect(
      createBlock(database, { day: DAY, startMin: 540, endMin: 600, title: 'No' }, NOW),
    ).toMatchObject({ ok: false, error: 'day_marked_off' });

    expect(unmarkDayOff(database, DAY, NOW).ok).toBe(true);
    const created = createBlock(database, { day: DAY, startMin: 540, endMin: 600, title: 'Yes' }, NOW);
    expect(created.ok).toBe(true);
  });
});

describe('projections and the streak expose markedOff', () => {
  it('exposes markedOff on day, week, month and habits surfaces', () => {
    const database = freshDb();
    markDayOff(database, DAY, {}, NOW);

    const week = readWeekProjection(database, DAY, NOW);
    expect(week.ok).toBe(true);
    if (!week.ok) return;
    expect(week.value.days.find((day) => day.day === DAY)?.markedOff).toBe(true);
    expect(week.value.days.find((day) => day.day !== DAY)?.markedOff).toBe(false);

    const month = readMonthProjection(database, '2026-12', NOW);
    expect(month.ok).toBe(true);
    if (!month.ok) return;
    expect(month.value.days.find((day) => day.day === DAY)?.markedOff).toBe(true);

    const habits = readHabitsSurface(database, DAY, NOW);
    expect(habits.days.find((day) => day.day === DAY)).toMatchObject({
      markedOff: true,
      scheduled: false,
    });
  });

  it('keeps an explicit Off day neutral even when stale blocks sit on it', () => {
    const database = freshDb();
    // 1 Dec: met. 2 Dec: failed block, then explicitly marked Off. 3 Dec: met.
    const dec1 = seedBlock(database, '2026-12-01', 540, 600, 'Clean');
    expect(startSession(database, dec1.id, at(2026, 12, 1, 9))?.ok).toBe(true);
    expect(stopSession(database, dec1.id, at(2026, 12, 1, 10))?.ok).toBe(true);
    seedBlock(database, '2026-12-02', 540, 600, 'Failed but off');
    appendEvent(database, {
      at: at(2026, 12, 2, 20).toISOString(),
      day: '2026-12-02',
      type: 'day_marked_off',
      payload: { day: '2026-12-02' },
    });
    const dec3 = seedBlock(database, '2026-12-03', 540, 600, 'Clean again');
    expect(startSession(database, dec3.id, at(2026, 12, 3, 9))?.ok).toBe(true);
    expect(stopSession(database, dec3.id, at(2026, 12, 3, 10))?.ok).toBe(true);
    for (const day of ['2026-12-01', '2026-12-02', '2026-12-03']) {
      expect(sealDay(database, day, at(2026, 12, 4)).ok).toBe(true);
    }

    const surface = readHabitsSurface(database, '2026-12-04', at(2026, 12, 4));
    const offDay = surface.days.find((day) => day.day === '2026-12-02');
    expect(offDay).toMatchObject({
      markedOff: true,
      scheduled: false,
      sealed: true,
    });
    expect(surface.streak).toMatchObject({ current: 2, best: 2 });
  });

  it('treats an empty explicitly marked day like an off day (neutral)', () => {
    const database = freshDb();
    markDayOff(database, '2026-12-02', {}, at(2026, 12, 2));
    const surface = readHabitsSurface(database, '2026-12-03', at(2026, 12, 4));
    expect(surface.days.find((day) => day.day === '2026-12-02')).toMatchObject({
      markedOff: true,
      scheduled: false,
    });
  });
});

describe('the HTTP service routes POST /api/day/:date/off', () => {
  async function boot() {
    app = await startServer({
      dbPath: ':memory:',
      port: 0,
      now: () => NOW,
    });
    return app;
  }

  it('marks, confirms block moves, and resumes over HTTP', async () => {
    const server = await boot();
    const created = await fetch(`${server.url}/api/blocks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ day: DAY, startMin: 540, endMin: 600, title: 'Keep me' }),
    });
    expect(created.status).toBe(201);

    const refused = await fetch(`${server.url}/api/day/${DAY}/off`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ off: true }),
    });
    expect(refused.status).toBe(409);
    await expect(refused.json()).resolves.toMatchObject({
      error: 'day_has_blocks',
      blockCount: 1,
    });

    const marked = await fetch(`${server.url}/api/day/${DAY}/off`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ off: true, movePlannedToBacklog: true }),
    });
    expect(marked.status).toBe(200);
    const markedBody = await marked.json();
    expect(markedBody).toMatchObject({
      date: DAY,
      day: DAY,
      markedOff: true,
      movedToBacklog: 1,
      blocks: [],
    });

    const day = await fetch(`${server.url}/api/day/${DAY}`);
    await expect(day.json()).resolves.toMatchObject({ markedOff: true, blocks: [] });

    const backlog = await fetch(`${server.url}/api/backlog`);
    const backlogBody = await backlog.json();
    expect(backlogBody.items).toHaveLength(1);
    expect(backlogBody.items[0]).toMatchObject({ cause: 'interrupted', status: 'open' });

    const resumed = await fetch(`${server.url}/api/day/${DAY}/off`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ off: false }),
    });
    expect(resumed.status).toBe(200);
    await expect(resumed.json()).resolves.toMatchObject({ markedOff: false });

    const log = await fetch(`${server.url}/api/day/${DAY}/log`);
    const logBody = await log.json();
    expect(logBody.entries.map((entry) => entry.sentence)).toEqual(
      expect.arrayContaining(['Marked day as off', 'Resumed day']),
    );
  });

  it('validates the body and refuses sealed days', async () => {
    const server = await boot();
    const invalid = await fetch(`${server.url}/api/day/${DAY}/off`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ off: 'yes' }),
    });
    expect(invalid.status).toBe(400);

    const seal = await fetch(`${server.url}/api/day/2026-12-02/seal`, { method: 'POST' });
    expect(seal.status).toBe(200);
    const sealed = await fetch(`${server.url}/api/day/2026-12-02/off`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ off: true }),
    });
    expect(sealed.status).toBe(409);
    await expect(sealed.json()).resolves.toMatchObject({ error: 'day_sealed' });
  });
});
