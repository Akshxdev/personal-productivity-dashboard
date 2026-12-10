import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { rebuildDay } from './blocks.mjs';
import { closeDb, openDb } from './db.mjs';
import {
  createIdea,
  firstFreeCandidateStart,
  readIdeas,
  rebuildIdeas,
  updateIdea,
} from './ideas.mjs';
import { startServer } from './server.mjs';

/** Noon on the fixture day: current, so its plan can still be changed. */
const NOW = new Date(2026, 11, 4, 12, 0, 0, 0);

/** @type {Awaited<ReturnType<typeof startServer>> | undefined} */
let app;
/** @type {string | undefined} */
let dir;

/** The fixtures are dated 2026-12-04; that is "today" for this suite. */
const FIXTURE_NOW = new Date(2026, 11, 4, 20, 0, 0, 0);

async function boot() {
  dir = await mkdtemp(join(tmpdir(), 'ppd-ideas-'));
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

/**
 * @param {Awaited<ReturnType<typeof boot>>} server
 */
async function create(server, overrides = {}) {
  const response = await request(`${server.url}/api/ideas`, {
    title: 'A standing idea',
    ...overrides,
  });
  expect(response.status).toBe(201);
  return response.json();
}

/**
 * @param {Awaited<ReturnType<typeof boot>>} server
 */
async function list(server, query = '') {
  const response = await fetch(`${server.url}/api/ideas${query}`);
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
      id: String(row.id),
      at: String(row.at),
      day: String(row.day),
      type: String(row.type),
      payload: JSON.parse(String(row.payload)),
    }));
}

/**
 * @param {Awaited<ReturnType<typeof boot>>} server
 */
function blocks(server) {
  return server.db
    .prepare('SELECT id, task_id, idea_id, day, start_min, end_min, title FROM blocks ORDER BY start_min')
    .all()
    .map((row) => ({
      id: String(row.id),
      taskId: row.task_id === null ? null : String(row.task_id),
      ideaId: row.idea_id === null ? null : String(row.idea_id),
      day: String(row.day),
      startMin: Number(row.start_min),
      endMin: Number(row.end_min),
      title: String(row.title),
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

describe('POST /api/ideas', () => {
  it('creates an open idea with a blank body and a blank action line', async () => {
    const server = await boot();
    const response = await request(`${server.url}/api/ideas`, {
      title: '  Read the paper  ',
    });

    expect(response.status).toBe(201);
    const idea = await response.json();
    expect(idea).toMatchObject({
      title: 'Read the paper',
      body: '',
      status: 'open',
      actionTaken: '',
      droppedAt: null,
      picks: [],
    });
    expect(typeof idea.id).toBe('string');
    expect(Number.isNaN(Date.parse(idea.createdAt))).toBe(false);
    expect(idea.createdAt).toBe(idea.updatedAt);

    const log = events(server);
    expect(log.map((event) => event.type)).toEqual(['idea_created']);
    expect(log[0].payload).toEqual({
      ideaId: idea.id,
      title: 'Read the paper',
      body: '',
    });

    const read = await list(server);
    expect(read.ideas).toEqual([idea]);
  });

  it('writes the tags with the idea, in one request', async () => {
    const server = await boot();
    const response = await request(`${server.url}/api/ideas`, {
      title: 'Tagged on the way in',
      tags: ['infra', 'workflow'],
    });

    expect(response.status).toBe(201);
    const idea = await response.json();
    expect(idea.tags).toEqual(['infra', 'workflow']);

    // The log is the record: the tag change is an event in the same
    // transaction, so a reload between "create" and "tag" cannot exist.
    const log = events(server);
    expect(log.map((event) => event.type)).toEqual(['idea_created', 'idea_tags_changed']);
    expect(log[1].payload).toMatchObject({
      ideaId: idea.id,
      from: [],
      to: ['infra', 'workflow'],
    });

    // The projection is a cache: replaying the log restores the tags.
    rebuildIdeas(server.db);
    const read = await list(server);
    expect(read.ideas.find((entry) => entry.id === idea.id)?.tags).toEqual([
      'infra',
      'workflow',
    ]);
  });

  it('stores the body and ignores a status sent by the client', async () => {
    const server = await boot();
    const idea = await create(server, {
      title: 'Sketch the panel',
      body: '  Two columns, no tabs.  ',
      status: 'dropped',
    });

    expect(idea.body).toBe('Two columns, no tabs.');
    expect(idea.status).toBe('open');
  });

  it.each([
    ['an empty title', { title: '   ' }, 'invalid_title'],
    ['a title over 200 characters', { title: 'x'.repeat(201) }, 'invalid_title'],
    ['a non-string title', { title: 42 }, 'invalid_title'],
    ['a non-string body', { title: 'ok', body: 42 }, 'invalid_body'],
    ['a body over 4000 characters', { title: 'ok', body: 'x'.repeat(4001) }, 'invalid_body'],
  ])('rejects %s', async (_label, body, error) => {
    const server = await boot();
    const response = await request(`${server.url}/api/ideas`, body);

    expect(response.status).toBe(400);
    const payload = await response.json();
    expect(payload.error).toBe(error);
    expect(typeof payload.detail).toBe('string');
    expect(events(server)).toHaveLength(0);
    expect(server.db.prepare('SELECT COUNT(*) AS n FROM ideas').get().n).toBe(0);
  });

  it('rejects a body that is not JSON', async () => {
    const server = await boot();
    const response = await fetch(`${server.url}/api/ideas`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not json',
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'invalid_json' });
    expect(events(server)).toHaveLength(0);
  });
});

describe('GET /api/ideas', () => {
  it('answers an empty list before anything is written', async () => {
    const server = await boot();
    const response = await fetch(`${server.url}/api/ideas`);

    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.ideas).toEqual([]);
    expect(typeof payload.generatedAt).toBe('string');
  });

  it('filters by status and refuses a status outside the set', async () => {
    const server = await boot();
    const open = await create(server, { title: 'Open one' });
    const done = await create(server, { title: 'Done one' });
    await request(`${server.url}/api/ideas/${done.id}`, { status: 'done' }, 'PATCH');

    const openOnly = await list(server, '?status=open');
    expect(openOnly.ideas.map((idea) => idea.id)).toEqual([open.id]);

    const doneOnly = await list(server, '?status=done');
    expect(doneOnly.ideas.map((idea) => idea.id)).toEqual([done.id]);

    const all = await list(server, '?status=all');
    expect(all.ideas).toHaveLength(2);

    const refused = await fetch(`${server.url}/api/ideas?status=archived`);
    expect(refused.status).toBe(400);
    await expect(refused.json()).resolves.toMatchObject({ error: 'invalid_status' });
  });

  it('keeps the queue, Q1 first, whatever the status', async () => {
    const server = await boot();
    const dropped = await create(server, { title: 'Dropped' });
    const open = await create(server, { title: 'Open' });
    const done = await create(server, { title: 'Done' });
    await request(
      `${server.url}/api/ideas/${dropped.id}`,
      { status: 'dropped', reason: 'Not this quarter.' },
      'PATCH',
    );
    await request(`${server.url}/api/ideas/${done.id}`, { status: 'done' }, 'PATCH');

    const payload = await list(server);
    expect(payload.ideas.map((idea) => idea.id)).toEqual([dropped.id, open.id, done.id]);
    expect(payload.ideas.map((idea) => idea.qOrder)).toEqual([0, 1, 2]);
  });
});

describe('PATCH /api/ideas/:id', () => {
  it('edits the title and body with one idea_edited event', async () => {
    const server = await boot();
    const idea = await create(server);

    const response = await request(
      `${server.url}/api/ideas/${idea.id}`,
      { title: 'A sharper idea', body: 'With a body.' },
      'PATCH',
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      id: idea.id,
      title: 'A sharper idea',
      body: 'With a body.',
      status: 'open',
      actionTaken: '',
    });

    const log = events(server);
    expect(log.map((event) => event.type)).toEqual(['idea_created', 'idea_edited']);
    expect(log[1].payload).toEqual({
      ideaId: idea.id,
      from: { title: 'A standing idea', body: '' },
      to: { title: 'A sharper idea', body: 'With a body.' },
    });
  });

  it('changes the status and writes idea_status_changed', async () => {
    const server = await boot();
    const idea = await create(server);

    const response = await request(
      `${server.url}/api/ideas/${idea.id}`,
      { status: 'done' },
      'PATCH',
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ status: 'done' });
    expect(events(server).map((event) => event.type)).toEqual([
      'idea_created',
      'idea_status_changed',
    ]);
    expect(events(server)[1].payload).toEqual({
      ideaId: idea.id,
      from: 'open',
      to: 'done',
    });
  });

  it('keeps the action-taken line blank until it is written', async () => {
    const server = await boot();
    const idea = await create(server);

    const untouched = await list(server);
    expect(untouched.ideas[0].actionTaken).toBe('');

    const response = await request(
      `${server.url}/api/ideas/${idea.id}`,
      { actionTaken: 'Sent the note to Ana.' },
      'PATCH',
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      actionTaken: 'Sent the note to Ana.',
    });

    const log = events(server);
    expect(log.map((event) => event.type)).toEqual(['idea_created', 'idea_action_taken']);
    expect(log[1].payload).toEqual({
      ideaId: idea.id,
      from: '',
      to: 'Sent the note to Ana.',
    });
  });

  it('records when an idea was dropped and keeps the row', async () => {
    const server = await boot();
    const idea = await create(server);

    const response = await request(
      `${server.url}/api/ideas/${idea.id}`,
      { status: 'dropped', reason: 'No longer worth a slot.' },
      'PATCH',
    );

    expect(response.status).toBe(200);
    const dropped = await response.json();
    expect(dropped.status).toBe('dropped');

    const log = events(server);
    const dropEvent = log.find((event) => event.type === 'idea_status_changed');
    expect(dropEvent).toBeDefined();
    expect(dropped.droppedAt).toBe(dropEvent.at);
    expect(Number.isNaN(Date.parse(dropped.droppedAt))).toBe(false);

    // Nothing was deleted: the dropped idea is still listed, still readable.
    const payload = await list(server);
    expect(payload.ideas.map((candidate) => candidate.id)).toEqual([idea.id]);
    expect(server.db.prepare('SELECT COUNT(*) AS n FROM ideas').get().n).toBe(1);
  });

  it('clears dropped_at when the idea is reopened, but keeps the drop in the log', async () => {
    const server = await boot();
    const idea = await create(server);
    await request(
      `${server.url}/api/ideas/${idea.id}`,
      { status: 'dropped', reason: 'Stale idea.' },
      'PATCH',
    );

    const response = await request(
      `${server.url}/api/ideas/${idea.id}`,
      { status: 'open' },
      'PATCH',
    );

    expect(response.status).toBe(200);
    const reopened = await response.json();
    expect(reopened.status).toBe('open');
    expect(reopened.droppedAt).toBeNull();

    const log = events(server);
    expect(log.map((event) => event.type)).toEqual([
      'idea_created',
      'idea_status_changed',
      'idea_status_changed',
    ]);
    expect(log[2].payload).toMatchObject({ from: 'dropped', to: 'open' });
  });

  it('refuses a status outside the allowed set without writing an event', async () => {
    const server = await boot();
    const idea = await create(server);

    const response = await request(
      `${server.url}/api/ideas/${idea.id}`,
      { status: 'archived' },
      'PATCH',
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'invalid_status' });
    expect(events(server)).toHaveLength(1);
    await expect(list(server)).resolves.toMatchObject({
      ideas: [expect.objectContaining({ status: 'open' })],
    });
  });

  it('refuses a bad title and an empty patch', async () => {
    const server = await boot();
    const idea = await create(server);

    for (const [patch, error] of [
      [{ title: '   ' }, 'invalid_title'],
      [{ body: 42 }, 'invalid_body'],
      [{ actionTaken: 'x'.repeat(201) }, 'invalid_action'],
      [{}, 'invalid_patch'],
    ]) {
      const response = await request(
        `${server.url}/api/ideas/${idea.id}`,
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
      `${server.url}/api/ideas/does-not-exist`,
      { title: 'Nope' },
      'PATCH',
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ error: 'not_found' });
  });

  it('writes no event for a no-op patch', async () => {
    const server = await boot();
    const idea = await create(server);

    const response = await request(
      `${server.url}/api/ideas/${idea.id}`,
      { title: 'A standing idea', body: '', status: 'open', actionTaken: '' },
      'PATCH',
    );

    expect(response.status).toBe(200);
    expect(events(server)).toHaveLength(1);
  });

  it('answers 404, not 405, for DELETE and keeps the idea', async () => {
    const server = await boot();
    const idea = await create(server);

    const response = await fetch(`${server.url}/api/ideas/${idea.id}`, {
      method: 'DELETE',
    });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ error: 'not_found' });
    expect(server.db.prepare('SELECT COUNT(*) AS n FROM ideas').get().n).toBe(1);
  });

  it('answers 400 bad_id for an id that is not valid URL encoding', async () => {
    const server = await boot();
    const response = await request(`${server.url}/api/ideas/%zz`, { title: 'Nope' }, 'PATCH');

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'bad_id' });
  });
});

describe('POST /api/ideas/:id/pick', () => {
  it('places an open idea on the day at the first free slot from 09:00', async () => {
    const server = await boot();
    const idea = await create(server, { title: 'Call the studio' });

    const response = await request(
      `${server.url}/api/ideas/${idea.id}/pick`,
      { day: '2026-12-04' },
    );

    expect(response.status).toBe(201);
    const picked = await response.json();
    expect(picked.block).toMatchObject({
      taskId: null,
      ideaId: idea.id,
      day: '2026-12-04',
      startMin: 540,
      endMin: 570,
      title: 'Call the studio',
      conflict: false,
    });
    expect(picked.idea.picks).toEqual([
      {
        blockId: picked.block.id,
        day: '2026-12-04',
        startMin: 540,
        endMin: 570,
      },
    ]);

    const day = await readDay(server);
    expect(day.blocks).toEqual([picked.block]);
    expect(day.blocks[0].ideaId).toBe(idea.id);
    expect(day.blocks[0].taskId).toBeNull();

    const log = events(server);
    expect(log.map((event) => event.type)).toEqual(['idea_created', 'idea_picked']);
    expect(log[1].day).toBe('2026-12-04');
    expect(log[1].payload).toEqual({
      ideaId: idea.id,
      blockId: picked.block.id,
      day: '2026-12-04',
      startMin: 540,
      endMin: 570,
      title: 'Call the studio',
    });

    // The idea keeps its status: being picked is not being done.
    expect(picked.idea.status).toBe('open');
  });

  it('skips the slots already taken on that day', async () => {
    const server = await boot();
    await request(`${server.url}/api/blocks`, {
      day: '2026-12-04',
      startMin: 540,
      endMin: 600,
      title: 'Already planned',
    });
    const idea = await create(server);

    const response = await request(
      `${server.url}/api/ideas/${idea.id}/pick`,
      { day: '2026-12-04' },
    );

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toMatchObject({
      block: { startMin: 600, endMin: 630 },
    });
  });

  it('honours an explicit startMin and marks an overlap', async () => {
    const server = await boot();
    await request(`${server.url}/api/blocks`, {
      day: '2026-12-04',
      startMin: 540,
      endMin: 600,
      title: 'Already planned',
    });
    const idea = await create(server);

    const response = await request(
      `${server.url}/api/ideas/${idea.id}/pick`,
      { day: '2026-12-04', startMin: 555 },
    );

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toMatchObject({
      block: { startMin: 555, endMin: 585, conflict: true },
    });
  });

  it('refuses to pick an idea that is done or dropped', async () => {
    const server = await boot();
    const idea = await create(server);
    await request(`${server.url}/api/ideas/${idea.id}`, { status: 'done' }, 'PATCH');

    const response = await request(
      `${server.url}/api/ideas/${idea.id}/pick`,
      { day: '2026-12-04' },
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: 'idea_not_open' });
    expect(blocks(server)).toHaveLength(0);
    expect(events(server).map((event) => event.type)).toEqual([
      'idea_created',
      'idea_status_changed',
    ]);
  });

  it('answers 409 when the day has no free slot', async () => {
    const server = await boot();
    await request(`${server.url}/api/blocks`, {
      day: '2026-12-04',
      startMin: 0,
      endMin: 1440,
      title: 'A full day',
    });
    const idea = await create(server);

    const response = await request(
      `${server.url}/api/ideas/${idea.id}/pick`,
      { day: '2026-12-04' },
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: 'no_slot' });
    expect(events(server).map((event) => event.type)).toEqual([
      'block_created',
      'idea_created',
    ]);
  });

  it('answers 404 for an unknown id', async () => {
    const server = await boot();
    const response = await request(`${server.url}/api/ideas/nope/pick`, {
      day: '2026-12-04',
    });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ error: 'not_found' });
  });

  it('refuses a bad day and a start off the grid', async () => {
    const server = await boot();
    const idea = await create(server);

    const badDay = await request(`${server.url}/api/ideas/${idea.id}/pick`, {
      day: '2026-02-30',
    });
    expect(badDay.status).toBe(400);
    await expect(badDay.json()).resolves.toMatchObject({ error: 'invalid_day' });

    const badStart = await request(`${server.url}/api/ideas/${idea.id}/pick`, {
      day: '2026-12-04',
      startMin: 245,
    });
    expect(badStart.status).toBe(400);
    await expect(badStart.json()).resolves.toMatchObject({ error: 'invalid_range' });

    const pastEnd = await request(`${server.url}/api/ideas/${idea.id}/pick`, {
      day: '2026-12-04',
      startMin: 1425,
    });
    expect(pastEnd.status).toBe(400);
    await expect(pastEnd.json()).resolves.toMatchObject({ error: 'invalid_range' });
  });

  it('restores the candidate block from the event log with its idea id', async () => {
    const server = await boot();
    const idea = await create(server);
    const picked = await (await request(
      `${server.url}/api/ideas/${idea.id}/pick`,
      { day: '2026-12-04' },
    )).json();

    server.db.prepare('DELETE FROM blocks').run();
    expect((await readDay(server)).blocks).toEqual([]);

    expect(rebuildDay(server.db, '2026-12-04')).toMatchObject({ ok: true, value: 1 });
    expect(blocks(server)).toEqual([
      {
        id: picked.block.id,
        taskId: null,
        ideaId: idea.id,
        day: '2026-12-04',
        startMin: 540,
        endMin: 570,
        title: 'A standing idea',
      },
    ]);
  });
});

describe('rebuildIdeas', () => {
  it('restores every idea, its status and its drop time from the log alone', async () => {
    const server = await boot();
    const edited = await create(server, { title: 'First', body: 'Before' });
    await request(
      `${server.url}/api/ideas/${edited.id}`,
      { title: 'First, revised', body: 'After' },
      'PATCH',
    );
    await request(
      `${server.url}/api/ideas/${edited.id}`,
      { actionTaken: 'Met the person.' },
      'PATCH',
    );
    await request(`${server.url}/api/ideas/${edited.id}`, { status: 'done' }, 'PATCH');

    const dropped = await create(server, { title: 'Second' });
    await request(
      `${server.url}/api/ideas/${dropped.id}`,
      { status: 'dropped', reason: 'Not this quarter.' },
      'PATCH',
    );

    const before = await list(server);
    expect(before.ideas).toHaveLength(2);

    server.db.prepare('DELETE FROM ideas').run();
    expect((await list(server)).ideas).toEqual([]);

    const response = await fetch(`${server.url}/api/ideas/rebuild`, { method: 'POST' });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ rebuilt: 6 });

    const after = await list(server);
    expect(after.ideas).toEqual(before.ideas);

    const restored = after.ideas.find((idea) => idea.id === dropped.id);
    expect(restored.status).toBe('dropped');
    expect(restored.droppedAt).toBe(
      events(server).find(
        (event) =>
          event.type === 'idea_status_changed' &&
          event.payload.ideaId === dropped.id,
      ).at,
    );
  });

  it('skips an event whose payload it cannot replay', async () => {
    const server = await boot();
    const idea = await create(server);

    server.db
      .prepare(
        `INSERT INTO events (id, at, day, type, payload)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        'event-noise',
        '2026-12-04T09:00:00.000Z',
        '2026-12-04',
        'idea_created',
        JSON.stringify({ ideaId: 'no-title' }),
      );

    server.db.prepare('DELETE FROM ideas').run();
    expect(rebuildIdeas(server.db)).toMatchObject({ ok: true, value: 1 });
    expect(
      server.db.prepare('SELECT id FROM ideas').all().map((row) => String(row.id)),
    ).toEqual([idea.id]);
  });

  it('answers 405 for a method the rebuild path does not take', async () => {
    const server = await boot();
    const response = await fetch(`${server.url}/api/ideas/rebuild`);

    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST, OPTIONS');
  });
});

describe('method guards on the idea paths', () => {
  it('answers 405 for a method the collection does not take', async () => {
    const server = await boot();
    const response = await fetch(`${server.url}/api/ideas`, { method: 'PUT' });

    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, POST, OPTIONS');
  });

  it('answers 405 for a GET on the pick path', async () => {
    const server = await boot();
    const idea = await create(server);

    const response = await fetch(`${server.url}/api/ideas/${idea.id}/pick`);
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST, OPTIONS');
  });
});

describe('validation in the data layer', () => {
  it('createIdea refuses a blank title without writing an event or a row', async () => {
    const server = await boot();

    expect(createIdea(server.db, { title: '   ' })).toMatchObject({
      ok: false,
      error: 'invalid_title',
    });
    expect(events(server)).toHaveLength(0);
    expect(server.db.prepare('SELECT COUNT(*) AS n FROM ideas').get().n).toBe(0);
  });

  it('updateIdea returns null for an unknown id and refuses a bad status', async () => {
    const server = await boot();
    expect(updateIdea(server.db, 'nope', { title: 'x' })).toBeNull();

    const idea = await create(server);
    expect(updateIdea(server.db, idea.id, { status: 'archived' })).toMatchObject({
      ok: false,
      error: 'invalid_status',
    });
    expect(events(server)).toHaveLength(1);
  });

  it('firstFreeCandidateStart finds gaps and reports a full day', () => {
    expect(firstFreeCandidateStart([])).toBe(540);
    expect(firstFreeCandidateStart([{ startMin: 540, endMin: 570 }])).toBe(570);
    expect(
      firstFreeCandidateStart([
        { startMin: 540, endMin: 600 },
        { startMin: 600, endMin: 630 },
      ]),
    ).toBe(630);
    expect(firstFreeCandidateStart([{ startMin: 540, endMin: 1440 }])).toBeNull();
    expect(firstFreeCandidateStart([{ startMin: 0, endMin: 540 }])).toBe(540);
  });
});

describe('the schema holds the idea invariants', () => {
  it('refuses a fourth status at the database', async () => {
    const server = await boot();
    const at = new Date().toISOString();

    expect(() =>
      server.db
        .prepare(
          `INSERT INTO ideas
             (id, title, body, status, action_taken, created_at, updated_at, dropped_at)
           VALUES (?, ?, '', ?, '', ?, ?, NULL)`,
        )
        .run('bad-status', 'Bad', 'archived', at, at),
    ).toThrow(/CHECK constraint failed/i);
    expect(server.db.prepare('SELECT COUNT(*) AS n FROM ideas').get().n).toBe(0);
  });

  it('fails a read loudly when a corrupt status reaches it', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(
        `CREATE TABLE ideas (
           id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
           status TEXT NOT NULL, action_taken TEXT NOT NULL DEFAULT '',
           q_order INTEGER NOT NULL DEFAULT 0, tags TEXT NOT NULL DEFAULT '[]',
           drop_reason TEXT,
           created_at TEXT NOT NULL, updated_at TEXT NOT NULL, dropped_at TEXT)`,
      );
      db.exec(
        `CREATE TABLE blocks (
           id TEXT PRIMARY KEY, task_id TEXT, idea_id TEXT, day TEXT NOT NULL,
           start_min INTEGER NOT NULL, end_min INTEGER NOT NULL, title TEXT NOT NULL)`,
      );
      const at = '2026-12-04T10:00:00.000Z';
      db.prepare('INSERT INTO ideas VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'corrupt',
        'Corrupt',
        '',
        'archived',
        '',
        0,
        '[]',
        null,
        at,
        at,
        null,
      );

      expect(() => readIdeas(db)).toThrow(/unknown status "archived"/i);
    } finally {
      db.close();
    }
  });

  it('adds blocks.idea_id and the status check to an older database', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ppd-migrate-'));
    const path = join(dir, 'old.db');
    const at = '2026-12-04T10:00:00.000Z';

    const old = new DatabaseSync(path);
    old.exec(
      `CREATE TABLE blocks (
         id TEXT PRIMARY KEY, task_id TEXT, day TEXT NOT NULL,
         start_min INTEGER NOT NULL, end_min INTEGER NOT NULL, title TEXT NOT NULL)`,
    );
    old.exec(
      `CREATE TABLE ideas (
         id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
         status TEXT NOT NULL, action_taken TEXT NOT NULL DEFAULT '',
         created_at TEXT NOT NULL, updated_at TEXT NOT NULL, dropped_at TEXT)`,
    );
    old.prepare('INSERT INTO ideas VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'old-idea',
      'Old idea',
      '',
      'done',
      'Sent it.',
      at,
      at,
      null,
    );
    // The pre-fix pick stored the idea in task_id.
    old.prepare(
      `INSERT INTO blocks (id, task_id, day, start_min, end_min, title)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run('old-pick', 'old-idea', '2026-12-04', 240, 270, 'Old idea');
    old.close();

    const db = openDb(path);
    try {
      const columns = db
        .prepare('PRAGMA table_info(blocks)')
        .all()
        .map((row) => String(row.name));
      expect(columns).toContain('idea_id');

      const kept = db.prepare('SELECT status, action_taken FROM ideas WHERE id = ?').get('old-idea');
      expect(String(kept.status)).toBe('done');
      expect(String(kept.action_taken)).toBe('Sent it.');

      const moved = db
        .prepare('SELECT task_id, idea_id FROM blocks WHERE id = ?')
        .get('old-pick');
      expect(moved.task_id).toBeNull();
      expect(String(moved.idea_id)).toBe('old-idea');

      expect(() =>
        db
          .prepare(
            `INSERT INTO ideas
               (id, title, body, status, action_taken, created_at, updated_at, dropped_at)
             VALUES (?, ?, '', ?, '', ?, ?, NULL)`,
          )
          .run('bad-status', 'Bad', 'archived', at, at),
      ).toThrow(/CHECK constraint failed/i);
    } finally {
      closeDb(db);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reports a corrupt status during migration instead of reopening it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ppd-migrate-bad-'));
    const path = join(dir, 'old.db');
    const at = '2026-12-04T10:00:00.000Z';

    const old = new DatabaseSync(path);
    old.exec(
      `CREATE TABLE ideas (
         id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
         status TEXT NOT NULL, action_taken TEXT NOT NULL DEFAULT '',
         created_at TEXT NOT NULL, updated_at TEXT NOT NULL, dropped_at TEXT)`,
    );
    old.prepare('INSERT INTO ideas VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'corrupt',
      'Corrupt',
      '',
      'archived',
      '',
      at,
      at,
      null,
    );
    old.close();

    expect(() => openDb(path)).toThrow(/CHECK constraint failed/i);
    await rm(dir, { recursive: true, force: true });
  });
});

describe('PATCH /api/ideas/:id tags', () => {
  it('adds and removes tags, one idea_tags_changed event per change', async () => {
    const server = await boot();
    const idea = await create(server);

    const added = await request(
      `${server.url}/api/ideas/${idea.id}`,
      { tags: ['  Work  ', 'home', 'work'] },
      'PATCH',
    );

    expect(added.status).toBe(200);
    const tagged = await added.json();
    // Trimmed and deduplicated without case, in the order the person typed.
    expect(tagged.tags).toEqual(['Work', 'home']);

    const log = events(server);
    expect(log.map((event) => event.type)).toEqual([
      'idea_created',
      'idea_tags_changed',
    ]);
    expect(log[1].payload).toEqual({
      ideaId: idea.id,
      from: [],
      to: ['Work', 'home'],
    });

    const removed = await request(
      `${server.url}/api/ideas/${idea.id}`,
      { tags: ['Work'] },
      'PATCH',
    );
    await expect(removed.json()).resolves.toMatchObject({ tags: ['Work'] });
    expect(events(server).map((event) => event.type)).toEqual([
      'idea_created',
      'idea_tags_changed',
      'idea_tags_changed',
    ]);
    expect(events(server)[2].payload).toEqual({
      ideaId: idea.id,
      from: ['Work', 'home'],
      to: ['Work'],
    });
  });

  it.each([
    ['a string instead of a list', 'work', 'invalid_tags'],
    ['an empty tag', [''], 'invalid_tags'],
    ['a tag over 24 characters', ['x'.repeat(25)], 'invalid_tags'],
    ['more than eight tags', Array.from({ length: 9 }, (_, i) => `t${i}`), 'invalid_tags'],
    ['a non-string tag', [42], 'invalid_tags'],
  ])('refuses %s without writing an event', async (_label, tags, error) => {
    const server = await boot();
    const idea = await create(server);

    const response = await request(
      `${server.url}/api/ideas/${idea.id}`,
      { tags },
      'PATCH',
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error });
    expect(events(server)).toHaveLength(1);
  });

  it('restores tags from the log alone', async () => {
    const server = await boot();
    const idea = await create(server);
    await request(
      `${server.url}/api/ideas/${idea.id}`,
      { tags: ['Work', 'home'] },
      'PATCH',
    );

    server.db.prepare('DELETE FROM ideas').run();
    expect((await list(server)).ideas).toEqual([]);

    const response = await fetch(`${server.url}/api/ideas/rebuild`, { method: 'POST' });
    await expect(response.json()).resolves.toEqual({ rebuilt: 2 });
    await expect(list(server)).resolves.toMatchObject({
      ideas: [
        expect.objectContaining({ id: idea.id, tags: ['Work', 'home'] }),
      ],
    });
  });
});

describe('PATCH /api/ideas/:id dropping', () => {
  it('refuses a drop without a reason and leaves the idea open', async () => {
    const server = await boot();
    const idea = await create(server);

    const response = await request(
      `${server.url}/api/ideas/${idea.id}`,
      { status: 'dropped' },
      'PATCH',
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'invalid_reason' });
    expect(events(server)).toHaveLength(1);
    await expect(list(server)).resolves.toMatchObject({
      ideas: [expect.objectContaining({ status: 'open', dropReason: null })],
    });
  });

  it('records the reason with the drop and clears it on reopen', async () => {
    const server = await boot();
    const idea = await create(server);

    const dropped = await request(
      `${server.url}/api/ideas/${idea.id}`,
      { status: 'dropped', reason: '  No longer worth a slot.  ' },
      'PATCH',
    );
    expect(dropped.status).toBe(200);
    await expect(dropped.json()).resolves.toMatchObject({
      status: 'dropped',
      dropReason: 'No longer worth a slot.',
    });

    const dropEvent = events(server).find(
      (event) => event.type === 'idea_status_changed',
    );
    expect(dropEvent.payload).toEqual({
      ideaId: idea.id,
      from: 'open',
      to: 'dropped',
      reason: 'No longer worth a slot.',
    });

    const reopened = await request(
      `${server.url}/api/ideas/${idea.id}`,
      { status: 'open' },
      'PATCH',
    );
    await expect(reopened.json()).resolves.toMatchObject({
      status: 'open',
      dropReason: null,
      droppedAt: null,
    });
    // The reason stays in the log even though the projection cleared it.
    expect(dropEvent.payload.reason).toBe('No longer worth a slot.');
  });
});

describe('POST /api/ideas/reorder', () => {
  async function three(server) {
    const a = await create(server, { title: 'A' });
    const b = await create(server, { title: 'B' });
    const c = await create(server, { title: 'C' });
    return [a, b, c];
  }

  it('moves an idea with one event carrying the whole queue', async () => {
    const server = await boot();
    const [a, b, c] = await three(server);

    const response = await request(`${server.url}/api/ideas/reorder`, {
      order: [c.id, a.id, b.id],
    });

    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.ideas.map((idea) => idea.id)).toEqual([c.id, a.id, b.id]);
    expect(payload.ideas.map((idea) => idea.qOrder)).toEqual([0, 1, 2]);
    expect(typeof payload.generatedAt).toBe('string');

    const log = events(server);
    expect(log.map((event) => event.type)).toEqual([
      'idea_created',
      'idea_created',
      'idea_created',
      'idea_reordered',
    ]);
    expect(log[3].payload).toEqual({ order: [c.id, a.id, b.id] });

    // A new idea joins the end of the queue, not its creation-day position.
    const d = await create(server, { title: 'D' });
    expect((await list(server)).ideas.map((idea) => idea.id)).toEqual([
      c.id,
      a.id,
      b.id,
      d.id,
    ]);
  });

  it('survives a rebuild from the log alone', async () => {
    const server = await boot();
    const [a, b, c] = await three(server);
    await request(`${server.url}/api/ideas/reorder`, { order: [c.id, a.id, b.id] });

    server.db.prepare('DELETE FROM ideas').run();
    expect((await list(server)).ideas).toEqual([]);

    const response = await fetch(`${server.url}/api/ideas/rebuild`, { method: 'POST' });
    await expect(response.json()).resolves.toEqual({ rebuilt: 4 });

    const after = await list(server);
    expect(after.ideas.map((idea) => idea.id)).toEqual([c.id, a.id, b.id]);
    expect(after.ideas.map((idea) => idea.qOrder)).toEqual([0, 1, 2]);
  });

  it('writes nothing when the order is already the queue', async () => {
    const server = await boot();
    const [a, b, c] = await three(server);

    const response = await request(`${server.url}/api/ideas/reorder`, {
      order: [a.id, b.id, c.id],
    });

    expect(response.status).toBe(200);
    expect(events(server)).toHaveLength(3);
  });

  it.each([
    ['a missing idea', { order: ['only-one'] }, 409],
    ['an unknown idea', { order: ['nope', 'and-nope', 'still-nope'] }, 409],
  ])('refuses %s without writing an event', async (_label, body, status) => {
    const server = await boot();
    const [a, b, c] = await three(server);

    const response = await request(`${server.url}/api/ideas/reorder`, body);
    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toMatchObject({ error: 'invalid_order' });
    expect(events(server)).toHaveLength(3);
    expect((await list(server)).ideas.map((idea) => idea.id)).toEqual([
      a.id,
      b.id,
      c.id,
    ]);
  });

  it('refuses a duplicate or non-list order', async () => {
    const server = await boot();
    const [a, b, c] = await three(server);

    for (const body of [
      { order: [a.id, a.id, b.id] },
      { order: 'a,b,c' },
      { order: [a.id, 42, b.id] },
      {},
    ]) {
      const response = await request(`${server.url}/api/ideas/reorder`, body);
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: 'invalid_order' });
    }
    expect(events(server)).toHaveLength(3);
  });

  it('answers 405 for a method the reorder path does not take', async () => {
    const server = await boot();
    const response = await fetch(`${server.url}/api/ideas/reorder`);
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST, OPTIONS');
  });
});
