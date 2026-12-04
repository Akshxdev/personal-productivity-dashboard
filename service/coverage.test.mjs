import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createBlock } from './blocks.mjs';
import { coverageOf, outcomeOf, taskTotals } from './coverage.mjs';
import { startServer } from './server.mjs';
import { startSession, stopSession } from './sessions.mjs';

/** @type {Awaited<ReturnType<typeof startServer>> | undefined} */
let app;
/** @type {string | undefined} */
let dir;

async function boot() {
  dir = await mkdtemp(join(tmpdir(), 'ppd-coverage-'));
  app = await startServer({ dbPath: join(dir, 'test.db'), port: 0 });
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

/**
 * @param {Awaited<ReturnType<typeof boot>>} server
 * @param {Record<string, unknown>} [overrides]
 */
async function create(server, overrides = {}) {
  const response = await fetch(`${server.url}/api/blocks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      day: '2026-12-04',
      startMin: 540,
      endMin: 600,
      title: 'Deep work',
      ...overrides,
    }),
  });
  expect(response.status).toBe(201);
  return response.json();
}

/**
 * Record one closed session with the injected clock. The service writes the
 * events; the test never inserts a session row directly.
 *
 * @param {Awaited<ReturnType<typeof boot>>} server
 * @param {string} blockId
 * @param {Date} start
 * @param {Date} end
 */
function record(server, blockId, start, end) {
  const started = startSession(server.db, blockId, start);
  expect(started?.ok).toBe(true);
  const stopped = stopSession(server.db, blockId, end);
  expect(stopped?.ok).toBe(true);
}

/**
 * @param {Awaited<ReturnType<typeof boot>>} server
 * @param {string} [date]
 */
async function readDay(server, date = '2026-12-04') {
  const response = await fetch(`${server.url}/api/day/${date}`);
  expect(response.status).toBe(200);
  return response.json();
}

/**
 * @param {Awaited<ReturnType<typeof boot>>} server
 * @param {string} type
 */
function eventsOfType(server, type) {
  return server.db
    .prepare('SELECT day, type, payload FROM events WHERE type = ? ORDER BY rowid')
    .all(type)
    .map((row) => ({
      day: String(row.day),
      type: String(row.type),
      payload: JSON.parse(String(row.payload)),
    }));
}

describe('coverageOf', () => {
  it('is worked over planned, from 0 to 1', () => {
    expect(coverageOf(0, 60)).toBe(0);
    expect(coverageOf(30, 60)).toBe(0.5);
    expect(coverageOf(54, 60)).toBe(0.9);
    expect(coverageOf(60, 60)).toBe(1);
    expect(coverageOf(40, 60)).toBeCloseTo(2 / 3, 10);
  });

  it('does not let a block be over-covered', () => {
    expect(coverageOf(90, 60)).toBe(1);
    expect(coverageOf(600, 15)).toBe(1);
  });

  it('answers 0 for a block with no time or a corrupt figure', () => {
    expect(coverageOf(30, 0)).toBe(0);
    expect(coverageOf(30, -15)).toBe(0);
    expect(coverageOf(Number.NaN, 60)).toBe(0);
    expect(coverageOf(30, Number.NaN)).toBe(0);
  });
});

describe('outcomeOf', () => {
  it('puts exactly 0.9 in done and 0.5 in partial', () => {
    expect(outcomeOf(0.9)).toBe('done');
    expect(outcomeOf(0.5)).toBe('partial');
  });

  it('covers every band edge from below', () => {
    expect(outcomeOf(1)).toBe('done');
    expect(outcomeOf(0.8999)).toBe('partial');
    expect(outcomeOf(0.5001)).toBe('partial');
    expect(outcomeOf(0.4999)).toBe('slip');
    expect(outcomeOf(0.0001)).toBe('slip');
  });

  it('calls nothing worked missed, including a corrupt figure', () => {
    expect(outcomeOf(0)).toBe('missed');
    expect(outcomeOf(-0.2)).toBe('missed');
    expect(outcomeOf(Number.NaN)).toBe('missed');
  });
});

describe('taskTotals', () => {
  it('accumulates minutes across a task while coverage stays per block', () => {
    const totals = taskTotals([
      {
        taskId: 'task-1',
        title: 'Deep work',
        plannedMinutes: 30,
        workedMinutes: 30,
      },
      {
        taskId: 'task-1',
        title: 'Deep work',
        plannedMinutes: 60,
        workedMinutes: 0,
      },
    ]);

    expect(totals).toEqual([
      { taskId: 'task-1', title: 'Deep work', plannedMinutes: 90, workedMinutes: 30 },
    ]);
    // A task has minutes, not a coverage figure: the two blocks above are 100%
    // and 0%, and there is no 50% block hiding behind the accumulated minutes.
    expect(totals[0]).not.toHaveProperty('coverage');
  });

  it('uses the title as identity until a task id exists, without merging the two', () => {
    const totals = taskTotals([
      { taskId: null, title: 'Admin', plannedMinutes: 15, workedMinutes: 0 },
      { taskId: null, title: 'Admin', plannedMinutes: 45, workedMinutes: 15 },
      { taskId: null, title: 'Review', plannedMinutes: 30, workedMinutes: 30 },
      { taskId: 'Admin', title: 'Admin', plannedMinutes: 60, workedMinutes: 60 },
    ]);

    expect(totals).toHaveLength(3);
    expect(totals.find((task) => task.taskId === null && task.title === 'Admin')).toEqual({
      taskId: null,
      title: 'Admin',
      plannedMinutes: 60,
      workedMinutes: 15,
    });
    expect(totals.find((task) => task.taskId === 'Admin')).toEqual({
      taskId: 'Admin',
      title: 'Admin',
      plannedMinutes: 60,
      workedMinutes: 60,
    });
  });
});

describe('a day with planned but unworked blocks', () => {
  it('reports planned against worked and marks every block missed', async () => {
    const server = await boot();
    await create(server, { title: 'Deep work' });
    await create(server, { startMin: 660, endMin: 720, title: 'Review' });

    const day = await readDay(server);

    expect(day.stats).toEqual({ plannedMinutes: 120, workedMinutes: 0 });
    expect(day.blocks.map((block) => block.outcome)).toEqual(['missed', 'missed']);
    expect(day.blocks.map((block) => block.coverage)).toEqual([0, 0]);
    expect(day.tasks).toEqual([
      { taskId: null, title: 'Deep work', plannedMinutes: 60, workedMinutes: 0 },
      { taskId: null, title: 'Review', plannedMinutes: 60, workedMinutes: 0 },
    ]);
  });

  it('calls a block with no session missed even when a sibling was worked', async () => {
    const server = await boot();
    const worked = await create(server, { title: 'Deep work' });
    const untouched = await create(server, {
      startMin: 660,
      endMin: 720,
      title: 'Review',
    });

    record(
      server,
      worked.id,
      new Date(2026, 11, 4, 9, 0, 0),
      new Date(2026, 11, 4, 9, 30, 0),
    );

    const day = await readDay(server);
    const byId = new Map(day.blocks.map((block) => [block.id, block]));

    // Coverage is per block: 30 work minutes in a 60-minute block is half,
    // never 30/120 of the day.
    expect(byId.get(worked.id)).toMatchObject({
      plannedMinutes: 60,
      workedMinutes: 30,
      coverage: 0.5,
      outcome: 'partial',
    });
    expect(byId.get(untouched.id)).toMatchObject({
      plannedMinutes: 60,
      workedMinutes: 0,
      coverage: 0,
      outcome: 'missed',
    });
    expect(day.stats).toEqual({ plannedMinutes: 120, workedMinutes: 30 });
  });
});

describe('the outcome bands through the day read', () => {
  it.each([
    [54, 0.9, 'done'],
    [53, 53 / 60, 'partial'],
    [30, 0.5, 'partial'],
    [29, 29 / 60, 'slip'],
    [15, 0.25, 'slip'],
    [0, 0, 'missed'],
  ])('a 60-minute block with %i minutes worked is %s', async (worked, coverage, outcome) => {
    const server = await boot();
    const block = await create(server);

    if (worked > 0) {
      record(
        server,
        block.id,
        new Date(2026, 11, 4, 9, 0, 0),
        new Date(2026, 11, 4, 9, worked, 0),
      );
    }

    const day = await readDay(server);
    expect(day.blocks[0].workedMinutes).toBe(worked);
    expect(day.blocks[0].coverage).toBeCloseTo(coverage, 10);
    expect(day.blocks[0].outcome).toBe(outcome);
    expect(day.stats.workedMinutes).toBe(worked);
  });
});

describe('a session that crosses 05:00', () => {
  it('counts its minutes on the day it started, and nowhere else', async () => {
    const server = await boot();
    const block = await create(server, {
      startMin: 1380,
      endMin: 1440,
      title: 'Late session',
    });

    // 04:30 on the 5th still belongs to the day that began on the 4th; the stop
    // at 05:10 is written with the next day's label but the session stays put.
    record(
      server,
      block.id,
      new Date(2026, 11, 5, 4, 30, 0),
      new Date(2026, 11, 5, 5, 10, 0),
    );

    const before = await readDay(server, '2026-12-04');
    expect(before.stats).toEqual({ plannedMinutes: 60, workedMinutes: 40 });
    expect(before.blocks[0]).toMatchObject({
      workedMinutes: 40,
      coverage: 40 / 60,
      outcome: 'partial',
    });
    expect(before.tasks).toEqual([
      { taskId: null, title: 'Late session', plannedMinutes: 60, workedMinutes: 40 },
    ]);

    const after = await readDay(server, '2026-12-05');
    expect(after.blocks).toEqual([]);
    expect(after.stats).toEqual({ plannedMinutes: 0, workedMinutes: 0 });
    expect(after.tasks).toEqual([]);
  });
});

describe('a day with no blocks at all', () => {
  it('answers zeros, not an error and not a spinner', async () => {
    const server = await boot();
    const day = await readDay(server);

    expect(day.blocks).toEqual([]);
    expect(day.tasks).toEqual([]);
    expect(day.stats).toEqual({ plannedMinutes: 0, workedMinutes: 0 });
  });
});

describe('overlapping sessions', () => {
  it('refuses a start inside a session already recorded', async () => {
    const server = await boot();
    const first = await create(server);
    const second = await create(server, { startMin: 660, endMin: 720, title: 'Review' });

    record(
      server,
      first.id,
      new Date(2026, 11, 4, 9, 0, 0),
      new Date(2026, 11, 4, 10, 0, 0),
    );

    // A clock that moved back asks to start at 09:30, inside the recorded hour.
    const overlap = startSession(server.db, second.id, new Date(2026, 11, 4, 9, 30, 0));
    expect(overlap).toMatchObject({ ok: false, error: 'session_overlap' });
    expect(eventsOfType(server, 'session_started')).toHaveLength(1);

    const day = await readDay(server);
    expect(day.openSession).toBeNull();
    expect(day.stats.workedMinutes).toBe(60);
    expect(day.blocks.find((block) => block.id === second.id).outcome).toBe('missed');
  });
});

describe('minutes accumulate per task across its blocks', () => {
  it('sums a task while each block keeps its own coverage', async () => {
    const server = await boot();
    const first = await create(server, { title: 'Deep work' });
    const second = await create(server, {
      startMin: 660,
      endMin: 720,
      title: 'Deep work',
    });
    server.db.prepare('UPDATE blocks SET task_id = ? WHERE id IN (?, ?)').run(
      'task-1',
      first.id,
      second.id,
    );

    record(
      server,
      first.id,
      new Date(2026, 11, 4, 9, 0, 0),
      new Date(2026, 11, 4, 9, 30, 0),
    );
    record(
      server,
      second.id,
      new Date(2026, 11, 4, 11, 0, 0),
      new Date(2026, 11, 4, 12, 0, 0),
    );

    const day = await readDay(server);
    const byId = new Map(day.blocks.map((block) => [block.id, block]));
    expect(byId.get(first.id)).toMatchObject({ coverage: 0.5, outcome: 'partial' });
    expect(byId.get(second.id)).toMatchObject({ coverage: 1, outcome: 'done' });
    expect(day.tasks).toEqual([
      { taskId: 'task-1', title: 'Deep work', plannedMinutes: 120, workedMinutes: 90 },
    ]);
  });
});

describe('coverage follows the event log, not a stored number', () => {
  it('changes when the block is resized after the session', async () => {
    const server = await boot();
    const created = createBlock(server.db, {
      day: '2026-12-04',
      startMin: 540,
      endMin: 600,
      title: 'Deep work',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    record(
      server,
      created.block.id,
      new Date(2026, 11, 4, 9, 0, 0),
      new Date(2026, 11, 4, 9, 30, 0),
    );
    expect((await readDay(server)).blocks[0]).toMatchObject({
      coverage: 0.5,
      outcome: 'partial',
    });

    const resized = await fetch(`${server.url}/api/blocks/${created.block.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endMin: 570 }),
    });
    expect(resized.status).toBe(200);

    // The same 30 minutes are now all of a 30-minute block, without anyone
    // writing a coverage value.
    expect((await readDay(server)).blocks[0]).toMatchObject({
      plannedMinutes: 30,
      workedMinutes: 30,
      coverage: 1,
      outcome: 'done',
    });
  });
});
