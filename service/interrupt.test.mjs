import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findBacklogItemByBlock, rebuildBacklog, rescheduleBacklogItem } from './backlog.mjs';
import { createBlock, findBlock, readDayProjection, rebuildDay } from './blocks.mjs';
import { closeDb, openDb } from './db.mjs';
import { dayOf, minutesSinceDayStart } from './day.mjs';
import {
  ENDED_REASON,
  INTERRUPT_RESOLUTIONS,
  URGENT_MINUTES,
  startUrgent,
  suggestedSlot,
  urgentRange,
  windowPassed,
} from './interrupt.mjs';
import { sealDay } from './seal.mjs';
import { startServer } from './server.mjs';
import { findOpenSession, rebuildSessions, sessionMinutes, startSession, stopSession } from './sessions.mjs';

/** 2026-12-04, 07:00 local. Blocks on this day are in the middle of it. */
const NOON = new Date(2026, 11, 4, 7, 0, 0);
const DAY = dayOf(NOON);
const WORK_STARTED = new Date(2026, 11, 4, 6, 40, 0);
const WORK_WINDOW = { startMin: 390, endMin: 450 }; // 06:30–07:30
const URGENT_WINDOW = { startMin: 420, endMin: 480 }; // 07:00–08:00

/** @type {import('node:sqlite').DatabaseSync | undefined} */
let db;

beforeEach(() => {
  db = openDb(':memory:');
});

afterEach(() => {
  if (db) {
    closeDb(db);
    db = undefined;
  }
});

/** A block with a running session, the situation an interruption starts from. */
function createRunningBlock(database, window = WORK_WINDOW, title = 'Deep work', startedAt = WORK_STARTED) {
  const block = createBlock(
    database,
    { day: DAY, startMin: window.startMin, endMin: window.endMin, title },
    startedAt,
  );
  expect(block.ok).toBe(true);
  if (!block.ok) throw new Error('the test block was refused');
  startSession(database, block.block.id, startedAt);
  return block.block;
}

function countEvents(database, type) {
  const row = type
    ? database.prepare('SELECT COUNT(*) AS n FROM events WHERE type = ?').get(type)
    : database.prepare('SELECT COUNT(*) AS n FROM events').get();
  return Number(row.n);
}

function eventTypes(database) {
  return database
    .prepare('SELECT type FROM events ORDER BY rowid')
    .all()
    .map((row) => String(row.type));
}

function openSessions(database) {
  return database
    .prepare('SELECT id, block_id, started_at FROM sessions WHERE stopped_at IS NULL')
    .all();
}

function sessionRows(database, blockId) {
  return database
    .prepare(
      `SELECT started_at, stopped_at FROM sessions
        WHERE block_id = ? ORDER BY started_at, id`,
    )
    .all(blockId)
    .map((row) => ({
      startedAt: String(row.started_at),
      stoppedAt: row.stopped_at === null ? null : String(row.stopped_at),
      minutes:
        row.stopped_at === null
          ? null
          : sessionMinutes(String(row.started_at), String(row.stopped_at)),
    }));
}

function workedMinutes(database, blockId) {
  const { blocks } = readDayProjection(database, DAY);
  return blocks.find((block) => block.id === blockId)?.workedMinutes ?? null;
}

function startedDay(database, result) {
  if (!result.ok) throw new Error(`the start was refused: ${result.error}`);
  return result;
}

describe('urgentRange', () => {
  it('starts on the quarter hour and plans an hour', () => {
    expect(urgentRange(new Date(2026, 11, 4, 7, 7, 30))).toEqual({
      startMin: 420,
      endMin: 480,
    });
  });

  it('keeps a full block inside the end of the day', () => {
    // 23:59 is the last minute of the day; a block that began there would
    // leave the grid, so it is placed to end at 24:00 instead.
    expect(urgentRange(new Date(2026, 11, 4, 23, 59, 0))).toEqual({
      startMin: 1440 - URGENT_MINUTES,
      endMin: 1440,
    });
  });
});

describe('windowPassed', () => {
  it('is true at the exact end of the window, not one minute before', () => {
    const block = { ...WORK_WINDOW, id: 'b', day: DAY, taskId: null, ideaId: null, title: 'x' };
    expect(windowPassed(block, new Date(2026, 11, 4, 7, 30, 0))).toBe(true);
    expect(windowPassed(block, new Date(2026, 11, 4, 7, 29, 0))).toBe(false);
  });
});

describe('startUrgent', () => {
  it('starts a typed task immediately when nothing is running', () => {
    const result = startedDay(db, startUrgent(db, { title: '  Fix the leak  ' }, NOON));

    expect(result.repeated).toBe(false);
    expect(result.resolution).toBe('start');
    expect(result.block.day).toBe(DAY);
    expect(result.block.startMin).toBe(URGENT_WINDOW.startMin);
    expect(result.block.endMin).toBe(URGENT_WINDOW.endMin);
    expect(result.block.title).toBe('Fix the leak');

    // The urgent block is the current item, and it is the only one.
    const open = openSessions(db);
    expect(open).toHaveLength(1);
    expect(open[0].block_id).toBe(result.block.id);
    expect(eventTypes(db)).toEqual(['block_created', 'session_started']);
  });

  it('answers the interruption question and writes nothing', () => {
    const running = createRunningBlock(db);
    const before = countEvents(db);

    const result = startUrgent(db, { title: 'Urgent thing' }, NOON);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('the start should have asked');
    expect(result.error).toBe('interruption_required');
    expect(result.status).toBe(409);
    expect(result.prompt).toMatchObject({
      running: { blockId: running.id, title: 'Deep work' },
      urgent: { title: 'Urgent thing', ...URGENT_WINDOW },
      choices: [...INTERRUPT_RESOLUTIONS],
    });

    // Nothing was written: cancelling the sheet changes nothing at all.
    expect(countEvents(db)).toBe(before);
    expect(openSessions(db)).toEqual([
      expect.objectContaining({ block_id: running.id }),
    ]);
    expect(findBacklogItemByBlock(db, running.id)).toBeNull();
  });

  it('probes twice and leaves the same state both times', () => {
    const running = createRunningBlock(db);
    const before = countEvents(db);

    expect(startUrgent(db, { title: 'Urgent thing' }, NOON).ok).toBe(false);
    expect(startUrgent(db, { title: 'Urgent thing' }, NOON).ok).toBe(false);

    expect(countEvents(db)).toBe(before);
    expect(openSessions(db)[0]?.block_id).toBe(running.id);
  });

  it('keeps the run when the person cancels the sheet', () => {
    const running = createRunningBlock(db);
    const before = countEvents(db);
    startUrgent(db, { title: 'Urgent thing' }, NOON);

    // The page closes the sheet without answering. Nothing further is sent.
    expect(countEvents(db)).toBe(before);
    expect(findBlock(db, running.id)?.startMin).toBe(WORK_WINDOW.startMin);
    expect(openSessions(db)[0]?.block_id).toBe(running.id);
  });

  it('reschedules the running block, keeps its minutes, and starts the urgent one', () => {
    const running = createRunningBlock(db);

    const result = startedDay(
      db,
      startUrgent(
        db,
        { title: 'Urgent thing', resolution: 'reschedule', startMin: 480 },
        NOON,
      ),
    );

    expect(result.resolution).toBe('reschedule');
    expect(result.item).toBeNull();
    expect(result.repeated).toBe(false);

    // The displaced block moved; the minutes it worked before the interruption
    // stayed with it and did not move to the urgent block.
    const moved = findBlock(db, running.id);
    expect(moved).toMatchObject({ startMin: 480, endMin: 540 });
    expect(workedMinutes(db, running.id)).toBe(20);
    expect(sessionRows(db, running.id)).toEqual([
      {
        startedAt: WORK_STARTED.toISOString(),
        stoppedAt: NOON.toISOString(),
        minutes: 20,
      },
    ]);
    expect(workedMinutes(db, result.block.id)).toBe(0);

    // Exactly one session remains open: the urgent one, and it is current.
    const open = openSessions(db);
    expect(open).toHaveLength(1);
    expect(open[0].block_id).toBe(result.block.id);
    expect(findOpenSession(db)?.blockId).toBe(result.block.id);

    // Every answer is recorded: the stop, the move, the new block, its start.
    expect(eventTypes(db)).toContain('block_moved');
    const move = db
      .prepare("SELECT payload FROM events WHERE type = 'block_moved'")
      .get();
    expect(JSON.parse(String(move.payload))).toMatchObject({
      blockId: running.id,
      from: WORK_WINDOW,
      to: { startMin: 480, endMin: 540 },
    });
  });

  it('suggests a free slot the person may edit', () => {
    const running = createRunningBlock(db);
    const suggestion = suggestedSlot(db, running, URGENT_WINDOW, NOON);

    // The urgent block is about to occupy 12:00–13:00, so the first free hour
    // for the displaced block is 13:00–14:00.
    expect(suggestion).toEqual({ day: DAY, startMin: 480, endMin: 540 });
    expect(startUrgent(db, { title: 'Urgent thing' }, NOON).ok).toBe(false);
  });

  it('sends the running block to the backlog as interrupted', () => {
    const running = createRunningBlock(db);

    const result = startedDay(
      db,
      startUrgent(db, { title: 'Urgent thing', resolution: 'backlog' }, NOON),
    );

    expect(result.resolution).toBe('backlog');
    const item = findBacklogItemByBlock(db, running.id);
    expect(item).toMatchObject({
      blockId: running.id,
      cause: 'interrupted',
      status: 'open',
      title: 'Deep work',
      note: '',
    });
    expect(result.item?.id).toBe(item?.id);

    // The minutes worked before the interruption are still the block's.
    expect(workedMinutes(db, running.id)).toBe(20);
    expect(workedMinutes(db, result.block.id)).toBe(0);

    const open = openSessions(db);
    expect(open).toHaveLength(1);
    expect(open[0].block_id).toBe(result.block.id);

    const entry = db
      .prepare("SELECT day, payload FROM events WHERE type = 'block_interrupted'")
      .get();
    expect(String(entry.day)).toBe(DAY);
    expect(JSON.parse(String(entry.payload))).toMatchObject({
      blockId: running.id,
      cause: 'interrupted',
    });
  });

  it('marks the running block interrupted and ended', () => {
    const running = createRunningBlock(db);

    const result = startedDay(
      db,
      startUrgent(db, { title: 'Urgent thing', resolution: 'end' }, NOON),
    );

    expect(result.resolution).toBe('end');
    const item = findBacklogItemByBlock(db, running.id);
    expect(item).toMatchObject({
      cause: 'interrupted',
      status: 'dropped',
      dropReason: ENDED_REASON,
    });
    expect(result.item?.id).toBe(item?.id);

    // Both facts are in the log, and nothing was deleted.
    expect(eventTypes(db)).toContain('block_interrupted');
    expect(eventTypes(db)).toContain('block_dropped');

    expect(workedMinutes(db, running.id)).toBe(20);
    expect(openSessions(db)).toHaveLength(1);
    expect(openSessions(db)[0].block_id).toBe(result.block.id);
  });

  it('sends a passed window straight to the backlog without a question', () => {
    // 06:00–06:30, started at 06:05: by 07:00 the window is over, so the sheet
    // would be asking about work that cannot be moved anywhere.
    const running = createRunningBlock(
      db,
      { startMin: 360, endMin: 390 },
      'Deep work',
      new Date(2026, 11, 4, 6, 5, 0),
    );

    const result = startedDay(db, startUrgent(db, { title: 'Urgent thing' }, NOON));

    expect(result.resolution).toBe('backlog');
    expect(findBacklogItemByBlock(db, running.id)?.cause).toBe('interrupted');
    expect(sessionRows(db, running.id)).toEqual([
      {
        startedAt: new Date(2026, 11, 4, 6, 5, 0).toISOString(),
        stoppedAt: NOON.toISOString(),
        minutes: 55,
      },
    ]);
    expect(workedMinutes(db, running.id)).toBe(55);
    expect(openSessions(db)).toHaveLength(1);
    expect(openSessions(db)[0].block_id).toBe(result.block.id);
  });

  it('refuses the start on a sealed day and changes nothing', () => {
    const running = createRunningBlock(db);
    // Sealing is a fact about the day, not the clock: seal it the way the
    // service would once it has ended.
    expect(sealDay(db, DAY, new Date(2026, 11, 5, 6, 0, 0)).ok).toBe(true);
    const before = countEvents(db);

    const result = startUrgent(db, { title: 'Urgent thing', resolution: 'backlog' }, NOON);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('the sealed day should have refused');
    expect(result.error).toBe('day_sealed');
    expect(result.status).toBe(409);
    expect(countEvents(db)).toBe(before);
    expect(openSessions(db)[0]?.block_id).toBe(running.id);
  });

  it('rebuilds the day, the sessions and the queue to the same state', () => {
    const running = createRunningBlock(db);
    const first = startedDay(
      db,
      startUrgent(
        db,
        { title: 'Urgent thing', resolution: 'reschedule', startMin: 480 },
        NOON,
      ),
    );

    const shape = () => ({
      blocks: readDayProjection(db, DAY).blocks.map((block) => ({
        id: block.id,
        startMin: block.startMin,
        endMin: block.endMin,
        workedMinutes: block.workedMinutes,
      })),
      sessions: db
        .prepare('SELECT id, block_id, started_at, stopped_at FROM sessions ORDER BY id')
        .all()
        .map((row) => ({ ...row })),
    });

    const before = shape();

    rebuildDay(db, DAY);
    rebuildSessions(db);
    rebuildBacklog(db);

    expect(shape()).toEqual(before);
    expect(openSessions(db)).toHaveLength(1);
    expect(openSessions(db)[0].block_id).toBe(first.block.id);
    expect(findBlock(db, running.id)).toMatchObject({ startMin: 480, endMin: 540 });
  });

  it('rebuilds the queue of an interrupted-and-ended block as dropped', () => {
    const running = createRunningBlock(db);
    startedDay(db, startUrgent(db, { title: 'Urgent thing', resolution: 'end' }, NOON));

    rebuildBacklog(db);

    expect(findBacklogItemByBlock(db, running.id)).toMatchObject({
      cause: 'interrupted',
      status: 'dropped',
      dropReason: ENDED_REASON,
    });
  });

  it('is idempotent for a repeated interruption', () => {
    const running = createRunningBlock(db);
    const body = {
      title: 'Urgent thing',
      resolution: 'backlog',
      interruptId: 'interrupt-1',
    };

    const first = startedDay(db, startUrgent(db, body, NOON));
    const eventsAfterFirst = countEvents(db);
    const blocksAfterFirst = Number(
      db.prepare('SELECT COUNT(*) AS n FROM blocks').get().n,
    );
    const sessionsAfterFirst = Number(
      db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n,
    );
    const itemsAfterFirst = Number(
      db.prepare('SELECT COUNT(*) AS n FROM backlog_items').get().n,
    );

    // A double submit: the same request arrives again.
    const second = startedDay(db, startUrgent(db, body, NOON));

    expect(second.repeated).toBe(true);
    expect(second.block.id).toBe(first.block.id);
    expect(second.resolution).toBe('backlog');
    expect(second.item?.id).toBe(first.item?.id);

    expect(countEvents(db)).toBe(eventsAfterFirst);
    expect(Number(db.prepare('SELECT COUNT(*) AS n FROM blocks').get().n)).toBe(
      blocksAfterFirst,
    );
    expect(Number(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n)).toBe(
      sessionsAfterFirst,
    );
    expect(Number(db.prepare('SELECT COUNT(*) AS n FROM backlog_items').get().n)).toBe(
      itemsAfterFirst,
    );

    // One current item, and it is the urgent block.
    const open = openSessions(db);
    expect(open).toHaveLength(1);
    expect(open[0].block_id).toBe(first.block.id);
    expect(findBacklogItemByBlock(db, running.id)?.status).toBe('open');
  });

  it('does not move the block twice when a reschedule is retried', () => {
    const running = createRunningBlock(db);
    const body = {
      title: 'Urgent thing',
      resolution: 'reschedule',
      startMin: 480,
      interruptId: 'interrupt-move',
    };

    const first = startedDay(db, startUrgent(db, body, NOON));
    const movesAfterFirst = countEvents(db, 'block_moved');
    const second = startedDay(db, startUrgent(db, body, NOON));

    expect(second.repeated).toBe(true);
    expect(second.block.id).toBe(first.block.id);
    expect(countEvents(db, 'block_moved')).toBe(movesAfterFirst);
    expect(findBlock(db, running.id)).toMatchObject({ startMin: 480, endMin: 540 });
    expect(openSessions(db)).toHaveLength(1);
  });

  it('refuses a slot another block already holds, and writes nothing', () => {
    createBlock(db, { day: DAY, startMin: 600, endMin: 660, title: 'Lunch' }, NOON);
    const running = createRunningBlock(db);
    const before = countEvents(db);

    const result = startUrgent(
      db,
      { title: 'Urgent thing', resolution: 'reschedule', startMin: 600 },
      NOON,
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('the slot should have been refused');
    expect(result.error).toBe('slot_taken');
    expect(countEvents(db)).toBe(before);
    expect(openSessions(db)[0]?.block_id).toBe(running.id);
    expect(findBlock(db, running.id)?.startMin).toBe(WORK_WINDOW.startMin);
  });

  it('refuses an unknown resolution without writing anything', () => {
    const running = createRunningBlock(db);
    const before = countEvents(db);

    const result = startUrgent(db, { title: 'Urgent thing', resolution: 'park' }, NOON);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('the resolution should have been refused');
    expect(result.error).toBe('invalid_resolution');
    expect(countEvents(db)).toBe(before);
    expect(openSessions(db)[0]?.block_id).toBe(running.id);
  });

  it('refuses an empty title', () => {
    const result = startUrgent(db, { title: '   ' }, NOON);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('the title should have been refused');
    expect(result.error).toBe('invalid_title');
    expect(countEvents(db)).toBe(0);
  });

  it('honours custom durationMinutes (30 and 90), clamps near midnight, and rejects invalid values', () => {
    const short = startedDay(
      db,
      startUrgent(db, { title: 'Quick fix', durationMinutes: 30 }, NOON),
    );
    expect(short.block.startMin).toBe(URGENT_WINDOW.startMin);
    expect(short.block.endMin).toBe(URGENT_WINDOW.startMin + 30);

    const late = new Date(2026, 11, 4, 23, 30, 0);
    const extended = startedDay(
      db,
      startUrgent(db, { title: 'Late deploy', durationMinutes: 90 }, late),
    );
    expect(extended.block.startMin).toBe(1440 - 90);
    expect(extended.block.endMin).toBe(1440);

    for (const badDuration of [0, 10, 2000, 30.5]) {
      const bad = startUrgent(
        db,
        { title: 'Invalid duration', durationMinutes: badDuration },
        NOON,
      );
      expect(bad.ok).toBe(false);
      if (bad.ok) throw new Error('invalid durationMinutes should have been refused');
      expect(bad.error).toBe('invalid_duration');
    }
  });
});

describe('POST /api/urgent', () => {
  /** @type {Awaited<ReturnType<typeof startServer>> | undefined} */
  let app;
  /** @type {string | undefined} */
  let dir;
  let clock = NOON;

  beforeEach(async () => {
    clock = NOON;
    dir = await mkdtemp(join(tmpdir(), 'ppd-interrupt-'));
    app = await startServer({
      dbPath: join(dir, 'test.db'),
      port: 0,
      now: () => clock,
    });
  });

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

  async function post(body) {
    expect(app).toBeDefined();
    return fetch(`${app.url}/api/urgent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async function createRunning() {
    expect(app).toBeDefined();
    // The session clock is the machine's, not the injected request clock, so
    // the run is opened on the service's own database with a fixed start.
    const created = createBlock(
      app.db,
      { day: DAY, startMin: WORK_WINDOW.startMin, endMin: WORK_WINDOW.endMin, title: 'Deep work' },
      WORK_STARTED,
    );
    if (!created.ok) throw new Error('the test block was refused');
    expect(startSession(app.db, created.block.id, WORK_STARTED).ok).toBe(true);
    return created.block;
  }

  it('asks first and writes nothing', async () => {
    const running = await createRunning();
    const before = countEvents(app.db);

    const response = await post({ title: 'Urgent thing' });
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.error).toBe('interruption_required');
    expect(body.prompt.running.blockId).toBe(running.id);
    expect(body.prompt.choices).toEqual([...INTERRUPT_RESOLUTIONS]);

    expect(countEvents(app.db)).toBe(before);
    expect(openSessions(app.db)[0]?.block_id).toBe(running.id);
  });

  it('starts the urgent block in one answer and returns the whole day', async () => {
    const running = await createRunning();

    const response = await post({
      title: 'Urgent thing',
      resolution: 'backlog',
      interruptId: 'http-1',
    });
    expect(response.status).toBe(201);
    const body = await response.json();

    expect(body.interruption.resolution).toBe('backlog');
    expect(body.interruption.repeated).toBe(false);
    expect(body.interruption.backlogItem).toMatchObject({
      blockId: running.id,
      cause: 'interrupted',
      status: 'open',
    });

    // The day payload is the same one a read answers with, and its current
    // item is the urgent block, not the one that was interrupted.
    expect(body.day.date).toBe(DAY);
    expect(body.day.openSession.blockId).not.toBe(running.id);
    expect(body.day.blocks.map((block) => block.id)).toContain(
      body.day.openSession.blockId,
    );
    const displaced = body.day.blocks.find((block) => block.id === running.id);
    expect(displaced.workedMinutes).toBe(20);
    expect(
      body.day.sessions.find((session) => session.blockId === running.id),
    ).toMatchObject({ minutes: 20 });

    const open = openSessions(app.db);
    expect(open).toHaveLength(1);
    expect(open[0].block_id).toBe(body.day.openSession.blockId);

    const read = await fetch(`${app.url}/api/day/${DAY}`);
    const readBody = await read.json();
    expect(readBody.openSession.blockId).toBe(body.day.openSession.blockId);
  });

  it('answers a repeated submit from the record it already wrote', async () => {
    await createRunning();
    const body = { title: 'Urgent thing', resolution: 'end', interruptId: 'http-2' };

    const first = await post(body);
    expect(first.status).toBe(201);
    const firstBody = await first.json();
    const afterFirst = countEvents(app.db);

    const second = await post(body);
    expect(second.status).toBe(200);
    const secondBody = await second.json();

    expect(secondBody.interruption.repeated).toBe(true);
    expect(secondBody.day.openSession.blockId).toBe(firstBody.day.openSession.blockId);
    expect(countEvents(app.db)).toBe(afterFirst);
    expect(openSessions(app.db)).toHaveLength(1);
  });

  it('refuses a start on a sealed day', async () => {
    await createRunning();
    // Seal the day the way the service does after it has ended, then put the
    // test clock back on the day to show the refusal.
    clock = new Date(2026, 11, 6, 6, 0, 0);
    const sealed = await fetch(`${app.url}/api/day/${DAY}/seal`, { method: 'POST' });
    expect(sealed.status).toBe(200);
    clock = NOON;

    const before = countEvents(app.db);
    const response = await post({ title: 'Urgent thing' });
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.error).toBe('day_sealed');
    expect(countEvents(app.db)).toBe(before);
  });

  it('rejects a malformed body without a 500', async () => {
    const response = await fetch(`${app.url}/api/urgent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not json',
    });
    expect(response.status).toBe(400);
  });
});

describe('the day boundary', () => {
  it('starts the urgent block on the day the moment belongs to', () => {
    // 23:30 belongs to 4 December; 00:30 belongs to 5 December.
    const late = new Date(2026, 11, 4, 23, 30, 0);
    expect(dayOf(late)).toBe('2026-12-04');
    expect(minutesSinceDayStart(late)).toBe(1410);

    const at = new Date(2026, 11, 5, 0, 30, 0);
    const result = startedDay(db, startUrgent(db, { title: 'Night work' }, at));

    expect(result.day).toBe('2026-12-05');
    expect(result.block.day).toBe('2026-12-05');
    expect(minutesSinceDayStart(at)).toBe(30);
    expect(result.block.startMin).toBe(30);
  });

  it('excludes an interrupted block sent to backlog from active plannedMinutes and conflicts (#56)', () => {
    const running = createRunningBlock(db);
    const result = startedDay(
      db,
      startUrgent(db, { title: 'Urgent client bug', resolution: 'backlog' }, NOON),
    );
    expect(stopSession(db, result.block.id, new Date(2026, 11, 4, 7, 10, 0))?.ok).toBe(true);

    const projection = readDayProjection(db, DAY, new Date(2026, 11, 4, 7, 10, 0));
    const displaced = projection.blocks.find((block) => block.id === running.id);
    const urgent = projection.blocks.find((block) => block.id === result.block.id);

    expect(displaced).toMatchObject({
      interrupted: true,
      conflict: false,
      workedMinutes: 20,
    });
    expect(urgent).toMatchObject({
      urgent: true,
      conflict: false,
      plannedMinutes: 60,
    });
    expect(urgent?.interrupted).toBeUndefined();
    expect(displaced?.urgent).toBeUndefined();
    // Only the active urgent block's 60 planned minutes count toward the day total.
    expect(projection.plannedMinutes).toBe(60);

    rebuildDay(db);
    const rebuilt = readDayProjection(db, DAY, new Date(2026, 11, 4, 7, 10, 0));
    expect(rebuilt.blocks.find((block) => block.id === result.block.id)?.urgent).toBe(true);
    expect(rebuilt.blocks.find((block) => block.id === running.id)?.urgent).toBeUndefined();
  });

  it('keeps an earlier interrupted block off its day even after rescheduling to the same day and interrupting again', () => {
    const firstBlock = createRunningBlock(db, WORK_WINDOW, 'Multi-hop work', WORK_STARTED);
    const firstInterrupt = startedDay(
      db,
      startUrgent(db, { title: 'Urgent 1', resolution: 'backlog' }, NOON),
    );
    expect(firstInterrupt.item).not.toBeNull();
    expect(stopSession(db, firstInterrupt.block.id, new Date(2026, 11, 4, 7, 10, 0))?.ok).toBe(true);

    // Reschedule the interrupted item back onto the same day (08:00–09:00), then start & interrupt it again.
    const rescheduled = rescheduleBacklogItem(
      db,
      firstInterrupt.item.id,
      { day: DAY, startMin: 480 },
      new Date(2026, 11, 4, 7, 15, 0),
    );
    expect(rescheduled?.ok).toBe(true);
    const secondBlockId = rescheduled?.ok ? rescheduled.block.id : '';
    expect(startSession(db, secondBlockId, new Date(2026, 11, 4, 8, 5, 0)).ok).toBe(true);

    const secondNow = new Date(2026, 11, 4, 8, 15, 0);
    const secondInterrupt = startedDay(
      db,
      startUrgent(db, { title: 'Urgent 2', resolution: 'backlog' }, secondNow),
    );
    expect(secondInterrupt.item?.blockId).toBe(secondBlockId);

    // Both the first displaced block AND the second displaced block remain marked interrupted
    // and never reappear as active or conflicting ghost blocks.
    const projection = readDayProjection(db, DAY, secondNow);
    expect(projection.blocks.find((b) => b.id === firstBlock.id)?.interrupted).toBe(true);
    expect(projection.blocks.find((b) => b.id === secondBlockId)?.interrupted).toBe(true);
    expect(projection.blocks.find((b) => b.id === firstBlock.id)?.conflict).toBe(false);
    expect(projection.blocks.find((b) => b.id === secondBlockId)?.conflict).toBe(false);
    expect(stopSession(db, secondInterrupt.block.id, secondNow)?.ok).toBe(true);

    // Auto-slotting to tomorrow also skips interrupted ghost slots instead of jumping past them.
    // 05:00 local starts the day (`startMin = 300`); 00:00-05:00 (`startMin = 0..300`) is the end of the day.
    const tomorrow = '2026-12-05';
    const tomorrowMorning = new Date(2026, 11, 5, 5, 10, 0);
    const ghostTomorrow = createBlock(
      db,
      {
        day: tomorrow,
        startMin: 300,
        endMin: 360,
        title: 'Interrupted ghost on tomorrow',
      },
      tomorrowMorning,
    );
    expect(ghostTomorrow.ok).toBe(true);
    if (!ghostTomorrow.ok) throw new Error('expected tomorrow block');
    expect(startSession(db, ghostTomorrow.block.id, tomorrowMorning).ok).toBe(true);
    const tomorrowUrgent = startedDay(
      db,
      startUrgent(db, { title: 'Late urgent', resolution: 'backlog' }, new Date(2026, 11, 5, 5, 15, 0)),
    );
    expect(tomorrowUrgent.ok).toBe(true);

    // Stop tomorrowUrgent and place a 0..300 block on tomorrow; tomorrowUrgent sits at 315..375,
    // leaving 300..315 (15m) covered ONLY by the interrupted ghostTomorrow (300..360).
    expect(stopSession(db, tomorrowUrgent.block.id, new Date(2026, 11, 5, 5, 20, 0))?.ok).toBe(true);
    const filler = createBlock(
      db,
      { day: tomorrow, startMin: 0, endMin: 300, title: 'Overnight prep' },
      tomorrowMorning,
    );
    expect(filler.ok).toBe(true);

    const shortBlock = createRunningBlock(
      db,
      { startMin: 540, endMin: 555 },
      'Short hop',
      new Date(2026, 11, 4, 9, 5, 0),
    );
    const shortInterrupt = startedDay(
      db,
      startUrgent(db, { title: 'Urgent 3', resolution: 'backlog' }, new Date(2026, 11, 4, 9, 15, 0)),
    );
    expect(shortBlock.id).toBeTruthy();

    const skippedGhost = rescheduleBacklogItem(
      db,
      shortInterrupt.item.id,
      { day: tomorrow },
      new Date(2026, 11, 4, 23, 0, 0),
    );
    expect(skippedGhost?.ok).toBe(true);
    expect(skippedGhost?.ok ? skippedGhost.block.startMin : -1).toBe(300);
  });
});
