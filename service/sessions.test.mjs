import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createBlock } from './blocks.mjs';
import { closeDb, openDb } from './db.mjs';
import { dayOf } from './day.mjs';
import { startServer } from './server.mjs';
import { rebuildSessions, startSession, stopSession } from './sessions.mjs';

/** Noon on the fixture day: the day is current, so its writes are accepted. */
const NOW = new Date(2026, 11, 4, 12, 0, 0, 0);

/** @type {Awaited<ReturnType<typeof startServer>> | undefined} */
let app;
/** @type {string | undefined} */
let dir;

/** The fixtures are dated 2026-12-04; that is "today" for this suite. */
const FIXTURE_NOW = new Date(2026, 11, 4, 20, 0, 0, 0);

async function boot() {
  dir = await mkdtemp(join(tmpdir(), 'ppd-sessions-'));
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
    // A running session has not finished, so it has worked no whole minutes
    // yet; the live number belongs to the strip's timer.
    expect(day.stats).toEqual({ plannedMinutes: 60, workedMinutes: 0 });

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
    expect(Date.parse(day.openSession.startedAt)).toBe(FIXTURE_NOW.getTime());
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

describe('a session that crosses the midnight boundary', () => {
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

    // 23:30 on the 4th is the day that began at midnight; the stop at 00:10
    // is the next day's instant, but the session stays where it began.
    const start = new Date(2026, 11, 4, 23, 30, 0, 0);
    const end = new Date(2026, 11, 5, 0, 10, 0, 0);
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
    // Worked minutes are the day's stopped sessions, and this one is the 4th's.
    expect(dayBefore.stats.workedMinutes).toBe(40);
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

/** The session rows as they sit in the projection, in a comparable shape. */
function rows(server) {
  return server.db
    .prepare(
      `SELECT id, block_id, day, started_at, stopped_at
         FROM sessions
        ORDER BY started_at, id`,
    )
    .all()
    .map((row) => ({
      id: String(row.id),
      blockId: String(row.block_id),
      day: String(row.day),
      startedAt: String(row.started_at),
      stoppedAt: row.stopped_at === null ? null : String(row.stopped_at),
    }));
}

describe('one open session, enforced by the database', () => {
  it('refuses a second open row even when the write path is bypassed', async () => {
    const server = await boot();
    const block = await create(server);
    expect((await write(server, block.id, 'start')).status).toBe(200);

    expect(() =>
      server.db
        .prepare(
          `INSERT INTO sessions (id, block_id, day, started_at, stopped_at)
           VALUES (?, ?, ?, ?, NULL)`,
        )
        .run('rogue-session', block.id, '2026-12-04', '2026-12-04T09:00:00.000Z'),
    ).toThrow(/one_open_session/);

    const open = server.db
      .prepare('SELECT COUNT(*) AS n FROM sessions WHERE stopped_at IS NULL')
      .get();
    expect(open.n).toBe(1);
  });

  it('still allows any number of stopped rows', async () => {
    const server = await boot();
    const block = await create(server);
    const insert = server.db.prepare(
      `INSERT INTO sessions (id, block_id, day, started_at, stopped_at)
       VALUES (?, ?, ?, ?, ?)`,
    );

    insert.run('closed-a', block.id, '2026-12-04', '2026-12-04T09:00:00.000Z', '2026-12-04T10:00:00.000Z');
    insert.run('closed-b', block.id, '2026-12-04', '2026-12-04T11:00:00.000Z', '2026-12-04T11:00:00.000Z');

    expect(rows(server)).toHaveLength(2);
  });

  it('answers a database refusal as session_running, not a 500', async () => {
    const server = await boot();
    const block = await create(server);

    // Take a genuine SQLite refusal of this index from a scratch database, so
    // the mapping is tested against the real error and not a look-alike.
    const scratch = openDb(':memory:');
    const insert = scratch.prepare(
      `INSERT INTO sessions (id, block_id, day, started_at, stopped_at)
       VALUES (?, ?, ?, ?, NULL)`,
    );
    insert.run('first', block.id, '2026-12-04', '2026-12-04T09:00:00.000Z');
    /** @type {unknown} */
    let refusal;
    try {
      insert.run('second', block.id, '2026-12-04', '2026-12-04T09:00:00.000Z');
    } catch (error) {
      refusal = error;
    }
    closeDb(scratch);
    expect(refusal).toBeInstanceOf(Error);

    // A database that reads normally but refuses the session insert: what a
    // writer racing the check inside the transaction would hit.
    const refusing = {
      exec: (sql) => server.db.exec(sql),
      prepare(sql) {
        if (sql.includes('INSERT INTO sessions')) {
          return {
            run() {
              throw refusal;
            },
          };
        }
        return server.db.prepare(sql);
      },
    };

    const result = startSession(
      /** @type {import('node:sqlite').DatabaseSync} */ (/** @type {unknown} */ (refusing)),
      block.id,
    );
    expect(result).toMatchObject({ ok: false, error: 'session_running' });

    // The transaction rolled back: no event and no row survived the refusal.
    expect(eventsOfType(server, 'session_started')).toHaveLength(0);
    expect(rows(server)).toEqual([]);
  });
});

describe('session durations', () => {
  it('records 0 minutes for a 40-second session, never 1', async () => {
    const server = await boot();
    const block = createBlock(server.db, {
      day: '2026-12-04',
      startMin: 540,
      endMin: 600,
      title: 'Short',
    });
    expect(block.ok).toBe(true);
    if (!block.ok) return;

    const start = new Date(2026, 11, 4, 9, 0, 0, 0);
    const end = new Date(2026, 11, 4, 9, 0, 40, 0);
    expect(startSession(server.db, block.block.id, start)?.ok).toBe(true);
    const stopped = stopSession(server.db, block.block.id, end);

    expect(stopped).toMatchObject({ ok: true });
    if (!stopped?.ok) return;
    expect(stopped.session.minutes).toBe(0);

    const day = await readDay(server, '2026-12-04');
    expect(day.sessions[0].minutes).toBe(0);
    expect(day.stats.workedMinutes).toBe(0);
  });

  it('floors a 90-second session to 1 minute', async () => {
    const server = await boot();
    const block = createBlock(server.db, {
      day: '2026-12-04',
      startMin: 540,
      endMin: 600,
      title: 'Short',
    });
    expect(block.ok).toBe(true);
    if (!block.ok) return;

    startSession(server.db, block.block.id, new Date(2026, 11, 4, 9, 0, 0, 0));
    stopSession(server.db, block.block.id, new Date(2026, 11, 4, 9, 1, 30, 0));

    expect(rows(server)[0].stoppedAt).toBe(new Date(2026, 11, 4, 9, 1, 30, 0).toISOString());
    const day = await readDay(server, '2026-12-04');
    expect(day.sessions[0].minutes).toBe(1);
    expect(day.stats.workedMinutes).toBe(1);
  });
});

describe('the session day comes from the block, not from the clock', () => {
  it('writes the block day for a block started on another day', async () => {
    const server = await boot();
    const block = createBlock(server.db, {
      day: '2026-12-01',
      startMin: 540,
      endMin: 600,
      title: 'Older plan',
    });
    expect(block.ok).toBe(true);
    if (!block.ok) return;

    const started = startSession(server.db, block.block.id, new Date(2026, 11, 5, 9, 0, 0, 0));
    expect(started).toMatchObject({ ok: true, day: '2026-12-01' });
    if (!started?.ok) return;
    expect(started.session.day).toBe('2026-12-01');

    // The log keeps the session on its own day, so a rebuild can restore it.
    expect(eventsOfType(server, 'session_started')[0].day).toBe('2026-12-01');

    const own = await readDay(server, '2026-12-01');
    expect(own.sessions.map((session) => session.day)).toEqual(['2026-12-01']);
    expect(own.openSession).toMatchObject({ blockId: block.block.id, day: '2026-12-01' });

    // Today's page still learns that something runs, even though the session
    // is not one of its own.
    const today = await readDay(server, '2026-12-05');
    expect(today.sessions).toEqual([]);
    expect(today.openSession).toMatchObject({ blockId: block.block.id });
  });

  it('answers a stop after midnight for the day the session began', async () => {
    const server = await boot();
    const block = await create(server);

    // The page on the next morning shows today; the session it stops belongs to
    // the day before. A payload for that day must not be adopted as the page's.
    const today = dayOf(FIXTURE_NOW);
    const yesterday = dayOf(new Date(FIXTURE_NOW.getTime() - 48 * 60 * 60 * 1000));
    expect(yesterday).not.toBe(today);

    server.db
      .prepare(
        `INSERT INTO sessions (id, block_id, day, started_at, stopped_at)
         VALUES (?, ?, ?, ?, NULL)`,
      )
      .run(
        'crosses-midnight',
        block.id,
        yesterday,
        new Date(FIXTURE_NOW.getTime() - 60 * 60 * 1000).toISOString(),
      );

    const response = await write(server, block.id, 'stop');
    expect(response.status).toBe(200);
    const day = await response.json();

    expect(day.date).toBe(yesterday);
    expect(day.date).not.toBe(today);
    expect(day.sessions).toHaveLength(1);
    expect(day.sessions[0]).toMatchObject({ id: 'crosses-midnight', day: yesterday });
    expect(day.sessions[0].stoppedAt).not.toBeNull();
    expect(day.openSession).toBeNull();

    // The stop event states the moment it happened, which is today.
    const stopped = eventsOfType(server, 'session_stopped');
    expect(stopped).toHaveLength(1);
    expect(stopped[0].day).toBe(today);
  });
});

describe('rebuildSessions', () => {
  it('reconstructs the projection exactly, stopped rows and the open one', async () => {
    const server = await boot();
    const first = await create(server);
    const second = await create(server, { startMin: 660, endMin: 720, title: 'Review' });

    expect((await write(server, first.id, 'start')).status).toBe(200);
    expect((await write(server, first.id, 'stop')).status).toBe(200);
    expect((await write(server, second.id, 'start')).status).toBe(200);

    const before = rows(server);
    expect(before).toHaveLength(2);
    expect(before.filter((row) => row.stoppedAt === null)).toHaveLength(1);

    server.db.prepare('DELETE FROM sessions').run();
    expect(rows(server)).toEqual([]);

    const rebuilt = rebuildSessions(server.db);
    expect(rebuilt).toMatchObject({ ok: true, value: 3 });

    const after = rows(server);
    expect(after).toEqual(before);
    expect(after.map((row) => row.id)).toEqual(before.map((row) => row.id));
    expect(after.map((row) => row.startedAt)).toEqual(before.map((row) => row.startedAt));
    expect(after.map((row) => row.stoppedAt)).toEqual(before.map((row) => row.stoppedAt));
    // The rebuilt return of a day read is the same day it was.
    expect((await readDay(server)).openSession?.blockId).toBe(second.id);
  });

  it('rebuilds an empty projection into an empty one', async () => {
    const server = await boot();
    await create(server);

    expect(rows(server)).toEqual([]);
    expect(rebuildSessions(server.db)).toMatchObject({ ok: true, value: 0 });
    expect(rows(server)).toEqual([]);
  });

  it('skips a stop for a session that was never started', async () => {
    const server = await boot();
    const block = await create(server);

    server.db
      .prepare(
        `INSERT INTO events (id, at, day, type, payload)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        'event-orphan-stop',
        '2026-12-04T10:00:00.000Z',
        '2026-12-04',
        'session_stopped',
        JSON.stringify({
          sessionId: 'never-started',
          blockId: block.id,
          startedAt: '2026-12-04T09:00:00.000Z',
          stoppedAt: '2026-12-04T10:00:00.000Z',
          durationMinutes: 60,
        }),
      );

    expect(rebuildSessions(server.db)).toMatchObject({ ok: true, value: 0 });
    expect(rows(server)).toEqual([]);
  });
});

describe('POST /api/sessions/rebuild', () => {
  it('empties the projection, replays the log and answers {rebuilt}', async () => {
    const server = await boot();
    const block = await create(server);
    expect((await write(server, block.id, 'start')).status).toBe(200);
    expect((await write(server, block.id, 'stop')).status).toBe(200);

    const before = rows(server);
    server.db.prepare('DELETE FROM sessions').run();
    expect(rows(server)).toEqual([]);

    const response = await fetch(`${server.url}/api/sessions/rebuild`, { method: 'POST' });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ rebuilt: 2 });
    expect(rows(server)).toEqual(before);
  });

  it('answers 405 for a method the path does not take', async () => {
    const server = await boot();

    const get = await fetch(`${server.url}/api/sessions/rebuild`);
    expect(get.status).toBe(405);
    expect(get.headers.get('allow')).toBe('POST, OPTIONS');

    const wrong = await fetch(`${server.url}/api/sessions/rebuild`, { method: 'PATCH' });
    expect(wrong.status).toBe(405);
  });
});
