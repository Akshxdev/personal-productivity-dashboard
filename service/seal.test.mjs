import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createBlock, updateBlock } from './blocks.mjs';
import { closeDb, openDb } from './db.mjs';
import { createIdea, pickIdea } from './ideas.mjs';
import { isDaySealed, recordInstallDay, sealDay, sealDueDays } from './seal.mjs';
import { startSession, stopSession } from './sessions.mjs';
import { startServer } from './server.mjs';

/** Local noon: the day key is the calendar date. */
function at(year, month, day, hour = 12, minute = 0) {
  return new Date(year, month - 1, day, hour, minute, 0, 0);
}

/** @type {string | undefined} */
let dir;
/** @type {Awaited<ReturnType<typeof startServer>> | undefined} */
let app;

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

async function boot(now) {
  dir = await mkdtemp(join(tmpdir(), 'ppd-seal-'));
  app = await startServer({ dbPath: join(dir, 'test.db'), port: 0, now });
  return app;
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {Array<{ day: string, payload: unknown }>}
 */
function sealEvents(db) {
  return db
    .prepare("SELECT day, payload FROM events WHERE type = 'day_sealed' ORDER BY at, rowid")
    .all()
    .map((row) => ({ day: String(row.day), payload: JSON.parse(String(row.payload)) }));
}

describe('sealDay', () => {
  it('seals a day with no blocks and records the event that says so', () => {
    const db = openDb(':memory:');
    try {
      recordInstallDay(db, at(2026, 12, 2));
      const result = sealDay(db, '2026-12-03', at(2026, 12, 4));

      expect(result).toMatchObject({
        ok: true,
        day: '2026-12-03',
        alreadySealed: false,
      });
      expect(sealEvents(db)).toEqual([
        { day: '2026-12-03', payload: { day: '2026-12-03' } },
      ]);
      expect(isDaySealed(db, '2026-12-03')).toBe(true);
    } finally {
      closeDb(db);
    }
  });

  it('is idempotent: a second call writes no second seal', () => {
    const db = openDb(':memory:');
    try {
      recordInstallDay(db, at(2026, 12, 2));
      const first = sealDay(db, '2026-12-03', at(2026, 12, 4));
      const second = sealDay(db, '2026-12-03', at(2026, 12, 4, 13));

      expect(first).toMatchObject({ ok: true, alreadySealed: false });
      expect(second).toMatchObject({ ok: true, alreadySealed: true });
      expect(sealEvents(db)).toHaveLength(1);
      expect(db.prepare('SELECT COUNT(*) AS n FROM events').get().n).toBe(1);
    } finally {
      closeDb(db);
    }
  });

  it('refuses the current day and a future day', () => {
    const db = openDb(':memory:');
    try {
      recordInstallDay(db, at(2026, 12, 1));
      expect(sealDay(db, '2026-12-04', at(2026, 12, 4))).toMatchObject({
        ok: false,
        error: 'day_not_ended',
        status: 409,
      });
      expect(sealDay(db, '2026-12-05', at(2026, 12, 4))).toMatchObject({
        ok: false,
        error: 'day_not_ended',
      });
      expect(sealEvents(db)).toHaveLength(0);
    } finally {
      closeDb(db);
    }
  });

  it('refuses a day key that is not a real date', () => {
    const db = openDb(':memory:');
    try {
      expect(sealDay(db, '2026-02-30', at(2026, 12, 4))).toMatchObject({
        ok: false,
        error: 'invalid_day',
      });
    } finally {
      closeDb(db);
    }
  });
});

describe('the sealed day is immutable in the data layer', () => {
  it('refuses to create a block on a sealed day, even when called directly', () => {
    const db = openDb(':memory:');
    try {
      recordInstallDay(db, at(2026, 12, 1));
      sealDay(db, '2026-12-03', at(2026, 12, 4));

      const result = createBlock(
        db,
        { day: '2026-12-03', startMin: 540, endMin: 600, title: 'Too late' },
        at(2026, 12, 4),
      );

      expect(result).toMatchObject({
        ok: false,
        error: 'day_sealed',
        status: 409,
      });
      expect(result.ok === false && result.detail).toMatch(/sealed/);
      expect(db.prepare('SELECT COUNT(*) AS n FROM blocks').get().n).toBe(0);
      expect(sealEvents(db)).toHaveLength(1);
    } finally {
      closeDb(db);
    }
  });

  it('refuses to move or rename a block on a sealed day', () => {
    const db = openDb(':memory:');
    try {
      recordInstallDay(db, at(2026, 12, 1));
      const created = createBlock(
        db,
        { day: '2026-12-03', startMin: 540, endMin: 600, title: 'Plan' },
        at(2026, 12, 3),
      );
      expect(created.ok).toBe(true);
      sealDay(db, '2026-12-03', at(2026, 12, 4));

      const moved = updateBlock(
        db,
        created.ok ? created.block.id : '',
        { startMin: 555, endMin: 615 },
        at(2026, 12, 4),
      );

      expect(moved).toMatchObject({ ok: false, error: 'day_sealed', status: 409 });

      const resized = updateBlock(
        db,
        created.ok ? created.block.id : '',
        { endMin: 630 },
        at(2026, 12, 4),
      );
      expect(resized).toMatchObject({ ok: false, error: 'day_sealed' });

      const renamed = updateBlock(
        db,
        created.ok ? created.block.id : '',
        { title: 'Renamed' },
        at(2026, 12, 4),
      );
      expect(renamed).toMatchObject({ ok: false, error: 'day_sealed' });

      const row = db.prepare('SELECT start_min, end_min, title FROM blocks').get();
      expect([Number(row.start_min), Number(row.end_min), String(row.title)]).toEqual([
        540, 600, 'Plan',
      ]);
    } finally {
      closeDb(db);
    }
  });

  it('refuses to pick an idea into a sealed day', () => {
    const db = openDb(':memory:');
    try {
      recordInstallDay(db, at(2026, 12, 1));
      const idea = createIdea(db, { title: 'An idea' }, at(2026, 12, 2));
      expect(idea.ok).toBe(true);
      sealDay(db, '2026-12-03', at(2026, 12, 4));

      const picked = pickIdea(
        db,
        idea.ok ? idea.idea.id : '',
        { day: '2026-12-03' },
        at(2026, 12, 4),
      );

      expect(picked).toMatchObject({ ok: false, error: 'day_sealed', status: 409 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM blocks').get().n).toBe(0);
    } finally {
      closeDb(db);
    }
  });

  it('still lets a running session stop, because stopping ends work', () => {
    const db = openDb(':memory:');
    try {
      recordInstallDay(db, at(2026, 12, 1));
      const created = createBlock(
        db,
        { day: '2026-12-03', startMin: 1260, endMin: 1320, title: 'Late' },
        at(2026, 12, 4, 4, 30),
      );
      expect(created.ok).toBe(true);
      const id = created.ok ? created.block.id : '';
      expect(startSession(db, id, at(2026, 12, 4, 4, 30)).ok).toBe(true);

      sealDay(db, '2026-12-03', at(2026, 12, 4, 0, 0));
      const stopped = stopSession(db, id, at(2026, 12, 4, 0, 10));

      expect(stopped).toMatchObject({ ok: true, day: '2026-12-03' });
      expect(
        db.prepare('SELECT stopped_at FROM sessions WHERE block_id = ?').get(id).stopped_at,
      ).not.toBeNull();
    } finally {
      closeDb(db);
    }
  });
});

describe('sealDueDays and the midnight boundary', () => {
  it.each([
    ['23:59', at(2026, 12, 3, 23, 59), '2026-12-03', ['2026-12-02'], false],
    ['00:00', at(2026, 12, 4, 0, 0), '2026-12-04', ['2026-12-02', '2026-12-03'], true],
    ['00:01', at(2026, 12, 4, 0, 1), '2026-12-04', ['2026-12-02', '2026-12-03'], true],
  ])('at %s the current day is %s and the seals are %s', (_label, moment, current, sealed, yesterdaySealed) => {
    const db = openDb(':memory:');
    try {
      recordInstallDay(db, at(2026, 12, 2));
      const result = sealDueDays(db, moment);

      expect(result.currentDay).toBe(current);
      expect(result.sealedDays).toEqual(sealed);
      expect(isDaySealed(db, '2026-12-03')).toBe(yesterdaySealed);
      // The current day is never sealed, at any minute.
      expect(isDaySealed(db, current)).toBe(false);
    } finally {
      closeDb(db);
    }
  });

  it('does not seal the running day, which is not sealed by definition', () => {
    const db = openDb(':memory:');
    try {
      recordInstallDay(db, at(2026, 12, 4));
      const result = sealDueDays(db, at(2026, 12, 4, 18, 0));

      expect(result.currentDay).toBe('2026-12-04');
      expect(result.sealedDays).toEqual([]);
      expect(isDaySealed(db, '2026-12-04')).toBe(false);
    } finally {
      closeDb(db);
    }
  });

  it('seals an older day that left an event, even with no block', () => {
    const db = openDb(':memory:');
    try {
      recordInstallDay(db, at(2026, 12, 4));
      db.prepare(
        `INSERT INTO events (id, at, day, type, payload)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(
        'event-old',
        at(2026, 12, 1).toISOString(),
        '2026-12-01',
        'block_created',
        JSON.stringify({ blockId: 'gone', day: '2026-12-01', startMin: 540, endMin: 600, title: 'Old' }),
      );

      const result = sealDueDays(db, at(2026, 12, 4));
      expect(result.sealedDays).toEqual(['2026-12-01']);
      expect(isDaySealed(db, '2026-12-01')).toBe(true);
    } finally {
      closeDb(db);
    }
  });
});

describe('catch-up when the service starts after a day has passed', () => {
  it('seals every day the system existed for and leaves today open', async () => {
    dir = await mkdtemp(join(tmpdir(), 'ppd-seal-boot-'));
    const dbPath = join(dir, 'test.db');

    const first = await startServer({
      dbPath,
      port: 0,
      now: () => at(2026, 12, 3),
    });
    await first.close();

    const second = await startServer({
      dbPath,
      port: 0,
      now: () => at(2026, 12, 6),
    });
    app = second;

    const sealed = sealEvents(second.db).map((event) => event.day);
    expect(sealed).toEqual(['2026-12-03', '2026-12-04', '2026-12-05']);
    expect(isDaySealed(second.db, '2026-12-06')).toBe(false);

    // Booting again writes nothing: the catch-up path is idempotent too.
    await second.close();
    app = undefined;
    const third = await startServer({
      dbPath,
      port: 0,
      now: () => at(2026, 12, 6, 18),
    });
    app = third;
    expect(sealEvents(third.db)).toHaveLength(3);
  });
});

describe('the service refuses writes to a sealed day', () => {
  it('answers 409 with a sentence for create, move and start', async () => {
    const server = await boot(() => at(2026, 12, 4));

    // A block on a past day is created before the sweep learns about that day;
    // the next request seals it.
    const createdResponse = await fetch(`${server.url}/api/blocks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        day: '2026-12-02',
        startMin: 540,
        endMin: 600,
        title: 'Late plan',
      }),
    });
    expect(createdResponse.status).toBe(201);
    const block = await createdResponse.json();

    const sealedDay = await fetch(`${server.url}/api/day/2026-12-02`);
    expect(sealedDay.status).toBe(200);
    await expect(sealedDay.json()).resolves.toMatchObject({ sealed: true });

    const again = await fetch(`${server.url}/api/blocks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        day: '2026-12-02',
        startMin: 660,
        endMin: 720,
        title: 'Later still',
      }),
    });
    expect(again.status).toBe(409);
    await expect(again.json()).resolves.toMatchObject({
      error: 'day_sealed',
      detail: expect.stringMatching(/2026-12-02 is sealed/),
    });

    const moved = await fetch(`${server.url}/api/blocks/${block.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ startMin: 555, endMin: 615 }),
    });
    expect(moved.status).toBe(409);
    await expect(moved.json()).resolves.toMatchObject({ error: 'day_sealed' });

    const started = await fetch(`${server.url}/api/blocks/${block.id}/start`, {
      method: 'POST',
    });
    expect(started.status).toBe(409);
    await expect(started.json()).resolves.toMatchObject({ error: 'day_sealed' });
  });

  it('seals through the endpoint, idempotently, and refuses the current day', async () => {
    const server = await boot(() => at(2026, 12, 4));

    const first = await fetch(`${server.url}/api/day/2026-12-01/seal`, {
      method: 'POST',
    });
    expect(first.status).toBe(200);
    await expect(first.json()).resolves.toEqual({
      day: '2026-12-01',
      sealed: true,
      alreadySealed: false,
    });

    const second = await fetch(`${server.url}/api/day/2026-12-01/seal`, {
      method: 'POST',
    });
    expect(second.status).toBe(200);
    await expect(second.json()).resolves.toEqual({
      day: '2026-12-01',
      sealed: true,
      alreadySealed: true,
    });

    const current = await fetch(`${server.url}/api/day/2026-12-04/seal`, {
      method: 'POST',
    });
    expect(current.status).toBe(409);
    await expect(current.json()).resolves.toMatchObject({ error: 'day_not_ended' });
  });
});
