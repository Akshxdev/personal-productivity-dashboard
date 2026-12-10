import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createBlock } from './blocks.mjs';
import { addBacklogItem, writeBacklogNote } from './backlog.mjs';
import { appendEvent } from './events.mjs';
import { createHabit, writeHabitTick } from './habits.mjs';
import { createIdea, pickIdea } from './ideas.mjs';
import { annotateEvent, describeEvent, readDayLog } from './log.mjs';
import { writeNote } from './notes.mjs';
import { startSession, stopSession } from './sessions.mjs';
import { startServer } from './server.mjs';

/**
 * The service clock is fixed at 20:00 on 2026-12-04. That is the current day
 * under the 05:00 boundary (ADR 0002), and it lets sealing tests name a day
 * that has ended without depending on the machine's wall clock.
 */
const NOW = new Date(2026, 11, 4, 20, 0, 0, 0);

/** @type {Awaited<ReturnType<typeof startServer>> | undefined} */
let app;
/** @type {string | undefined} */
let dir;

async function boot() {
  dir = await mkdtemp(join(tmpdir(), 'ppd-log-'));
  app = await startServer({
    dbPath: join(dir, 'test.db'),
    port: 0,
    now: () => new Date(NOW),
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
 * @param {unknown} [body]
 * @param {string} [method]
 */
function request(url, body, method = 'POST') {
  return fetch(url, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/**
 * @param {Awaited<ReturnType<typeof boot>>} server
 * @param {Record<string, unknown>} [overrides]
 */
function create(server, overrides = {}) {
  return request(`${server.url}/api/blocks`, {
    day: '2026-12-04',
    startMin: 540,
    endMin: 600,
    title: 'Deep work',
    ...overrides,
  });
}

/**
 * @param {Awaited<ReturnType<typeof boot>>} server
 * @param {string} [date]
 */
async function readLog(server, date = '2026-12-04') {
  const response = await fetch(`${server.url}/api/day/${date}/log`);
  expect(response.status).toBe(200);
  return response.json();
}

/**
 * @param {Awaited<ReturnType<typeof boot>>} server
 * @param {string} id
 * @param {unknown} body
 */
function annotate(server, id, body) {
  return request(
    `${server.url}/api/events/${encodeURIComponent(id)}/annotation`,
    body,
  );
}

/**
 * @param {Awaited<ReturnType<typeof boot>>} server
 */
function eventRows(server) {
  return server.db
    .prepare('SELECT id, at, day, type, payload, annotation FROM events ORDER BY rowid')
    .all()
    .map((row) => ({
      id: String(row.id),
      at: String(row.at),
      day: String(row.day),
      type: String(row.type),
      payload: String(row.payload),
      annotation: row.annotation === null ? null : String(row.annotation),
    }));
}

/**
 * The `block_created` event for a title, without assuming a UUID order.
 *
 * @param {Awaited<ReturnType<typeof boot>>} server
 * @param {string} title
 */
function blockCreatedEvent(server, title) {
  const row = eventRows(server).find((event) => {
    if (event.type !== 'block_created') return false;
    try {
      return JSON.parse(event.payload).title === title;
    } catch {
      return false;
    }
  });
  expect(row).toBeDefined();
  return /** @type {NonNullable<typeof row>} */ (row);
}

describe('GET /api/day/:date/log', () => {
  it('reads an empty day as an empty log, not an error', async () => {
    const server = await boot();
    const log = await readLog(server, '2026-12-02');

    expect(log.date).toBe('2026-12-02');
    expect(log.entries).toEqual([]);
    expect(log.sealed).toBe(false);
    expect(Number.isNaN(Date.parse(log.dayStart))).toBe(false);
    expect(Number.isNaN(Date.parse(log.dayEnd))).toBe(false);
    expect(Number.isNaN(Date.parse(log.generatedAt))).toBe(false);
  });

  it('reads a day with only system events as sentences, never raw JSON', async () => {
    const server = await boot();
    const response = await create(server);
    expect(response.status).toBe(201);

    const log = await readLog(server);
    expect(log.entries).toHaveLength(1);

    const [entry] = log.entries;
    // The service clock is fixed for sealing, but a POST stamps the real
    // moment; this test pins the shape and the words, not the wall clock.
    expect(entry).toMatchObject({
      kind: 'system',
      type: 'block_created',
      sentence: 'Created "Deep work", 09:00–10:00',
      annotation: null,
      target: null,
    });
    expect(entry.timeLabel).toMatch(/^\d{2}:\d{2}$/);
    expect(typeof entry.afterMidnight).toBe('boolean');
    expect(typeof entry.outOfDay).toBe('boolean');
    expect(entry.sentence).not.toContain('{');
    expect(entry.sentence).not.toContain('blockId');
    expect(typeof entry.id).toBe('string');
  });

  it('keeps an event with no annotation at annotation: null', async () => {
    const server = await boot();
    await create(server);
    const log = await readLog(server);
    expect(log.entries[0].annotation).toBeNull();
  });

  it('names the Block or Habit each fact belongs to, and null where it belongs to neither', async () => {
    const server = await boot();
    const block = createBlock(
      server.db,
      { day: '2026-12-04', startMin: 540, endMin: 600, title: 'Deep work' },
      new Date(2026, 11, 4, 9, 0, 0, 0),
    );
    expect(block.ok).toBe(true);

    startSession(server.db, block.block.id, new Date(2026, 11, 4, 9, 5, 0, 0));
    stopSession(server.db, block.block.id, new Date(2026, 11, 4, 9, 35, 0, 0));

    const habit = createHabit(
      server.db,
      { title: 'Read 20 pages' },
      new Date(2026, 11, 4, 11, 0, 0, 0),
    );
    expect(habit.ok).toBe(true);
    writeHabitTick(
      server.db,
      { habitId: habit.habit.id, day: '2026-12-04', ticked: true },
      new Date(2026, 11, 4, 11, 1, 0, 0),
    );

    writeNote(
      server.db,
      '2026-12-04',
      { markdown: 'one two' },
      new Date(2026, 11, 4, 12, 0, 0, 0),
    );

    const log = await readDayLog(server.db, '2026-12-04', NOW);
    const byType = new Map(log.entries.map((entry) => [entry.type, entry]));

    // A Block's facts name the Block, each session names the Block it ran in,
    // and a Habit's facts name the Habit. The row can say what it is about.
    for (const type of ['block_created', 'session_started', 'session_stopped']) {
      expect(byType.get(type)?.subject).toEqual({ kind: 'block', label: 'Deep work' });
    }
    for (const type of ['habit_created', 'habit_ticked']) {
      expect(byType.get(type)?.subject).toEqual({ kind: 'habit', label: 'Read 20 pages' });
    }

    // A note belongs to neither, and says so instead of inventing a subject.
    expect(byType.get('note_written')?.subject).toBeNull();
  });

  it('names a backlog item from the projection, never from the note it holds', async () => {
    const server = await boot();
    const missed = createBlock(
      server.db,
      { day: '2026-12-03', startMin: 540, endMin: 600, title: 'Ship the draft' },
      new Date(2026, 11, 3, 9, 0, 0, 0),
    );
    expect(missed.ok).toBe(true);

    const queued = addBacklogItem(
      server.db,
      { blockId: missed.block.id, cause: 'missed' },
      new Date(2026, 11, 3, 20, 0, 0, 0),
    );
    expect(queued.ok).toBe(true);

    const noted = writeBacklogNote(
      server.db,
      queued.item.id,
      { note: 'Ran over into the next block' },
      new Date(2026, 11, 4, 20, 0, 0, 0),
    );
    expect(noted?.ok).toBe(true);

    const log = await readDayLog(server.db, '2026-12-04', NOW);
    const row = log.entries.find((entry) => entry.type === 'backlog_note_written');
    expect(row?.subject).toEqual({ kind: 'block', label: 'Ship the draft' });
    // The note is the sentence's tail, not the item's name.
    expect(row?.sentence).toBe(
      'Noted the backlog item "Ship the draft": Ran over into the next block',
    );
  });

  it('does not print a backlog note as the Block name when the item is unknown', async () => {
    const server = await boot();
    // A corrupt or vanished projection: the fact names an item the queue no
    // longer knows. The note's text is prose, so the row has no subject rather
    // than passing the note off as a Block called "Ran over".
    appendEvent(server.db, {
      at: NOW.toISOString(),
      day: '2026-12-04',
      type: 'backlog_note_written',
      payload: { backlogId: 'gone', blockId: 'gone-block', from: '', to: 'Ran over' },
    });

    const log = await readDayLog(server.db, '2026-12-04', NOW);
    const row = log.entries.find((entry) => entry.type === 'backlog_note_written');
    expect(row?.sentence).toBe('Noted the backlog item a backlog item: Ran over');
    expect(row?.subject).toBeNull();
  });

  it('looks up both ids a resolved backlog item carries', async () => {
    const server = await boot();
    const missed = createBlock(
      server.db,
      { day: '2026-12-03', startMin: 540, endMin: 600, title: 'Ship the draft' },
      new Date(2026, 11, 3, 9, 0, 0, 0),
    );
    expect(missed.ok).toBe(true);
    const queued = addBacklogItem(
      server.db,
      { blockId: missed.block.id, cause: 'missed' },
      new Date(2026, 11, 3, 20, 0, 0, 0),
    );
    expect(queued.ok).toBe(true);

    // The block id on the item no longer resolves — the item was rescheduled,
    // so the payload carries an id the day's projection has never seen. The
    // item's own id still names the title, so the subject must come from it.
    appendEvent(server.db, {
      at: NOW.toISOString(),
      day: '2026-12-04',
      type: 'block_completed',
      payload: { backlogId: queued.item.id, blockId: 'block-that-is-gone', late: true },
    });

    const log = await readDayLog(server.db, '2026-12-04', NOW);
    const row = log.entries.find((entry) => entry.type === 'block_completed');
    expect(row?.subject).toEqual({ kind: 'block', label: 'Ship the draft' });
  });

  it('names the Block a picked idea put in the day', async () => {
    const server = await boot();
    const idea = createIdea(
      server.db,
      { title: 'Ship it' },
      new Date(2026, 11, 4, 8, 0, 0, 0),
    );
    expect(idea.ok).toBe(true);

    const picked = pickIdea(
      server.db,
      idea.idea.id,
      { day: '2026-12-04', startMin: 540 },
      new Date(2026, 11, 4, 9, 0, 0, 0),
    );
    expect(picked?.ok).toBe(true);

    const log = await readDayLog(server.db, '2026-12-04', NOW);
    const row = log.entries.find((entry) => entry.type === 'idea_picked');
    expect(row?.sentence).toBe('Picked the idea "Ship it" into 09:00–09:30');
    expect(row?.subject).toEqual({ kind: 'block', label: 'Ship it' });
  });

  it('rejects a malformed date and a method the path does not take', async () => {
    const server = await boot();

    const badDate = await fetch(`${server.url}/api/day/2026-02-30/log`);
    expect(badDate.status).toBe(400);
    await expect(badDate.json()).resolves.toMatchObject({ error: 'invalid_date' });

    const badMethod = await fetch(`${server.url}/api/day/2026-12-04/log`, {
      method: 'PUT',
    });
    expect(badMethod.status).toBe(405);
    expect(badMethod.headers.get('allow')).toBe('GET, OPTIONS');
  });

  it('renders a stop after midnight on the day it happened', async () => {
    const server = await boot();
    const block = createBlock(
      server.db,
      { day: '2026-12-04', startMin: 1380, endMin: 1440, title: 'Late work' },
      new Date(2026, 11, 4, 22, 0, 0, 0),
    );
    expect(block.ok).toBe(true);

    startSession(server.db, block.block.id, new Date(2026, 11, 4, 23, 50, 0, 0));
    stopSession(server.db, block.block.id, new Date(2026, 11, 5, 0, 12, 0, 0));

    // The stop is stamped on the 5th, because midnight is the boundary now.
    const log = await readDayLog(server.db, '2026-12-05', NOW);
    const stopped = log.entries.find((entry) => entry.type === 'session_stopped');
    expect(stopped).toMatchObject({
      timeLabel: '00:12',
      afterMidnight: false,
      outOfDay: false,
      // The block belongs to the 4th, so the 5th's log says "a session".
      sentence: 'Stopped a session after 22m',
    });
  });

  it('orders by at, then by insertion order for events in the same millisecond', async () => {
    const server = await boot();
    const at = new Date(2026, 11, 4, 10, 0, 0, 0);

    const first = createBlock(
      server.db,
      { day: '2026-12-04', startMin: 600, endMin: 660, title: 'First' },
      at,
    );
    const second = createBlock(
      server.db,
      { day: '2026-12-04', startMin: 600, endMin: 660, title: 'Second' },
      at,
    );
    const earlier = createBlock(
      server.db,
      { day: '2026-12-04', startMin: 540, endMin: 600, title: 'Earlier' },
      new Date(2026, 11, 4, 9, 0, 0, 0),
    );
    expect(first.ok && second.ok && earlier.ok).toBe(true);

    const log = await readDayLog(server.db, '2026-12-04', NOW);
    expect(log.entries.map((entry) => entry.sentence)).toEqual([
      'Created "Earlier", 09:00–10:00',
      'Created "First", 10:00–11:00',
      'Created "Second", 10:00–11:00',
    ]);

    // The tiebreak is the insertion order in the table, not a UUID sort.
    const insertion = server.db
      .prepare("SELECT id FROM events WHERE day = ? AND at = ? ORDER BY rowid")
      .all('2026-12-04', at.toISOString())
      .map((row) => String(row.id));
    expect(log.entries.slice(1).map((entry) => entry.id)).toEqual(insertion);
  });

  it('reads a sealed day and writes nothing', async () => {
    const server = await boot();
    createBlock(
      server.db,
      { day: '2026-12-03', startMin: 540, endMin: 600, title: 'Older work' },
      new Date(2026, 11, 3, 10, 0, 0, 0),
    );

    const sealed = await request(`${server.url}/api/day/2026-12-03/seal`);
    expect(sealed.status).toBe(200);

    const before = eventRows(server);
    const log = await readLog(server, '2026-12-03');
    const after = eventRows(server);

    expect(log.sealed).toBe(true);
    expect(log.entries.map((entry) => entry.type)).toEqual([
      'block_created',
      'day_sealed',
    ]);
    expect(log.entries[0].sentence).toBe('Created "Older work", 09:00–10:00');
    expect(after).toEqual(before);
  });

  it('turns a corrupt payload or an unknown type into words, not a crash', async () => {
    const server = await boot();
    appendEvent(server.db, {
      at: new Date(2026, 11, 4, 11, 0, 0, 0).toISOString(),
      day: '2026-12-04',
      type: 'block_created',
      payload: 'not an object',
    });
    appendEvent(server.db, {
      at: new Date(2026, 11, 4, 11, 1, 0, 0).toISOString(),
      day: '2026-12-04',
      type: 'task_moved',
      payload: { taskId: 't1' },
    });

    const log = await readDayLog(server.db, '2026-12-04', NOW);
    expect(log.entries.map((entry) => entry.sentence)).toEqual([
      'Created a block',
      'Recorded task moved',
    ]);
  });
});

describe('POST /api/events/:id/annotation', () => {
  it('appends an event about the event and leaves the original row untouched', async () => {
    const server = await boot();
    createBlock(
      server.db,
      { day: '2026-12-04', startMin: 540, endMin: 600, title: 'Deep work' },
      new Date(2026, 11, 4, 10, 0, 0, 0),
    );
    const target = blockCreatedEvent(server, 'Deep work');

    const response = await annotate(server, target.id, { text: '  The hard part  ' });
    expect(response.status).toBe(201);

    const log = await response.json();
    expect(log.entries).toHaveLength(2);
    expect(log.entries[0].annotation).toMatchObject({
      text: 'The hard part',
      timeLabel: '20:00',
    });
    expect(log.entries[1]).toMatchObject({
      kind: 'annotation',
      type: 'event_annotated',
      sentence: 'The hard part',
      target: {
        id: target.id,
        timeLabel: '10:00',
        sentence: 'Created "Deep work", 09:00–10:00',
      },
    });

    // The target row is byte-for-byte the row it was; the annotation column on
    // it stays empty, because an annotation is never an edit.
    const rows = eventRows(server);
    expect(rows[0]).toEqual(target);
    expect(rows[0].annotation).toBeNull();
    expect(rows[1].type).toBe('event_annotated');
    expect(JSON.parse(rows[1].payload)).toEqual({
      eventId: target.id,
      text: 'The hard part',
    });
  });

  it('appends a second annotation instead of replacing the first', async () => {
    const server = await boot();
    createBlock(
      server.db,
      { day: '2026-12-04', startMin: 540, endMin: 600, title: 'Deep work' },
      new Date(2026, 11, 4, 10, 0, 0, 0),
    );
    const target = blockCreatedEvent(server, 'Deep work');

    expect((await annotate(server, target.id, { text: 'first' })).status).toBe(201);
    expect((await annotate(server, target.id, { text: 'second' })).status).toBe(201);

    const log = await readLog(server);
    const notes = log.entries.filter((entry) => entry.kind === 'annotation');
    expect(notes.map((entry) => entry.sentence)).toEqual(['first', 'second']);
    // The target shows the latest; the log still shows both facts.
    expect(log.entries[0].annotation?.text).toBe('second');

    const rows = eventRows(server);
    expect(rows.filter((row) => row.type === 'event_annotated')).toHaveLength(2);
    expect(rows[0].annotation).toBeNull();
  });

  it('collapses whitespace so an annotation is one line', async () => {
    const server = await boot();
    createBlock(
      server.db,
      { day: '2026-12-04', startMin: 540, endMin: 600, title: 'Deep work' },
      new Date(2026, 11, 4, 10, 0, 0, 0),
    );
    const target = blockCreatedEvent(server, 'Deep work');

    const response = await annotate(server, target.id, {
      text: '  one\n\ttwo   three  ',
    });
    expect(response.status).toBe(201);
    const log = await response.json();
    expect(log.entries[0].annotation?.text).toBe('one two three');
  });

  it('answers a retried write with the row it already wrote, so a timeout is not a duplicate', async () => {
    const server = await boot();
    createBlock(
      server.db,
      { day: '2026-12-04', startMin: 540, endMin: 600, title: 'Deep work' },
      new Date(2026, 11, 4, 10, 0, 0, 0),
    );
    const target = blockCreatedEvent(server, 'Deep work');

    const first = await annotate(server, target.id, {
      text: 'The hard part',
      annotationId: 'page-write-1',
    });
    expect(first.status).toBe(201);

    // The page timed out and asked again with the same key: the same fact, not
    // a second one.
    const retried = await annotate(server, target.id, {
      text: 'The hard part',
      annotationId: 'page-write-1',
    });
    expect(retried.status).toBe(200);
    const log = await retried.json();
    expect(log.entries.filter((entry) => entry.kind === 'annotation')).toHaveLength(1);

    const rows = eventRows(server).filter((row) => row.type === 'event_annotated');
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].payload)).toEqual({
      eventId: target.id,
      text: 'The hard part',
      annotationId: 'page-write-1',
    });

    // A second line written under its own key is a second fact.
    const another = await annotate(server, target.id, {
      text: 'The hard part',
      annotationId: 'page-write-2',
    });
    expect(another.status).toBe(201);
    expect(
      eventRows(server).filter((row) => row.type === 'event_annotated'),
    ).toHaveLength(2);
  });

  it('refuses an annotationId that is not a short non-empty string', async () => {
    const server = await boot();
    createBlock(
      server.db,
      { day: '2026-12-04', startMin: 540, endMin: 600, title: 'Deep work' },
      new Date(2026, 11, 4, 10, 0, 0, 0),
    );
    const target = blockCreatedEvent(server, 'Deep work');
    const before = eventRows(server);

    for (const annotationId of ['', '   ', 42, 'x'.repeat(200)]) {
      const response = await annotate(server, target.id, {
        text: 'a line',
        annotationId,
      });
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: 'invalid_annotation' });
    }
    expect(eventRows(server)).toEqual(before);
  });

  it('answers 404 for an unknown event and appends nothing', async () => {
    const server = await boot();
    const before = eventRows(server);

    const response = await annotate(server, 'missing-event', { text: 'anyone?' });
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ error: 'not_found' });
    expect(eventRows(server)).toEqual(before);
  });

  it('refuses an empty, non-string or oversized annotation', async () => {
    const server = await boot();
    createBlock(
      server.db,
      { day: '2026-12-04', startMin: 540, endMin: 600, title: 'Deep work' },
      new Date(2026, 11, 4, 10, 0, 0, 0),
    );
    const target = blockCreatedEvent(server, 'Deep work');

    for (const body of [
      {},
      { text: 42 },
      { text: '   ' },
      { text: 'x'.repeat(281) },
    ]) {
      const response = await annotate(server, target.id, body);
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: 'invalid_annotation' });
    }
  });

  it('allows an annotation on a sealed day without changing its facts', async () => {
    const server = await boot();
    createBlock(
      server.db,
      { day: '2026-12-03', startMin: 540, endMin: 600, title: 'Older work' },
      new Date(2026, 11, 3, 10, 0, 0, 0),
    );
    expect((await request(`${server.url}/api/day/2026-12-03/seal`)).status).toBe(200);

    const target = blockCreatedEvent(server, 'Older work');
    const response = await annotate(server, target.id, { text: 'Worth repeating' });
    expect(response.status).toBe(201);

    const log = await response.json();
    expect(log.sealed).toBe(true);
    expect(log.entries[0].annotation?.text).toBe('Worth repeating');
    expect(log.entries.filter((entry) => entry.type === 'day_sealed')).toHaveLength(1);
    expect(eventRows(server)[0]).toEqual(target);
  });

  it('does not accept an edit or a delete of an event', async () => {
    const server = await boot();
    createBlock(
      server.db,
      { day: '2026-12-04', startMin: 540, endMin: 600, title: 'Deep work' },
      new Date(2026, 11, 4, 10, 0, 0, 0),
    );
    const target = blockCreatedEvent(server, 'Deep work');
    const before = eventRows(server);

    for (const method of ['DELETE', 'PATCH', 'PUT']) {
      const response = await fetch(
        `${server.url}/api/events/${encodeURIComponent(target.id)}`,
        { method },
      );
      expect(response.status).toBe(405);
      await expect(response.json()).resolves.toMatchObject({
        error: 'method_not_allowed',
      });
    }
    expect(eventRows(server)).toEqual(before);
  });
});

describe('readDayLog in the service', () => {
  it('is a read: the same call twice gives the same rows', async () => {
    const server = await boot();
    await create(server);
    const before = eventRows(server);

    expect(readDayLog(server.db, '2026-12-04', NOW)).toEqual(
      readDayLog(server.db, '2026-12-04', NOW),
    );
    expect(eventRows(server)).toEqual(before);
  });

  it('does not attach an annotation that names an event on another day', async () => {
    const server = await boot();
    await create(server);

    appendEvent(server.db, {
      at: new Date(2026, 11, 4, 21, 0, 0, 0).toISOString(),
      day: '2026-12-04',
      type: 'event_annotated',
      payload: { eventId: 'event-on-another-day', text: 'orphan' },
    });

    const log = await readDayLog(server.db, '2026-12-04', NOW);
    const orphan = log.entries.find((entry) => entry.kind === 'annotation');
    expect(orphan).toMatchObject({ sentence: 'orphan', target: null });
  });

  it('refuses to annotate an event with no readable day', async () => {
    const server = await boot();
    const id = appendEvent(server.db, {
      at: new Date(2026, 11, 4, 21, 0, 0, 0).toISOString(),
      day: 'not-a-day',
      type: 'unknown_fact',
      payload: {},
    });

    expect(annotateEvent(server.db, id, { text: 'hello' }, NOW)).toMatchObject({
      ok: false,
      error: 'invalid_day',
    });
  });
});

describe('describeEvent', () => {
  /** @type {{ blocks: Map<string, string>, ideas: Map<string, string>, backlog: Map<string, string> }} */
  const lookups = {
    blocks: new Map([['b1', 'Deep work']]),
    ideas: new Map([['i1', 'Ship it']]),
    backlog: new Map([
      ['backlog-1', 'Deep work'],
      ['b1', 'Deep work'],
    ]),
  };

  it('reads block events as sentences', () => {
    expect(
      describeEvent('block_created', { title: 'Deep work', startMin: 540, endMin: 600 }, lookups),
    ).toBe('Created "Deep work", 09:00–10:00');
    expect(
      describeEvent(
        'block_moved',
        { blockId: 'b1', from: { startMin: 540, endMin: 600 }, to: { startMin: 600, endMin: 660 } },
        lookups,
      ),
    ).toBe('Moved "Deep work" from 09:00–10:00 to 10:00–11:00');
    expect(
      describeEvent(
        'block_resized',
        { blockId: 'b1', from: { startMin: 540, endMin: 600 }, to: { startMin: 540, endMin: 630 } },
        lookups,
      ),
    ).toBe('Resized "Deep work" from 09:00–10:00 to 09:00–10:30');
    expect(describeEvent('block_renamed', { from: 'Old', to: 'New' }, lookups)).toBe(
      'Renamed "Old" to "New"',
    );
    expect(
      describeEvent(
        'block_removed',
        { blockId: 'b1', title: 'Deep work', startMin: 540, endMin: 600 },
        lookups,
      ),
    ).toBe('Removed "Deep work", 09:00–10:00');
    expect(
      describeEvent(
        'block_restored',
        { blockId: 'b1', title: 'Deep work', startMin: 540, endMin: 600 },
        lookups,
      ),
    ).toBe('Restored "Deep work", 09:00–10:00');
    // A removal names its block from the event, because the projection has
    // already dropped the row by the time the log is read.
    expect(
      describeEvent('block_removed', { blockId: 'gone', title: 'Gone' }, { blocks: new Map(), ideas: new Map(), backlog: new Map(), habits: new Map() }),
    ).toBe('Removed "Gone"');
  });

  it('reads session events with the block name and its duration', () => {
    expect(describeEvent('session_started', { blockId: 'b1' }, lookups)).toBe(
      'Started "Deep work"',
    );
    expect(
      describeEvent('session_stopped', { blockId: 'b1', durationMinutes: 34 }, lookups),
    ).toBe('Stopped "Deep work" after 34m');
    expect(describeEvent('session_started', { blockId: 'gone' }, lookups)).toBe(
      'Started a session',
    );
  });

  it('reads idea events', () => {
    expect(describeEvent('idea_created', { title: 'Ship it' }, lookups)).toBe(
      'Added the idea "Ship it"',
    );
    expect(
      describeEvent(
        'idea_edited',
        { ideaId: 'i1', from: { title: 'Old', body: '' }, to: { title: 'New', body: '' } },
        lookups,
      ),
    ).toBe('Renamed the idea "Old" to "New"');
    expect(
      describeEvent(
        'idea_edited',
        { ideaId: 'i1', from: { title: 'Ship it', body: 'a' }, to: { title: 'Ship it', body: 'b' } },
        lookups,
      ),
    ).toBe('Edited the idea "Ship it"');
    expect(
      describeEvent('idea_status_changed', { ideaId: 'i1', from: 'open', to: 'done' }, lookups),
    ).toBe('Marked the idea "Ship it" done');
    expect(
      describeEvent('idea_status_changed', { ideaId: 'i1', from: 'open', to: 'dropped' }, lookups),
    ).toBe('Dropped the idea "Ship it"');
    expect(
      describeEvent('idea_status_changed', { ideaId: 'i1', from: 'dropped', to: 'open' }, lookups),
    ).toBe('Reopened the idea "Ship it"');
    expect(
      describeEvent('idea_action_taken', { ideaId: 'i1', from: '', to: 'shipped' }, lookups),
    ).toBe('Recorded action taken for the idea "Ship it": shipped');
    expect(
      describeEvent(
        'idea_picked',
        { ideaId: 'i1', startMin: 540, endMin: 570, title: 'Ship it' },
        lookups,
      ),
    ).toBe('Picked the idea "Ship it" into 09:00–09:30');
  });

  it('reads backlog events, including the ones written on a later day', () => {
    expect(
      describeEvent('block_missed', { title: 'Deep work', startMin: 540, endMin: 600 }, lookups),
    ).toBe('Missed "Deep work", 09:00–10:00');
    expect(
      describeEvent(
        'block_interrupted',
        { title: 'Deep work', startMin: 540, endMin: 600 },
        lookups,
      ),
    ).toBe('Interrupted "Deep work", 09:00–10:00');
    expect(
      describeEvent(
        'backlog_note_written',
        { backlogId: 'backlog-1', blockId: 'b1', from: '', to: 'Ran over' },
        lookups,
      ),
    ).toBe('Noted the backlog item "Deep work": Ran over');
    expect(
      describeEvent(
        'backlog_note_written',
        { backlogId: 'backlog-1', blockId: 'b1', from: 'Ran over', to: '' },
        lookups,
      ),
    ).toBe('Cleared the backlog note for "Deep work"');
    expect(
      describeEvent(
        'block_rescheduled',
        { title: 'Deep work', day: '2026-12-06', startMin: 540, endMin: 600 },
        lookups,
      ),
    ).toBe('Rescheduled "Deep work" to 6 Dec, 09:00–10:00');
    expect(
      describeEvent('block_completed', { backlogId: 'backlog-1', blockId: 'b1', late: true }, lookups),
    ).toBe('Completed "Deep work" late');
    expect(
      describeEvent(
        'block_dropped',
        { backlogId: 'backlog-1', blockId: 'b1', reason: 'Replaced by the launch' },
        lookups,
      ),
    ).toBe('Dropped "Deep work": Replaced by the launch');
    expect(
      describeEvent('block_dropped', { backlogId: 'backlog-1', blockId: 'b1', reason: '' }, lookups),
    ).toBe('Dropped "Deep work" from the backlog');
  });

  it('reads notes, seals and annotations', () => {
    expect(describeEvent('note_written', { markdown: 'one two three' }, lookups)).toBe(
      "Wrote the day's note (3 words)",
    );
    expect(describeEvent('note_written', { markdown: '' }, lookups)).toBe(
      "Wrote the day's note (empty)",
    );
    expect(describeEvent('day_sealed', { day: '2026-12-04' }, lookups)).toBe('Sealed the day');
    expect(
      describeEvent('event_annotated', { eventId: 'e1', text: 'The good part' }, lookups),
    ).toBe('The good part');
  });

  it('keeps a malformed or unknown fact readable', () => {
    expect(describeEvent('block_created', null, lookups)).toBe('Created a block');
    expect(describeEvent('task_moved', { taskId: 't1' }, lookups)).toBe('Recorded task moved');
    expect(describeEvent('', null, lookups)).toBe('Recorded an event');
    expect(describeEvent('idea_created', { title: '  Line\none  ' }, lookups)).toBe(
      'Added the idea "Line one"',
    );
  });
});
