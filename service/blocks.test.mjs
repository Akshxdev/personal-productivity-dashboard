import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DAY_MINUTES,
  createBlock,
  duplicateBlock,
  readDayProjection,
  rebuildDay,
  removeBlock,
  restoreBlock,
} from './blocks.mjs';
import { sealDay } from './seal.mjs';
import { startServer } from './server.mjs';

/**
 * The service clock is fixed at noon on 2026-12-04, the day these tests build
 * on. They are about blocks, not about time passing: a suite that reads the
 * machine's clock would start refusing its own writes the day after its
 * fixtures, because a past day is sealed and a sealed day is read-only.
 */
const NOW = new Date(2026, 11, 4, 12, 0, 0, 0);

/** @type {Awaited<ReturnType<typeof startServer>> | undefined} */
let app;
/** @type {string | undefined} */
let dir;

/** The fixtures are dated 2026-12-04; that is "today" for this suite. */
const FIXTURE_NOW = new Date(2026, 11, 4, 20, 0, 0, 0);

async function boot() {
  dir = await mkdtemp(join(tmpdir(), 'ppd-blocks-'));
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

/**
 * @param {string} url
 * @param {unknown} body
 * @param {string} [method]
 */
function request(url, body, method = 'POST') {
  return fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function created(overrides = {}) {
  return {
    day: '2026-12-04',
    startMin: 540,
    endMin: 600,
    title: 'Deep work',
    ...overrides,
  };
}

/**
 * @param {Awaited<ReturnType<typeof boot>>} server
 */
async function create(server, overrides = {}) {
  const response = await request(`${server.url}/api/blocks`, created(overrides));
  expect(response.status).toBe(201);
  return response.json();
}

/**
 * @param {Awaited<ReturnType<typeof boot>>} server
 */
function events(server) {
  return server.db
    .prepare('SELECT id, at, day, type, payload FROM events ORDER BY rowid')
    .all()
    .map((row) => ({
      id: String(row.id),
      at: String(row.at),
      day: String(row.day),
      type: String(row.type),
      payload: JSON.parse(String(row.payload)),
    }));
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

describe('POST /api/blocks', () => {
  it('creates a block, returns it, and reads it back on the day', async () => {
    const server = await boot();
    const response = await request(
      `${server.url}/api/blocks`,
      created({ title: '  Deep work  ' }),
    );

    expect(response.status).toBe(201);
    const block = await response.json();
    expect(block).toMatchObject({
      day: '2026-12-04',
      startMin: 540,
      endMin: 600,
      title: 'Deep work',
      conflict: false,
    });
    expect(typeof block.id).toBe('string');
    expect(block.id.length).toBeGreaterThan(10);

    const day = await readDay(server);
    expect(day.blocks).toEqual([
      {
        id: block.id,
        taskId: null,
        ideaId: null,
        day: '2026-12-04',
        startMin: 540,
        endMin: 600,
        title: 'Deep work',
        conflict: false,
        plannedMinutes: 60,
        workedMinutes: 0,
        coverage: 0,
        outcome: 'missed',
      },
    ]);
    expect(day.stats.plannedMinutes).toBe(60);
  });

  it.each([
    ['a bad day key', { day: '2026-02-30' }, 'invalid_day'],
    ['a start after the end', { startMin: 600, endMin: 540 }, 'invalid_range'],
    ['equal edges', { startMin: 600, endMin: 600 }, 'invalid_range'],
    ['off-grid minutes', { startMin: 545, endMin: 600 }, 'invalid_range'],
    ['an end past the day', { startMin: 1400, endMin: 1455 }, 'invalid_range'],
    ['a negative start', { startMin: -15, endMin: 60 }, 'invalid_range'],
    ['a non-numeric start', { startMin: '540' }, 'invalid_range'],
    ['an empty title', { title: '   ' }, 'invalid_title'],
    ['a title over 200 characters', { title: 'x'.repeat(201) }, 'invalid_title'],
  ])('rejects %s', async (_label, overrides, error) => {
    const server = await boot();
    const response = await request(`${server.url}/api/blocks`, created(overrides));

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe(error);
    expect(typeof body.detail).toBe('string');
    expect(events(server)).toHaveLength(0);
  });

  it('rejects a body that is not JSON', async () => {
    const server = await boot();
    const response = await fetch(`${server.url}/api/blocks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not json',
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'invalid_json' });
    expect(events(server)).toHaveLength(0);
  });
});

describe('PATCH /api/blocks/:id', () => {
  it('moves a block and writes block_moved once', async () => {
    const server = await boot();
    const block = await create(server);

    const response = await request(
      `${server.url}/api/blocks/${block.id}`,
      { startMin: 555, endMin: 615 },
      'PATCH',
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      id: block.id,
      startMin: 555,
      endMin: 615,
      title: 'Deep work',
    });

    const log = events(server);
    expect(log.map((event) => event.type)).toEqual(['block_created', 'block_moved']);
    expect(log[1]).toMatchObject({
      day: '2026-12-04',
      payload: {
        blockId: block.id,
        from: { startMin: 540, endMin: 600 },
        to: { startMin: 555, endMin: 615 },
      },
    });
    expect(Number.isNaN(Date.parse(log[1].at))).toBe(false);
  });

  it('resizes a block and writes block_resized once', async () => {
    const server = await boot();
    const block = await create(server);

    const response = await request(
      `${server.url}/api/blocks/${block.id}`,
      { endMin: 615 },
      'PATCH',
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ endMin: 615 });

    const log = events(server);
    expect(log.map((event) => event.type)).toEqual(['block_created', 'block_resized']);
    expect(log[1].payload).toEqual({
      blockId: block.id,
      from: { startMin: 540, endMin: 600 },
      to: { startMin: 540, endMin: 615 },
    });
  });

  it('renames a block and writes block_renamed once', async () => {
    const server = await boot();
    const block = await create(server, { title: 'Old name' });

    const response = await request(
      `${server.url}/api/blocks/${block.id}`,
      { title: 'New name' },
      'PATCH',
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ title: 'New name' });

    const log = events(server);
    expect(log.map((event) => event.type)).toEqual(['block_created', 'block_renamed']);
    expect(log[1].payload).toEqual({
      blockId: block.id,
      from: 'Old name',
      to: 'New name',
    });
  });

  it('rejects the same bad values as create', async () => {
    const server = await boot();
    const block = await create(server);

    for (const [patch, error] of [
      [{ startMin: 630, endMin: 600 }, 'invalid_range'],
      [{ endMin: 610 }, 'invalid_range'],
      [{ startMin: 540, endMin: 1455 }, 'invalid_range'],
      [{ title: '  ' }, 'invalid_title'],
      [{}, 'invalid_patch'],
    ]) {
      const response = await request(
        `${server.url}/api/blocks/${block.id}`,
        patch,
        'PATCH',
      );
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error });
    }

    expect(events(server)).toHaveLength(1);
  });

  it('answers 404 for an unknown id', async () => {
    const server = await boot();
    const response = await request(
      `${server.url}/api/blocks/does-not-exist`,
      { title: 'Nope' },
      'PATCH',
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ error: 'not_found' });
  });

  it('writes no event for a no-op patch', async () => {
    const server = await boot();
    const block = await create(server);

    const response = await request(
      `${server.url}/api/blocks/${block.id}`,
      { startMin: 540, endMin: 600, title: 'Deep work' },
      'PATCH',
    );

    expect(response.status).toBe(200);
    expect(events(server)).toHaveLength(1);
  });
});

describe('conflict', () => {
  it('marks both blocks of an overlapping pair', async () => {
    const server = await boot();
    const first = await create(server, { startMin: 540, endMin: 600 });
    const second = await create(server, {
      startMin: 570,
      endMin: 630,
      title: 'Interrupt',
    });

    const day = await readDay(server);
    expect(day.blocks.find((block) => block.id === first.id).conflict).toBe(true);
    expect(day.blocks.find((block) => block.id === second.id).conflict).toBe(true);
  });

  it('does not mark adjacent blocks', async () => {
    const server = await boot();
    const first = await create(server, { startMin: 540, endMin: 600 });
    const second = await create(server, { startMin: 600, endMin: 660 });

    const day = await readDay(server);
    expect(day.blocks.find((block) => block.id === first.id).conflict).toBe(false);
    expect(day.blocks.find((block) => block.id === second.id).conflict).toBe(false);
  });
});

describe('rebuildDay', () => {
  it('reproduces the projection from events after the blocks table is emptied', async () => {
    const server = await boot();
    const block = await create(server, { title: 'Plan' });

    await request(
      `${server.url}/api/blocks/${block.id}`,
      { startMin: 555, endMin: 615 },
      'PATCH',
    );
    await request(`${server.url}/api/blocks/${block.id}`, { endMin: 630 }, 'PATCH');
    await request(`${server.url}/api/blocks/${block.id}`, { title: 'Plan, revised' }, 'PATCH');
    await create(server, { startMin: 615, endMin: 675, title: 'Overlap' });

    const before = await readDay(server);
    server.db.prepare('DELETE FROM blocks').run();
    expect((await readDay(server)).blocks).toEqual([]);

    const replayed = rebuildDay(server.db, '2026-12-04');
    expect(replayed).toMatchObject({ ok: true, value: 5 });

    const after = await readDay(server);
    expect(after.blocks).toEqual(before.blocks);
    expect(after.stats).toEqual(before.stats);
  });
});

describe('validation in the data layer', () => {
  it('createBlock refuses a bad range without writing an event or a row', async () => {
    const server = await boot();

    const result = createBlock(server.db, {
      day: '2026-12-04',
      startMin: 600,
      endMin: 540,
      title: 'Backwards',
    });

    expect(result).toMatchObject({ ok: false, error: 'invalid_range' });
    expect(events(server)).toHaveLength(0);
    expect(server.db.prepare('SELECT COUNT(*) AS n FROM blocks').get().n).toBe(0);
  });

  it('createBlock refuses a bad day and a bad title too', async () => {
    const server = await boot();

    expect(
      createBlock(server.db, {
        day: '2026-02-30',
        startMin: 540,
        endMin: 600,
        title: 'Nope',
      }),
    ).toMatchObject({ ok: false, error: 'invalid_day' });

    expect(
      createBlock(server.db, {
        day: '2026-12-04',
        startMin: 540,
        endMin: 600,
        title: '   ',
      }),
    ).toMatchObject({ ok: false, error: 'invalid_title' });

    expect(events(server)).toHaveLength(0);
  });
});

describe('rebuildDay accounting', () => {
  it('replays and counts only the block events it understands', async () => {
    const server = await boot();
    const block = await create(server);

    server.db
      .prepare(
        `INSERT INTO events (id, at, day, type, payload)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        'event-noise',
        '2026-12-04T09:00:00.000Z',
        '2026-12-04',
        'started',
        JSON.stringify({ blockId: block.id }),
      );

    server.db.prepare('DELETE FROM blocks').run();
    const result = rebuildDay(server.db, '2026-12-04');

    expect(result).toMatchObject({ ok: true, value: 1 });
    expect(server.db.prepare('SELECT COUNT(*) AS n FROM blocks').get().n).toBe(1);
  });

  it('drives the row day from the event row, not the payload', async () => {
    const server = await boot();
    server.db
      .prepare(
        `INSERT INTO events (id, at, day, type, payload)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        'event-mislabelled',
        '2026-12-04T09:00:00.000Z',
        '2026-12-04',
        'block_created',
        JSON.stringify({
          blockId: 'mislabelled',
          day: '2026-12-05',
          startMin: 540,
          endMin: 600,
          title: 'Mislabelled',
        }),
      );

    expect(rebuildDay(server.db, '2026-12-04')).toMatchObject({ ok: true, value: 1 });
    expect(
      String(
        server.db.prepare('SELECT day FROM blocks WHERE id = ?').get('mislabelled').day,
      ),
    ).toBe('2026-12-04');
  });

  it('refuses a bad day key', async () => {
    const server = await boot();
    expect(rebuildDay(server.db, '2026-02-30')).toMatchObject({
      ok: false,
      error: 'invalid_day',
    });
  });
});

describe('POST /api/day/:date/rebuild', () => {
  it('empties the projection, rebuilds it and answers {rebuilt}', async () => {
    const server = await boot();
    const block = await create(server);

    server.db.prepare('DELETE FROM blocks').run();
    expect((await readDay(server)).blocks).toEqual([]);

    const response = await fetch(`${server.url}/api/day/2026-12-04/rebuild`, {
      method: 'POST',
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ rebuilt: 1 });
    const after = await readDay(server);
    expect(after.blocks.map((candidate) => candidate.id)).toEqual([block.id]);
  });

  it('answers 400 for a bad day and 405 for a wrong method', async () => {
    const server = await boot();

    const badDay = await fetch(`${server.url}/api/day/2026-02-30/rebuild`, {
      method: 'POST',
    });
    expect(badDay.status).toBe(400);
    await expect(badDay.json()).resolves.toMatchObject({ error: 'invalid_day' });

    const wrongMethod = await fetch(`${server.url}/api/day/2026-12-04/rebuild`);
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get('allow')).toContain('POST');
  });
});

describe('bad input at the boundary', () => {
  it('answers 413 for a body over the limit instead of dropping the socket', async () => {
    const server = await boot();
    const response = await fetch(`${server.url}/api/blocks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(created({ title: 'x'.repeat(70 * 1024) })),
    });

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({ error: 'body_too_large' });
  });

  it('answers 400 bad_id for an id that is not valid URL encoding', async () => {
    const server = await boot();
    const response = await fetch(`${server.url}/api/blocks/%zz`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Nope' }),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'bad_id' });
  });
});

describe('method guards on the block paths', () => {
  it('serves GET /api/blocks as the day read', async () => {
    const server = await boot();
    const block = await create(server);

    const response = await fetch(`${server.url}/api/blocks?day=2026-12-04`);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.blocks.map((candidate) => candidate.id)).toEqual([block.id]);
  });

  it('answers 405 for a method the collection does not take', async () => {
    const server = await boot();
    const response = await fetch(`${server.url}/api/blocks`, { method: 'PUT' });

    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, POST, OPTIONS');
  });

  it('answers 404 for DELETE on an unknown block', async () => {
    const server = await boot();

    const response = await fetch(`${server.url}/api/blocks/does-not-exist`, {
      method: 'DELETE',
    });
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ error: 'not_found' });
    expect(events(server)).toHaveLength(0);
  });
});

describe('DELETE /api/blocks/:id — removal as an event', () => {
  it('appends block_removed, drops the projection row and answers with the snapshot', async () => {
    const server = await boot();
    const block = await create(server);

    const response = await fetch(`${server.url}/api/blocks/${block.id}`, {
      method: 'DELETE',
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      id: block.id,
      day: '2026-12-04',
      startMin: 540,
      endMin: 600,
      title: 'Deep work',
    });

    expect((await readDay(server)).blocks).toEqual([]);

    const log = events(server);
    expect(log.map((event) => event.type)).toEqual(['block_created', 'block_removed']);
    expect(log[1].payload).toMatchObject({
      blockId: block.id,
      title: 'Deep work',
      startMin: 540,
      endMin: 600,
    });
  });

  it('still reads in the day log as a removal, named from the event itself', async () => {
    const server = await boot();
    const block = await create(server);
    await fetch(`${server.url}/api/blocks/${block.id}`, { method: 'DELETE' });

    const response = await fetch(`${server.url}/api/day/2026-12-04/log`);
    expect(response.status).toBe(200);
    const body = await response.json();
    const removal = body.entries.find((entry) => entry.type === 'block_removed');
    expect(removal).toMatchObject({
      sentence: 'Removed "Deep work", 09:00–10:00',
      subject: { kind: 'block', label: 'Deep work' },
    });
  });

  it('refuses a running block with the reason, and writes nothing', async () => {
    const server = await boot();
    const block = await create(server);

    const started = await fetch(`${server.url}/api/blocks/${block.id}/start`, {
      method: 'POST',
    });
    expect(started.status).toBe(200);

    const response = await fetch(`${server.url}/api/blocks/${block.id}`, {
      method: 'DELETE',
    });
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: 'block_running',
      detail: expect.stringContaining('Stop its session'),
    });

    expect((await readDay(server)).blocks.map((candidate) => candidate.id)).toEqual([
      block.id,
    ]);
    expect(events(server).map((event) => event.type)).not.toContain('block_removed');

    const stopped = await fetch(`${server.url}/api/blocks/${block.id}/stop`, {
      method: 'POST',
    });
    expect(stopped.status).toBe(200);
    const removed = await fetch(`${server.url}/api/blocks/${block.id}`, {
      method: 'DELETE',
    });
    expect(removed.status).toBe(200);
    expect((await readDay(server)).blocks).toEqual([]);
  });

  it('replays a removal: the rebuilt day stays empty', async () => {
    const server = await boot();
    const block = await create(server);
    await fetch(`${server.url}/api/blocks/${block.id}`, { method: 'DELETE' });

    server.db.prepare('DELETE FROM blocks').run();
    expect(rebuildDay(server.db, '2026-12-04')).toMatchObject({ ok: true, value: 2 });
    expect((await readDay(server)).blocks).toEqual([]);
  });
});

describe('POST /api/blocks/:id/restore — undoing a removal', () => {
  it('puts the same block back, with the same id, and appends block_restored', async () => {
    const server = await boot();
    const block = await create(server);
    await fetch(`${server.url}/api/blocks/${block.id}`, { method: 'DELETE' });

    const response = await fetch(`${server.url}/api/blocks/${block.id}/restore`, {
      method: 'POST',
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      id: block.id,
      startMin: 540,
      endMin: 600,
      title: 'Deep work',
    });

    expect((await readDay(server)).blocks.map((candidate) => candidate.id)).toEqual([
      block.id,
    ]);
    expect(events(server).map((event) => event.type)).toEqual([
      'block_created',
      'block_removed',
      'block_restored',
    ]);
  });

  it('replays a restore: the rebuilt day holds the block again', async () => {
    const server = await boot();
    const block = await create(server);
    await fetch(`${server.url}/api/blocks/${block.id}`, { method: 'DELETE' });
    await fetch(`${server.url}/api/blocks/${block.id}/restore`, { method: 'POST' });

    server.db.prepare('DELETE FROM blocks').run();
    expect(rebuildDay(server.db, '2026-12-04')).toMatchObject({ ok: true, value: 3 });
    expect((await readDay(server)).blocks.map((candidate) => candidate.id)).toEqual([
      block.id,
    ]);
  });

  it('refuses a second restore, a restore of a live block, and an unknown id', async () => {
    const server = await boot();
    const block = await create(server);

    const live = await fetch(`${server.url}/api/blocks/${block.id}/restore`, {
      method: 'POST',
    });
    expect(live.status).toBe(409);
    await expect(live.json()).resolves.toMatchObject({ error: 'block_not_removed' });

    await fetch(`${server.url}/api/blocks/${block.id}`, { method: 'DELETE' });
    await fetch(`${server.url}/api/blocks/${block.id}/restore`, { method: 'POST' });
    const second = await fetch(`${server.url}/api/blocks/${block.id}/restore`, {
      method: 'POST',
    });
    expect(second.status).toBe(409);

    const unknown = await fetch(`${server.url}/api/blocks/does-not-exist/restore`, {
      method: 'POST',
    });
    expect(unknown.status).toBe(404);

    expect(events(server).map((event) => event.type)).toEqual([
      'block_created',
      'block_removed',
      'block_restored',
    ]);
  });
});

describe('POST /api/blocks/:id/duplicate', () => {
  it('creates a fresh block with a new id and the same day, window and title', async () => {
    const server = await boot();
    const block = await create(server);

    const response = await fetch(`${server.url}/api/blocks/${block.id}/duplicate`, {
      method: 'POST',
    });
    expect(response.status).toBe(201);
    const copy = await response.json();
    expect(copy).toMatchObject({
      day: '2026-12-04',
      startMin: 540,
      endMin: 600,
      title: 'Deep work',
    });
    expect(copy.id).not.toBe(block.id);

    const day = await readDay(server);
    expect(day.blocks).toHaveLength(2);
    expect(day.blocks.every((candidate) => candidate.conflict)).toBe(true);
    expect(events(server).map((event) => event.type)).toEqual([
      'block_created',
      'block_created',
    ]);
  });

  it('answers 404 for an unknown id and writes nothing', async () => {
    const server = await boot();
    const response = await fetch(`${server.url}/api/blocks/does-not-exist/duplicate`, {
      method: 'POST',
    });
    expect(response.status).toBe(404);
    expect(events(server)).toHaveLength(0);
  });
});

describe('block actions on a sealed day', () => {
  it('refuses removal, restore and duplicate in the data layer', async () => {
    const server = await boot();
    const created = createBlock(
      server.db,
      { day: '2026-12-03', startMin: 540, endMin: 600, title: 'Yesterday' },
      FIXTURE_NOW,
    );
    expect(created.ok).toBe(true);
    const removed = removeBlock(server.db, created.block.id, FIXTURE_NOW);
    expect(removed.ok).toBe(true);

    expect(sealDay(server.db, '2026-12-03', FIXTURE_NOW)).toMatchObject({ ok: true });

    expect(restoreBlock(server.db, created.block.id, FIXTURE_NOW)).toMatchObject({
      ok: false,
      error: 'day_sealed',
    });
    expect(
      events(server).map((event) => event.type),
    ).not.toContain('block_restored');
    expect(server.db.prepare('SELECT COUNT(*) AS n FROM blocks').get().n).toBe(0);
  });

  it('refuses removing and duplicating a block on the sealed day', async () => {
    const server = await boot();
    const created = createBlock(
      server.db,
      { day: '2026-12-03', startMin: 540, endMin: 600, title: 'Yesterday' },
      FIXTURE_NOW,
    );
    expect(created.ok).toBe(true);
    expect(sealDay(server.db, '2026-12-03', FIXTURE_NOW)).toMatchObject({ ok: true });

    expect(removeBlock(server.db, created.block.id, FIXTURE_NOW)).toMatchObject({
      ok: false,
      error: 'day_sealed',
    });
    expect(duplicateBlock(server.db, created.block.id, FIXTURE_NOW)).toMatchObject({
      ok: false,
      error: 'day_sealed',
    });
    expect(server.db.prepare('SELECT COUNT(*) AS n FROM blocks').get().n).toBe(1);
  });
});

describe('CORS for writes', () => {
  it('answers a preflight that asks for PATCH', async () => {
    const server = await boot();
    const response = await fetch(`${server.url}/api/blocks/x`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:5173',
        'Access-Control-Request-Method': 'PATCH',
      },
    });

    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe(
      'http://localhost:5173',
    );
    expect(response.headers.get('access-control-allow-methods')).toContain('PATCH');
    expect(response.headers.get('access-control-allow-methods')).toContain('POST');
  });
});


describe('a block that reaches past the end of its day', () => {
  it('is clipped at 24:00 by the day read, because the model has one row per day', async () => {
    const server = await boot();
    // No write path accepts this; it stands for an imported or older row.
    server.db
      .prepare(
        `INSERT INTO blocks (id, task_id, idea_id, day, start_min, end_min, title)
         VALUES (?, NULL, NULL, ?, ?, ?, ?)`,
      )
      .run('cross-midnight', '2026-12-04', 1410, 1470, 'Past midnight');

    const day = readDayProjection(server.db, '2026-12-04', FIXTURE_NOW);
    expect(day.blocks).toHaveLength(1);
    expect(day.blocks[0]).toMatchObject({
      startMin: 1410,
      endMin: DAY_MINUTES,
      plannedMinutes: DAY_MINUTES - 1410,
    });
    // The remainder is not projected onto the next day yet; that needs the
    // event model to carry one span across two dates (spec decision 5).
    expect(readDayProjection(server.db, '2026-12-05', FIXTURE_NOW).blocks).toEqual([]);
  });
});
