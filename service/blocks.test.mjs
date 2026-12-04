import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { rebuildDay } from './blocks.mjs';
import { startServer } from './server.mjs';

/** @type {Awaited<ReturnType<typeof startServer>> | undefined} */
let app;
/** @type {string | undefined} */
let dir;

async function boot() {
  dir = await mkdtemp(join(tmpdir(), 'ppd-blocks-'));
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
        day: '2026-12-04',
        startMin: 540,
        endMin: 600,
        title: 'Deep work',
        conflict: false,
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
    expect(replayed).toBe(5);

    const after = await readDay(server);
    expect(after.blocks).toEqual(before.blocks);
    expect(after.stats).toEqual(before.stats);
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
