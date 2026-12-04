import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createBlock } from './blocks.mjs';
import { dayOf } from './day.mjs';
import { startServer } from './server.mjs';
import { startSession, stopSession } from './sessions.mjs';

/** @type {Awaited<ReturnType<typeof startServer>> | undefined} */
let app;
/** @type {string | undefined} */
let dir;

async function boot() {
  dir = await mkdtemp(join(tmpdir(), 'ppd-sessions-'));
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
 * @param {Awaited<ReturnType<typeof boot>>} server
 * @param {string} id
 * @param {'start' | 'stop'} action
 */
function write(server, id, action) {
  return fetch(`${server.url}/api/blocks/${encodeURIComponent(id)}/${action}`, {
    method: 'POST',
  });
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
 */
function events(server) {
  return server.db
    .prepare('SELECT id, at, day, type, payload FROM events ORDER BY rowid')
    .all()
    .map((row) => ({
      at: String(row.at),
      day: String(row.day),
      type: String(row.type),
      payload: JSON.parse(String(row.payload)),
    }));
}

/**
 * @param {Awaited<ReturnType<typeof boot>>} server
 * @param {string} [type]
 */
function eventsOfType(server, type) {
  return events(server).filter((event) => (type ? event.type === type : true));
}

/**
 * @param {Awaited<ReturnType<typeof boot>>} server
 */
function sessionEvents(server) {
  return events(server).filter((event) => event.type.startsWith('session_'));
}

describe('POST /api/blocks/:id/start', () => {
  it('opens a session and returns the day that now carries it', async () => {
    const server = await boot();
    const block = await create(server);

    const response = await write(server, block.id, 'start');
    expect(response.status).toBe(200);
    const day = await response.json();

    expect(day.date).toBe('2026-12-04');
    expect(day.openSession).toMatchObject({
      blockId: block.id,
      day: '2026-12-04',
      title: 'Deep work',
    });
    expect(Number.isNaN(Date.parse(day.openSession.startedAt))).toBe(false);
    expect(day.sessions).toHaveLength(1);
    expect(day.sessions[0]).toMatchObject({ blockId: block.id, stoppedAt: null, minutes: null });

    const started = eventsOfType(server, 'session_started');
    expect(started).toHaveLength(1);
    expect(started[0].payload).toMatchObject({ blockId: block.id });
    expect(started[0].payload.sessionId).toBe(day.sessions[0].id);
  });

  it('gives the block a running elapsed time from its start', async () => {
    const server = await boot();
    const block = await create(server);

    const response = await write(server, block.id, 'start');
    const day = await response.json();

    // The page computes the timer from startedAt; it must be the moment of the
    // write, not the moment of the read.
    const elapsed = Date.now() - Date.parse(day.openSession.startedAt);
    expect(elapsed).toBeGreaterThanOrEqual(0);
    expect(elapsed).toBeLessThan(5_000);
  });

  it('refuses to start the same block twice', async () => {
    const server = await boot();
    const block = await create(server);

    expect((await write(server, block.id, 'start')).status).toBe(200);
    const second = await write(server, block.id, 'start');

    expect(second.status).toBe(409);
    await expect(second.json()).resolves.toMatchObject({ error: 'session_running' });
    expect(server.db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n).toBe(1);
    expect(eventsOfType(server, 'session_started')).toHaveLength(1);
  });

  it('refuses a second block while one is running', async () => {
    const server = await boot();
    const first = await create(server);
    const second = await create(server, { startMin: 660, endMin: 720, title: 'Review' });

    expect((await write(server, first.id, 'start')).status).toBe(200);
    const refused = await write(server, second.id, 'start');

    expect(refused.status).toBe(409);
    await expect(refused.json()).resolves.toMatchObject({ error: 'session_running' });

    // The one current item is still the first block, and no event was written
    // for the refusal.
    const day = await readDay(server);
    expect(day.openSession.blockId).toBe(first.id);
    expect(eventsOfType(server, 'session_started')).toHaveLength(1);
    expect(day.sessions.map((session) => session.blockId)).toEqual([first.id]);
  });

  it('answers 404 for a block that does not exist', async () => {
    const server = await boot();
    const response = await write(server, 'no-such-block', 'start');

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ error: 'not_found' });
  });

  it('answers 405 for a method the path does not take', async () => {
    const server = await boot();
    const block = await create(server);
    const response = await fetch(`${server.url}/api/blocks/${block.id}/start`);

    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST, OPTIONS');
  });

  it('answers 400 bad_id for an id that is not valid URL encoding', async () => {
    const server = await boot();
    const response = await fetch(`${server.url}/api/blocks/%zz/start`, { method: 'POST' });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'bad_id' });
  });
});

describe('POST /api/blocks/:id/stop', () => {
  it('closes the session and writes session_stopped with the duration', async () => {
    const server = await boot();
    const block = await create(server);

    const started = await (await write(server, block.id, 'start')).json();
    const response = await write(server, block.id, 'stop');
    expect(response.status).toBe(200);
    const day = await response.json();

    expect(day.openSession).toBeNull();
    expect(day.sessions).toHaveLength(1);
    expect(day.sessions[0].stoppedAt).not.toBeNull();
    expect(typeof day.sessions[0].minutes).toBe('number');

    const stopped = eventsOfType(server, 'session_stopped');
    expect(stopped).toHaveLength(1);
    expect(stopped[0].payload.sessionId).toBe(started.sessions[0].id);
    expect(stopped[0].payload.blockId).toBe(block.id);
    expect(stopped[0].payload.durationMinutes).toBe(day.sessions[0].minutes);
    expect(Number.isNaN(Date.parse(stopped[0].payload.startedAt))).toBe(false);
    expect(Number.isNaN(Date.parse(stopped[0].payload.stoppedAt))).toBe(false);
  });

  it('refuses to stop a block that is not running', async () => {
    const server = await boot();
    const block = await create(server);

    const response = await write(server, block.id, 'stop');
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: 'not_running' });
    expect(eventsOfType(server, 'session_stopped')).toHaveLength(0);
  });

  it('refuses a second stop of the same session', async () => {
    const server = await boot();
    const block = await create(server);

    expect((await write(server, block.id, 'start')).status).toBe(200);
    expect((await write(server, block.id, 'stop')).status).toBe(200);
    const again = await write(server, block.id, 'stop');

    expect(again.status).toBe(409);
    await expect(again.json()).resolves.toMatchObject({ error: 'not_running' });
    expect(eventsOfType(server, 'session_stopped')).toHaveLength(1);
  });

  it('refuses to stop a different block while one runs', async () => {
    const server = await boot();
    const running = await create(server);
    const idle = await create(server, { startMin: 660, endMin: 720, title: 'Review' });

    expect((await write(server, running.id, 'start')).status).toBe(200);
    const response = await write(server, idle.id, 'stop');

    expect(response.status).toBe(409);
    const day = await readDay(server);
    expect(day.openSession.blockId).toBe(running.id);
  });

  it('answers 404 for a block that does not exist', async () => {
    const server = await boot();
    const response = await write(server, 'no-such-block', 'stop');
    expect(response.status).toBe(404);
  });
});

describe('a day read with no sessions', () => {
  it('reports an empty session list and nothing running', async () => {
    const server = await boot();
    await create(server);

    const day = await readDay(server);
    expect(day.sessions).toEqual([]);
    expect(day.openSession).toBeNull();
    expect(day.blocks).toHaveLength(1);
  });
});

describe('session state survives a reload', () => {
  it('reads the open session back after a fresh day request', async () => {
    const server = await boot();
    const block = await create(server);

    const started = await (await write(server, block.id, 'start')).json();

    // A reload is a new day read: the session is a projection of events, so the
    // page must find it running without holding anything in memory.
    const reloaded = await readDay(server);
    expect(reloaded.openSession).toMatchObject({
      blockId: block.id,
      startedAt: started.openSession.startedAt,
    });
    expect(reloaded.sessions[0].stoppedAt).toBeNull();
  });

  it('reads the closed session and its minutes back after a reload', async () => {
    const server = await boot();
    const block = await create(server);

    expect((await write(server, block.id, 'start')).status).toBe(200);
    expect((await write(server, block.id, 'stop')).status).toBe(200);

    const reloaded = await readDay(server);
    expect(reloaded.openSession).toBeNull();
    expect(reloaded.sessions).toHaveLength(1);
    expect(reloaded.sessions[0].stoppedAt).not.toBeNull();
  });
});

describe('a session that crosses the 05:00 boundary', () => {
  it('keeps the session on the day it began and spans the boundary', async () => {
    const server = await boot();
    const block = createBlock(server.db, {
      day: '2026-12-04',
      startMin: 1380,
      endMin: 1440,
      title: 'Late session',
    });
    expect(block.ok).toBe(true);
    if (!block.ok) return;

    // 04:30 on the 5th is still the day that began on the 4th (ADR 0002).
    const start = new Date(2026, 11, 5, 4, 30, 0, 0);
    const end = new Date(2026, 11, 5, 5, 10, 0, 0);
    expect(dayOf(start)).toBe('2026-12-04');
    expect(dayOf(end)).toBe('2026-12-05');

    const started = startSession(server.db, block.block.id, start);
    expect(started?.ok).toBe(true);
    const stopped = stopSession(server.db, block.block.id, end);
    expect(stopped?.ok).toBe(true);

    const dayBefore = await readDay(server, '2026-12-04');
    expect(dayBefore.sessions).toHaveLength(1);
    expect(dayBefore.sessions[0]).toMatchObject({
      day: '2026-12-04',
      stoppedAt: end.toISOString(),
      minutes: 40,
    });
    expect(dayBefore.openSession).toBeNull();

    // The session belongs to one day only: the next day does not inherit it.
    const dayAfter = await readDay(server, '2026-12-05');
    expect(dayAfter.sessions).toEqual([]);

    // Each event states the day its own timestamp falls in.
    const log = sessionEvents(server);
    expect(log.map((event) => event.type)).toEqual(['session_started', 'session_stopped']);
    expect(log.map((event) => event.day)).toEqual(['2026-12-04', '2026-12-05']);
    expect(log[1].payload.durationMinutes).toBe(40);
  });
});
