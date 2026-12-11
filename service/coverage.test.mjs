import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createBlock, readDayProjection, rebuildDay } from './blocks.mjs';
import { coverageOf, outcomeForBlock, outcomeOf } from './coverage.mjs';
import { dayOf } from './day.mjs';
import { sealDay } from './seal.mjs';
import { startServer } from './server.mjs';
import { rebuildSessions, startSession, stopSession } from './sessions.mjs';

/** @type {Awaited<ReturnType<typeof startServer>> | undefined} */
let app;
/** @type {string | undefined} */
let dir;

/** The fixtures are dated 2026-12-04; that is "today" for this suite. */
const FIXTURE_NOW = new Date(2026, 11, 4, 20, 0, 0, 0);

async function boot() {
  dir = await mkdtemp(join(tmpdir(), 'ppd-coverage-'));
  app = await startServer({
    dbPath: join(dir, 'test.db'),
    port: 0,
    // The fixtures are dated 2026-12-04. Pin the clock so the fixtures are
    // "today" no matter when the suite runs, and so the seal sweep does not
    // reject writes into a day the wall clock has since left behind.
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

/** A day that is never "today" relative to the clocks these tests inject. */
const PAST_DAY = '2026-12-04';
/** Reading that day from the next day: every block is judged by its coverage. */
const AFTER_PAST_DAY = new Date(2026, 11, 5, 12, 0, 0, 0);

/**
 * @param {Awaited<ReturnType<typeof boot>>} server
 * @param {Record<string, unknown>} [overrides]
 */
async function create(server, overrides = {}) {
  const response = await fetch(`${server.url}/api/blocks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      day: PAST_DAY,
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
 * The service's derived day, with an injected clock so "today" and "not due
 * yet" are facts the test chooses, never the machine's wall clock.
 *
 * @param {Awaited<ReturnType<typeof boot>>} server
 * @param {string} day
 * @param {Date} now
 */
function derived(server, day, now) {
  return readDayProjection(server.db, day, now);
}

/**
 * @param {Awaited<ReturnType<typeof boot>>} server
 * @param {string} [date]
 */
async function readDay(server, date = PAST_DAY) {
  const response = await fetch(`${server.url}/api/day/${date}`);
  expect(response.status).toBe(200);
  return response.json();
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

describe('outcomeForBlock', () => {
  it('does not call a running or not-yet-due block missed', () => {
    expect(
      outcomeForBlock({
        coverage: 0,
        endMin: 600,
        hasOpenSession: true,
        isToday: true,
        nowMinutes: 540,
        sealed: false,
      }),
    ).toBeNull();
    expect(
      outcomeForBlock({
        coverage: 0,
        endMin: 600,
        hasOpenSession: false,
        isToday: true,
        nowMinutes: 540,
        sealed: false,
      }),
    ).toBeNull();
  });

  it('judges a past block and a block on another day by coverage', () => {
    expect(
      outcomeForBlock({
        coverage: 0,
        endMin: 600,
        hasOpenSession: false,
        isToday: true,
        nowMinutes: 600,
        sealed: false,
      }),
    ).toBe('missed');
    expect(
      outcomeForBlock({
        coverage: 0,
        endMin: 600,
        hasOpenSession: false,
        isToday: false,
        nowMinutes: 0,
        sealed: false,
      }),
    ).toBe('missed');
    expect(
      outcomeForBlock({
        coverage: 0.9,
        endMin: 600,
        hasOpenSession: false,
        isToday: false,
        nowMinutes: 0,
        sealed: false,
      }),
    ).toBe('done');
  });

  it('gives every block a band on a sealed day, even an open or not-yet-due one', () => {
    expect(
      outcomeForBlock({
        coverage: 0,
        endMin: 600,
        hasOpenSession: true,
        isToday: true,
        nowMinutes: 540,
        sealed: true,
      }),
    ).toBe('missed');
    expect(
      outcomeForBlock({
        coverage: 0.5,
        endMin: 600,
        hasOpenSession: false,
        isToday: true,
        nowMinutes: 540,
        sealed: true,
      }),
    ).toBe('partial');
  });

  it('never marks a future-day block missed even when its clock window is earlier than nowMinutes', () => {
    expect(
      outcomeForBlock({
        coverage: 0,
        endMin: 60,
        hasOpenSession: false,
        isToday: false,
        isFuture: true,
        nowMinutes: 1206,
        sealed: false,
      }),
    ).toBeNull();
  });
});

describe('a day with planned but unworked blocks', () => {
  it('reports planned against worked and marks every past block missed', async () => {
    const server = await boot();
    await create(server, { title: 'Deep work' });
    await create(server, { startMin: 660, endMin: 720, title: 'Review' });

    const day = derived(server, PAST_DAY, AFTER_PAST_DAY);

    expect(day.blocks.map((block) => block.outcome)).toEqual(['missed', 'missed']);
    expect(day.blocks.map((block) => block.coverage)).toEqual([0, 0]);
    expect(day.plannedMinutes).toBe(120);
    expect(day.workedMinutes).toBe(0);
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

    const day = derived(server, PAST_DAY, AFTER_PAST_DAY);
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
    expect(day.plannedMinutes).toBe(120);
    expect(day.workedMinutes).toBe(30);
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

    const day = derived(server, PAST_DAY, AFTER_PAST_DAY);
    expect(day.blocks[0].workedMinutes).toBe(worked);
    expect(day.blocks[0].coverage).toBeCloseTo(coverage, 10);
    expect(day.blocks[0].outcome).toBe(outcome);
    expect(day.workedMinutes).toBe(worked);
  });
});

describe('two sessions on one block', () => {
  it('sums their minutes instead of keeping only the last writer', async () => {
    const server = await boot();
    const block = await create(server);

    record(
      server,
      block.id,
      new Date(2026, 11, 4, 9, 0, 0),
      new Date(2026, 11, 4, 9, 15, 0),
    );
    record(
      server,
      block.id,
      new Date(2026, 11, 4, 10, 0, 0),
      new Date(2026, 11, 4, 10, 30, 0),
    );

    const day = derived(server, PAST_DAY, AFTER_PAST_DAY);
    expect(day.blocks[0]).toMatchObject({
      plannedMinutes: 60,
      workedMinutes: 45,
      coverage: 0.75,
      outcome: 'partial',
    });
    expect(day.workedMinutes).toBe(45);
  });
});

describe('a block with an open session', () => {
  it('is in progress: outcome null and no stopped minutes yet', async () => {
    const server = await boot();
    const now = new Date();
    const day = dayOf(now);
    const created = createBlock(server.db, {
      day,
      startMin: 0,
      endMin: 1440,
      title: 'Working now',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const started = startSession(server.db, created.block.id, now);
    expect(started?.ok).toBe(true);

    const projection = derived(server, day, now);
    expect(projection.blocks[0]).toMatchObject({
      workedMinutes: 0,
      coverage: 0,
      outcome: null,
    });
    expect(projection.workedMinutes).toBe(0);
  });

  it('still gets a band once the day is sealed, open session or not', async () => {
    const server = await boot();
    const running = createBlock(server.db, {
      day: PAST_DAY,
      startMin: 540,
      endMin: 600,
      title: 'Running at the boundary',
    });
    const later = createBlock(server.db, {
      day: PAST_DAY,
      startMin: 660,
      endMin: 720,
      title: 'Not due yet',
    });
    expect(running.ok && later.ok).toBe(true);
    if (!running.ok || !later.ok) return;

    expect(startSession(server.db, running.block.id, new Date(2026, 11, 4, 9, 0, 0)).ok).toBe(
      true,
    );
    // The day ended at midnight; the running session is still open across the
    // seam, and the later block was never due.
    expect(sealDay(server.db, PAST_DAY, AFTER_PAST_DAY).ok).toBe(true);

    const projection = derived(server, PAST_DAY, new Date(2026, 11, 4, 10, 0, 0));
    expect(projection.blocks.map((block) => block.outcome)).toEqual(['missed', 'missed']);
    expect(projection.blocks.some((block) => block.outcome === null)).toBe(false);
  });
});

describe('a block whose time has not come', () => {
  it('has no outcome yet when its day is today and its end is in the future', async () => {
    const server = await boot();
    const now = new Date(2026, 11, 4, 10, 0, 0);
    const created = createBlock(server.db, {
      day: PAST_DAY,
      startMin: 630,
      endMin: 690,
      title: 'Later',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const projection = derived(server, PAST_DAY, now);
    expect(projection.blocks[0]).toMatchObject({
      workedMinutes: 0,
      coverage: 0,
      outcome: null,
    });
  });

  it('still calls a past untouched block missed', async () => {
    const server = await boot();
    const now = new Date(2026, 11, 4, 10, 0, 0);
    const created = createBlock(server.db, {
      day: PAST_DAY,
      startMin: 0,
      endMin: 60,
      title: 'Morning',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const projection = derived(server, PAST_DAY, now);
    expect(projection.blocks[0]).toMatchObject({
      workedMinutes: 0,
      coverage: 0,
      outcome: 'missed',
    });
  });
});

describe('a session that crosses midnight', () => {
  it('counts its minutes on the day it started, and nowhere else', async () => {
    const server = await boot();
    const block = await create(server, {
      startMin: 1380,
      endMin: 1440,
      title: 'Late session',
    });

    // 23:30 on the 4th belongs to that day; the stop at 00:10 is written with
    // the next day's label but the session stays where it began.
    record(
      server,
      block.id,
      new Date(2026, 11, 4, 23, 30, 0),
      new Date(2026, 11, 5, 0, 10, 0),
    );

    const before = derived(server, PAST_DAY, AFTER_PAST_DAY);
    expect(before.blocks[0]).toMatchObject({
      workedMinutes: 40,
      coverage: 40 / 60,
      outcome: 'partial',
    });
    expect(before.plannedMinutes).toBe(60);
    expect(before.workedMinutes).toBe(40);

    const after = derived(server, '2026-12-05', AFTER_PAST_DAY);
    expect(after.blocks).toEqual([]);
    expect(after.plannedMinutes).toBe(0);
    expect(after.workedMinutes).toBe(0);
  });
});

describe('a day with no blocks at all', () => {
  it('answers zeros, not an error and not a spinner', async () => {
    const server = await boot();
    const day = await readDay(server);

    expect(day.blocks).toEqual([]);
    expect(day.stats).toEqual({ plannedMinutes: 0, workedMinutes: 0 });
  });
});

describe('coverage follows the event log, not a stored number', () => {
  it('is identical after rebuilding both projections', async () => {
    const server = await boot();
    const block = await create(server, {
      startMin: 540,
      endMin: 600,
      title: 'Deep work',
    });
    record(
      server,
      block.id,
      new Date(2026, 11, 4, 9, 0, 0),
      new Date(2026, 11, 4, 9, 45, 0),
    );

    const before = derived(server, PAST_DAY, AFTER_PAST_DAY);
    rebuildSessions(server.db);
    rebuildDay(server.db, PAST_DAY);
    const after = derived(server, PAST_DAY, AFTER_PAST_DAY);

    expect(after.blocks).toEqual(before.blocks);
    expect(after.plannedMinutes).toBe(before.plannedMinutes);
    expect(after.workedMinutes).toBe(before.workedMinutes);
  });

  it('changes when the block is resized after the session', async () => {
    const server = await boot();
    const created = createBlock(server.db, {
      day: PAST_DAY,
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
    expect(derived(server, PAST_DAY, AFTER_PAST_DAY).blocks[0]).toMatchObject({
      coverage: 0.5,
      outcome: 'partial',
    });

    const resized = await fetch(`${server.url}/api/blocks/${created.block.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endMin: 570 }),
    });
    expect(resized.status).toBe(200);
    // The write answer carries the same derivation as a day read.
    await expect(resized.json()).resolves.toMatchObject({
      plannedMinutes: 30,
      workedMinutes: 30,
      coverage: 1,
    });

    // The same 30 minutes are now all of a 30-minute block, without anyone
    // writing a coverage value.
    expect(derived(server, PAST_DAY, AFTER_PAST_DAY).blocks[0]).toMatchObject({
      plannedMinutes: 30,
      workedMinutes: 30,
      coverage: 1,
      outcome: 'done',
    });
  });
});
