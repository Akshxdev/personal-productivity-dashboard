import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BACKLOG_CAUSES,
  MAX_BACKLOG_NOTE_LENGTH,
  MAX_DROP_REASON_LENGTH,
  addBacklogItem,
  ageDays,
  completeBacklogItemLate,
  dropBacklogItem,
  enterInterruptedBlock,
  findBacklogItem,
  firstFreeSlot,
  readBacklog,
  readBacklogPayload,
  rebuildBacklog,
  rescheduleBacklogItem,
  sweepMissedBacklog,
  validateCause,
  validateDropReason,
  validateNote,
  writeBacklogNote,
} from './backlog.mjs';
import { createBlock, findBlock, rebuildDay, updateBlock } from './blocks.mjs';
import { DAY_MINUTES } from './blocks.mjs';
import { moveBlockToDay } from './week.mjs';
import { closeDb, openDb } from './db.mjs';
import { dayOf, minutesSinceDayStart } from './day.mjs';
import { appendEvent } from './events.mjs';
import { sealedDayFailure, sealDay } from './seal.mjs';
import { startSession, stopSession } from './sessions.mjs';
import { startServer } from './server.mjs';

/** 2026-12-04, local noon. Blocks on 2026-12-02 have ended. */
const NOON = new Date(2026, 11, 4, 12, 0, 0);
const PAST_DAY = '2026-12-02';
const TODAY = dayOf(NOON);
const LATER = new Date(2026, 11, 4, 18, 0, 0);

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

function countEvents(database, type) {
  const row = database.prepare('SELECT COUNT(*) AS n FROM events WHERE type = ?').get(type);
  return Number(row.n);
}

function eventPayloads(database, type) {
  return database
    .prepare('SELECT payload FROM events WHERE type = ? ORDER BY rowid')
    .all(type)
    .map((row) => JSON.parse(String(row.payload)));
}

function seedBlock(database, overrides = {}) {
  const created = createBlock(
    database,
    {
      day: PAST_DAY,
      startMin: 240,
      endMin: 300,
      title: 'Deep work',
      ...overrides,
    },
    new Date(2026, 11, 2, 9, 0, 0),
  );
  expect(created.ok).toBe(true);
  return created.block;
}

function enterOne(database, block, now = NOON, cause = 'missed') {
  const added = addBacklogItem(database, { blockId: block.id, cause }, now);
  expect(added.ok).toBe(true);
  return added.item;
}

describe('the empty backlog', () => {
  it('reads as no items, a zero count and no oldest age', () => {
    const payload = readBacklogPayload(db, NOON);

    expect(payload.items).toEqual([]);
    expect(payload.openCount).toBe(0);
    expect(payload.oldestOpenAgeDays).toBeNull();
    expect(payload.generatedAt).toBe(NOON.toISOString());
  });
});

describe('entering the backlog', () => {
  it('puts a block whose window ended unstarted in with cause missed', () => {
    const block = seedBlock(db);

    const swept = sweepMissedBacklog(db, PAST_DAY, NOON);

    expect(swept).toEqual({ ok: true, entered: 1, existing: 0 });
    const [item] = readBacklog(db);
    expect(item).toMatchObject({
      blockId: block.id,
      cause: 'missed',
      status: 'open',
      note: '',
      day: PAST_DAY,
      startMin: 240,
      endMin: 300,
      title: 'Deep work',
      enteredAt: NOON.toISOString(),
      resolvedAt: null,
      late: false,
    });
    expect(countEvents(db, 'block_missed')).toBe(1);
    expect(eventPayloads(db, 'block_missed')[0]).toMatchObject({
      backlogId: item.id,
      blockId: block.id,
      cause: 'missed',
      day: PAST_DAY,
    });
  });

  it('puts an interrupted block in with cause interrupted, one event', () => {
    const block = seedBlock(db);

    const result = enterInterruptedBlock(db, block.id, NOON);

    expect(result.ok).toBe(true);
    expect(result.item.cause).toBe('interrupted');
    expect(result.item.status).toBe('open');
    expect(countEvents(db, 'block_interrupted')).toBe(1);
    expect(eventPayloads(db, 'block_interrupted')[0]).toMatchObject({
      blockId: block.id,
      cause: 'interrupted',
    });
  });

  it('refuses a block that already has an open item, so nothing enters twice', () => {
    const block = seedBlock(db);
    enterOne(db, block);

    const second = addBacklogItem(db, { blockId: block.id, cause: 'missed' }, NOON);

    expect(second.ok).toBe(false);
    expect(second.error).toBe('already_in_backlog');
    expect(second.status).toBe(409);
    expect(readBacklog(db)).toHaveLength(1);
    expect(countEvents(db, 'block_missed')).toBe(1);
  });

  it('sweeping twice enters nothing new and writes no second event', () => {
    seedBlock(db);

    expect(sweepMissedBacklog(db, PAST_DAY, NOON)).toMatchObject({ entered: 1 });
    expect(sweepMissedBacklog(db, PAST_DAY, NOON)).toMatchObject({
      entered: 0,
      existing: 1,
    });

    expect(readBacklog(db)).toHaveLength(1);
    expect(countEvents(db, 'block_missed')).toBe(1);
  });

  it('refuses an entry with no cause, and writes no event', () => {
    const block = seedBlock(db);

    expect(validateCause(undefined).ok).toBe(false);
    expect(validateCause('dropped').ok).toBe(false);

    const result = addBacklogItem(db, { blockId: block.id }, NOON);

    expect(result.ok).toBe(false);
    expect(result.error).toBe('invalid_cause');
    expect(db.prepare('SELECT COUNT(*) AS n FROM events').get().n).toBe(1); // block_created only
    expect(readBacklog(db)).toEqual([]);
  });

  it('does not replay an entry event that never stated its cause', () => {
    const block = seedBlock(db);
    appendEvent(db, {
      at: NOON.toISOString(),
      day: PAST_DAY,
      type: 'block_missed',
      payload: {
        backlogId: 'no-cause',
        blockId: block.id,
        day: PAST_DAY,
        startMin: 240,
        endMin: 300,
        title: 'Deep work',
      },
    });

    const rebuilt = rebuildBacklog(db);

    expect(rebuilt.ok).toBe(true);
    expect(readBacklog(db)).toEqual([]);
    expect(rebuilt.value).toBe(0);
  });

  it('does not sweep a ran-but-unworked block, because it was started', () => {
    const block = seedBlock(db);
    startSession(db, block.id, new Date(2026, 11, 2, 9, 0, 0));
    stopSession(db, block.id, new Date(2026, 11, 2, 9, 0, 30));

    const swept = sweepMissedBacklog(db, PAST_DAY, NOON);

    expect(swept).toMatchObject({ entered: 0, existing: 0 });
    expect(readBacklog(db)).toEqual([]);
  });

  it('sweeps a future day to nothing, because nothing has ended', () => {
    seedBlock(db, { day: '2026-12-10' });

    const swept = sweepMissedBacklog(db, '2026-12-10', NOON);

    expect(swept).toMatchObject({ entered: 0, existing: 0 });
    expect(readBacklog(db)).toEqual([]);
  });
});

describe('the note', () => {
  it('trims, records one event and reads back', () => {
    const item = enterOne(db, seedBlock(db));

    const written = writeBacklogNote(
      db,
      item.id,
      { note: '  Ran over from the standup.  ' },
      NOON,
    );

    expect(written.ok).toBe(true);
    expect(written.item.note).toBe('Ran over from the standup.');
    expect(countEvents(db, 'backlog_note_written')).toBe(1);
    expect(eventPayloads(db, 'backlog_note_written')[0]).toMatchObject({
      backlogId: item.id,
      from: '',
      to: 'Ran over from the standup.',
    });
  });

  it('accepts a note exactly at the cap', () => {
    const item = enterOne(db, seedBlock(db));
    const exact = 'x'.repeat(MAX_BACKLOG_NOTE_LENGTH);

    const written = writeBacklogNote(db, item.id, { note: exact }, NOON);

    expect(written.ok).toBe(true);
    expect(written.item.note).toHaveLength(MAX_BACKLOG_NOTE_LENGTH);
  });

  it('refuses a note longer than the cap and writes nothing', () => {
    const item = enterOne(db, seedBlock(db));

    const written = writeBacklogNote(
      db,
      item.id,
      { note: 'x'.repeat(MAX_BACKLOG_NOTE_LENGTH + 1) },
      NOON,
    );

    expect(written.ok).toBe(false);
    expect(written.error).toBe('invalid_note');
    expect(written.status).toBeUndefined();
    expect(findBacklogItem(db, item.id).note).toBe('');
    expect(countEvents(db, 'backlog_note_written')).toBe(0);
  });

  it('refuses a note that is not a string, and a patch that sends none', () => {
    const item = enterOne(db, seedBlock(db));

    expect(writeBacklogNote(db, item.id, { note: 42 }, NOON).error).toBe('invalid_note');
    expect(writeBacklogNote(db, item.id, {}, NOON).error).toBe('invalid_patch');
    expect(validateNote(null).ok).toBe(false);
  });

  it('writes no event when the note did not change', () => {
    const item = enterOne(db, seedBlock(db));
    writeBacklogNote(db, item.id, { note: 'Same words.' }, NOON);

    writeBacklogNote(db, item.id, { note: 'Same words.' }, LATER);

    expect(countEvents(db, 'backlog_note_written')).toBe(1);
  });

  it('is still there after the item is rescheduled', () => {
    const item = enterOne(db, seedBlock(db));
    writeBacklogNote(db, item.id, { note: 'Waiting on the review.' }, NOON);

    const rescheduled = rescheduleBacklogItem(
      db,
      item.id,
      { day: TODAY, startMin: 600 },
      NOON,
    );

    expect(rescheduled.ok).toBe(true);
    expect(rescheduled.item.status).toBe('rescheduled');
    expect(rescheduled.item.note).toBe('Waiting on the review.');
    expect(findBacklogItem(db, item.id).note).toBe('Waiting on the review.');
  });
});

describe('reschedule', () => {
  it('creates the block and resolves the item in one transaction', () => {
    const item = enterOne(db, seedBlock(db));
    const createdBefore = countEvents(db, 'block_created');

    const result = rescheduleBacklogItem(db, item.id, { day: TODAY, startMin: 600 }, NOON);

    expect(result.ok).toBe(true);
    expect(result.block).toMatchObject({
      day: TODAY,
      startMin: 600,
      endMin: 660,
      title: 'Deep work',
      taskId: null,
      ideaId: null,
    });
    expect(result.item).toMatchObject({
      status: 'rescheduled',
      rescheduledBlockId: result.block.id,
      rescheduledDay: TODAY,
      resolvedAt: NOON.toISOString(),
    });
    expect(findBlock(db, result.block.id)).not.toBeNull();

    // Scheduling really creates a block: the day projection can rebuild it
    // from `block_created` alone.
    expect(countEvents(db, 'block_created')).toBe(createdBefore + 1);
    expect(eventPayloads(db, 'block_created').at(-1)).toMatchObject({
      blockId: result.block.id,
      day: TODAY,
      startMin: 600,
      endMin: 660,
      title: 'Deep work',
    });
    // …and the item leaving the queue is the same action, written in the same
    // transaction: both events share one instant, and replaying the log gives
    // one block and one resolved item.
    expect(countEvents(db, 'block_rescheduled')).toBe(1);
    expect(eventPayloads(db, 'block_rescheduled')[0]).toMatchObject({
      backlogId: item.id,
      blockId: item.blockId,
      newBlockId: result.block.id,
      cause: 'missed',
      day: TODAY,
      startMin: 600,
      endMin: 660,
      title: 'Deep work',
    });
    const times = db
      .prepare(
        "SELECT type, at FROM events WHERE type IN ('block_created', 'block_rescheduled') ORDER BY rowid",
      )
      .all()
      .map((row) => ({ type: String(row.type), at: String(row.at) }));
    expect(times.slice(-2)).toEqual([
      { type: 'block_created', at: NOON.toISOString() },
      { type: 'block_rescheduled', at: NOON.toISOString() },
    ]);

    expect(rebuildBacklog(db).ok).toBe(true);
    expect(rebuildDay(db, TODAY).ok).toBe(true);
    const blocks = db.prepare(
      'SELECT id, start_min, end_min, title FROM blocks WHERE day = ?',
    ).all(TODAY);
    expect(blocks).toEqual([
      { id: result.block.id, start_min: 600, end_min: 660, title: 'Deep work' },
    ]);
    expect(findBacklogItem(db, item.id)).toMatchObject({
      status: 'rescheduled',
      rescheduledBlockId: result.block.id,
    });
  });

  it('chooses the first free slot of the same length when no time is named', () => {
    const item = enterOne(db, seedBlock(db));

    const result = rescheduleBacklogItem(db, item.id, { day: TODAY }, NOON);

    expect(result.ok).toBe(true);
    // 12:00 is the first slot at or after the present moment, and it is free.
    expect(result.block.startMin).toBe(minutesSinceDayStart(NOON));
    expect(result.block.endMin).toBe(minutesSinceDayStart(NOON) + 60);
  });

  it('allows a reschedule onto the item’s own day', () => {
    const item = enterOne(db, seedBlock(db));

    const result = rescheduleBacklogItem(
      db,
      item.id,
      { day: PAST_DAY, startMin: 600 },
      NOON,
    );

    expect(result.ok).toBe(true);
    expect(result.block.day).toBe(PAST_DAY);
    // The old block stays as history; the new one is a second block on the day.
    expect(
      db.prepare('SELECT COUNT(*) AS n FROM blocks WHERE day = ?').get(PAST_DAY).n,
    ).toBe(2);
  });

  it('refuses a sealed day with the same failure a day write gives', () => {
    const item = enterOne(db, seedBlock(db));
    // The real seal, not a stand-in: ticket 06's helper writes day_sealed.
    const sealed = sealDay(db, PAST_DAY, NOON);
    expect(sealed.ok).toBe(true);

    const result = rescheduleBacklogItem(
      db,
      item.id,
      { day: PAST_DAY, startMin: 600 },
      NOON,
    );

    // The same object `createBlock` would answer with on this day.
    expect(result).toEqual(sealedDayFailure(PAST_DAY));
    expect(result.ok).toBe(false);
    expect(result.error).toBe('day_sealed');
    expect(result.status).toBe(409);
    expect(result.detail).toMatch(/2026-12-02/);
    expect(result.detail).toMatch(/sealed/i);
    expect(countEvents(db, 'block_rescheduled')).toBe(0);
    expect(findBacklogItem(db, item.id).status).toBe('open');
  });

  it('refuses when the day has no free slot of that length', () => {
    const item = enterOne(db, seedBlock(db));
    const filled = createBlock(
      db,
      { day: TODAY, startMin: 0, endMin: DAY_MINUTES, title: 'Full day' },
      NOON,
    );
    expect(filled.ok).toBe(true);

    const result = rescheduleBacklogItem(db, item.id, { day: TODAY }, NOON);

    expect(result.ok).toBe(false);
    expect(result.error).toBe('no_slot');
    expect(result.status).toBe(409);
    expect(countEvents(db, 'block_rescheduled')).toBe(0);
  });

  it('refuses a second verb on an item that is already resolved', () => {
    const item = enterOne(db, seedBlock(db));
    rescheduleBacklogItem(db, item.id, { day: TODAY, startMin: 600 }, NOON);

    const again = rescheduleBacklogItem(db, item.id, { day: TODAY, startMin: 700 }, NOON);

    expect(again.ok).toBe(false);
    expect(again.error).toBe('item_resolved');
    expect(again.status).toBe(409);
    expect(countEvents(db, 'block_rescheduled')).toBe(1);
  });

  it('validates the day and the chosen time', () => {
    const item = enterOne(db, seedBlock(db));

    expect(rescheduleBacklogItem(db, item.id, { day: '2026-02-30' }, NOON).error).toBe(
      'invalid_day',
    );
    expect(
      rescheduleBacklogItem(db, item.id, { day: TODAY, startMin: 1 }, NOON).error,
    ).toBe('invalid_range');
    expect(
      rescheduleBacklogItem(db, item.id, { day: TODAY, startMin: 705 }, NOON).ok,
    ).toBe(true);
  });

  it('reopens the same item, note and all, when the rescheduled block is missed', () => {
    const block = seedBlock(db);
    const item = enterOne(db, block);
    writeBacklogNote(db, item.id, { note: 'The review moved twice.' }, NOON);
    const rescheduled = rescheduleBacklogItem(
      db,
      item.id,
      { day: TODAY, startMin: 600 },
      NOON,
    );
    expect(rescheduled.ok).toBe(true);

    const swept = sweepMissedBacklog(db, TODAY, LATER);

    expect(swept).toMatchObject({ entered: 1, existing: 0 });
    const items = readBacklog(db);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: item.id,
      blockId: rescheduled.block.id,
      cause: 'missed',
      status: 'open',
      note: 'The review moved twice.',
      enteredAt: LATER.toISOString(),
      rescheduledBlockId: null,
    });
    expect(countEvents(db, 'block_missed')).toBe(2);
  });

  it('does not duplicate an item when a rescheduled block is missed and the old block is swept again', () => {
    const b1 = seedBlock(db);
    const seeded = sweepMissedBacklog(db, PAST_DAY, NOON);
    expect(seeded).toEqual({ ok: true, entered: 1, existing: 0 });
    const [item1] = readBacklog(db);
    expect(item1).toBeDefined();

    const rescheduled = rescheduleBacklogItem(
      db,
      item1.id,
      { day: PAST_DAY, startMin: 360 },
      NOON,
    );
    expect(rescheduled.ok).toBe(true);
    const b2 = rescheduled.block;

    expect(sweepMissedBacklog(db, PAST_DAY, NOON)).toMatchObject({ entered: 1 });
    expect(readBacklog(db)).toHaveLength(1);
    expect(readBacklog(db)[0]).toMatchObject({
      id: item1.id,
      blockId: b2.id,
      status: 'open',
    });

    // The original block is still missed in the projection; a second sweep
    // must recognise it as already tracked by the same item's history.
    expect(sweepMissedBacklog(db, PAST_DAY, NOON)).toMatchObject({
      entered: 0,
      existing: 2,
    });
    const items = readBacklog(db);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: item1.id, blockId: b2.id });
    expect(countEvents(db, 'block_missed')).toBe(2);

    expect(rebuildBacklog(db).ok).toBe(true);
    expect(readBacklog(db)).toHaveLength(1);
    expect(readBacklog(db)[0]).toMatchObject({ id: item1.id, blockId: b2.id });

    expect(sweepMissedBacklog(db, PAST_DAY, NOON)).toMatchObject({
      entered: 0,
      existing: 2,
    });
    expect(readBacklog(db)).toHaveLength(1);
    expect(readBacklog(db)[0]).toMatchObject({ id: item1.id, blockId: b2.id });
    expect(b1.id).not.toBe(b2.id);
  });

  it('answers null for an unknown item', () => {
    expect(rescheduleBacklogItem(db, 'nope', { day: TODAY }, NOON)).toBeNull();
  });
});

describe('do late', () => {
  it('completes the item, marks it late and leaves coverage alone', () => {
    const item = enterOne(db, seedBlock(db));

    const result = completeBacklogItemLate(db, item.id, NOON);

    expect(result.ok).toBe(true);
    expect(result.item).toMatchObject({
      status: 'done',
      late: true,
      resolvedAt: NOON.toISOString(),
      dropReason: null,
    });
    expect(countEvents(db, 'block_completed')).toBe(1);
    expect(eventPayloads(db, 'block_completed')[0]).toMatchObject({
      backlogId: item.id,
      blockId: item.blockId,
      late: true,
    });
    // The block was still missed: the item is done late, the minutes are not
    // invented.
    const day = readBacklogPayload(db, NOON);
    expect(day.items[0].status).toBe('done');
    expect(day.openCount).toBe(0);
  });

  it('refuses a second verb and an unknown item', () => {
    const item = enterOne(db, seedBlock(db));
    completeBacklogItemLate(db, item.id, NOON);

    expect(completeBacklogItemLate(db, item.id, NOON).error).toBe('item_resolved');
    expect(completeBacklogItemLate(db, 'nope', NOON)).toBeNull();
    expect(countEvents(db, 'block_completed')).toBe(1);
  });
});

describe('drop', () => {
  it('needs a reason', () => {
    const item = enterOne(db, seedBlock(db));

    expect(dropBacklogItem(db, item.id, {}, NOON).error).toBe('invalid_reason');
    expect(dropBacklogItem(db, item.id, { reason: '   ' }, NOON).error).toBe(
      'invalid_reason',
    );
    expect(
      dropBacklogItem(
        db,
        item.id,
        { reason: 'x'.repeat(MAX_DROP_REASON_LENGTH + 1) },
        NOON,
      ).error,
    ).toBe('invalid_reason');
    expect(validateDropReason(undefined).ok).toBe(false);

    expect(countEvents(db, 'block_dropped')).toBe(0);
    expect(findBacklogItem(db, item.id).status).toBe('open');
  });

  it('records the reason and resolves the item without deleting it', () => {
    const item = enterOne(db, seedBlock(db));

    const result = dropBacklogItem(
      db,
      item.id,
      { reason: '  Not worth an hour.  ' },
      NOON,
    );

    expect(result.ok).toBe(true);
    expect(result.item).toMatchObject({
      status: 'dropped',
      dropReason: 'Not worth an hour.',
      resolvedAt: NOON.toISOString(),
    });
    expect(findBacklogItem(db, item.id)).not.toBeNull();
    expect(countEvents(db, 'block_dropped')).toBe(1);
    expect(eventPayloads(db, 'block_dropped')[0]).toMatchObject({
      backlogId: item.id,
      blockId: item.blockId,
      reason: 'Not worth an hour.',
    });
  });

  it('refuses a second verb and an unknown item', () => {
    const item = enterOne(db, seedBlock(db));
    dropBacklogItem(db, item.id, { reason: 'Done with it.' }, NOON);

    expect(
      dropBacklogItem(db, item.id, { reason: 'Done with it.' }, NOON).error,
    ).toBe('item_resolved');
    expect(dropBacklogItem(db, 'nope', { reason: 'x' }, NOON)).toBeNull();
    expect(countEvents(db, 'block_dropped')).toBe(1);
  });
});

describe('readBacklogPayload', () => {
  it('counts open items and reports the oldest age in whole days', () => {
    const first = enterOne(
      db,
      seedBlock(db, { title: 'Oldest' }),
      new Date(NOON.getTime() - 3 * 86_400_000),
    );
    enterOne(db, seedBlock(db, { title: 'Newer', startMin: 330, endMin: 390 }));

    const payload = readBacklogPayload(db, NOON);

    expect(payload.openCount).toBe(2);
    expect(payload.oldestOpenAgeDays).toBe(3);
    expect(payload.items[0].id).toBe(first.id);
    expect(ageDays(first.enteredAt, NOON)).toBe(3);
    expect(ageDays(first.enteredAt, new Date(NOON.getTime() - 86_400_000))).toBe(2);
  });

  it('does not count resolved items in the open count', () => {
    const item = enterOne(db, seedBlock(db));
    dropBacklogItem(db, item.id, { reason: 'Not this week.' }, NOON);

    const payload = readBacklogPayload(db, NOON);

    expect(payload.items).toHaveLength(1);
    expect(payload.openCount).toBe(0);
    expect(payload.oldestOpenAgeDays).toBeNull();
  });
});

describe('rebuildBacklog', () => {
  it('restores every item from the log alone, notes and reasons included', () => {
    const a = seedBlock(db, { title: 'A', startMin: 240, endMin: 300 });
    const b = seedBlock(db, { title: 'B', startMin: 330, endMin: 390 });
    const c = seedBlock(db, { title: 'C', startMin: 420, endMin: 480 });
    const d = seedBlock(db, { title: 'D', startMin: 510, endMin: 570 });

    const rescheduledItem = enterOne(db, a);
    writeBacklogNote(db, rescheduledItem.id, { note: 'Waiting on review.' }, NOON);
    rescheduleBacklogItem(db, rescheduledItem.id, { day: TODAY, startMin: 600 }, NOON);

    const interrupted = enterInterruptedBlock(db, b.id, NOON).item;
    dropBacklogItem(db, interrupted.id, { reason: 'Not worth an hour.' }, NOON);

    const done = enterOne(db, c);
    completeBacklogItemLate(db, done.id, NOON);

    const open = enterOne(db, d);
    writeBacklogNote(db, open.id, { note: 'Still waiting.' }, NOON);

    const before = readBacklog(db);
    db.exec('DELETE FROM backlog_items');

    const rebuilt = rebuildBacklog(db);

    expect(rebuilt.ok).toBe(true);
    expect(rebuilt.value).toBeGreaterThanOrEqual(7);
    expect(readBacklog(db)).toEqual(before);
  });

  it('is empty and quiet when the log has no backlog events', () => {
    seedBlock(db);

    const rebuilt = rebuildBacklog(db);

    expect(rebuilt).toEqual({ ok: true, value: 0 });
    expect(readBacklog(db)).toEqual([]);
  });
});

describe('firstFreeSlot', () => {
  it('finds the first gap at or after the requested minute', () => {
    const blocks = [
      { startMin: 0, endMin: 60 },
      { startMin: 90, endMin: 120 },
    ];

    expect(firstFreeSlot(blocks, 30, 0)).toBe(60);
    expect(firstFreeSlot(blocks, 30, 60)).toBe(60);
    expect(firstFreeSlot(blocks, 45, 0)).toBe(120);
  });

  it('answers null when the day cannot hold the block', () => {
    expect(firstFreeSlot([], DAY_MINUTES + 15, 0)).toBeNull();
    expect(firstFreeSlot([{ startMin: 0, endMin: DAY_MINUTES }], 15, 0)).toBeNull();
    expect(firstFreeSlot([], 15, DAY_MINUTES)).toBeNull();
  });
});

describe('the backlog causes', () => {
  it('are exactly the two the ticket names', () => {
    expect([...BACKLOG_CAUSES]).toEqual(['missed', 'interrupted']);
    expect(validateCause('missed')).toEqual({ ok: true, value: 'missed' });
    expect(validateCause('interrupted')).toEqual({ ok: true, value: 'interrupted' });
  });
});

// ---------------------------------------------------------------------------
// The routes. The rules are exercised above; these prove the HTTP layer moves
// the same failures as the same statuses, and that entry is not client-named.

/** @type {Awaited<ReturnType<typeof startServer>> | undefined} */
let app;
/** @type {string | undefined} */
let dir;

async function boot() {
  dir = await mkdtemp(join(tmpdir(), 'ppd-backlog-'));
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

function request(url, body, method = 'POST') {
  return fetch(url, {
    method,
    headers:
      body === undefined ? {} : { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function seedHttpBlock(server, overrides = {}) {
  const response = await request(`${server.url}/api/blocks`, {
    day: '2020-01-02',
    startMin: 240,
    endMin: 300,
    title: 'Deep work',
    ...overrides,
  });
  expect(response.status).toBe(201);
  return response.json();
}

function dayKeyPlus(days) {
  const date = new Date();
  date.setDate(date.getDate() + days);
  return dayOf(date);
}

describe('the backlog routes', () => {
  it('answers an empty queue and sweeps a past day into it', async () => {
    const server = await boot();

    const empty = await fetch(`${server.url}/api/backlog`);
    expect(empty.status).toBe(200);
    await expect(empty.json()).resolves.toMatchObject({
      items: [],
      openCount: 0,
      oldestOpenAgeDays: null,
    });

    const block = await seedHttpBlock(server);
    const swept = await request(`${server.url}/api/day/2020-01-02/backlog`);
    expect(swept.status).toBe(200);
    const payload = await swept.json();
    expect(payload.swept).toMatchObject({ entered: 1, existing: 0 });
    expect(payload.openCount).toBe(1);
    expect(payload.items[0]).toMatchObject({
      blockId: block.id,
      cause: 'missed',
      status: 'open',
    });

    const again = await request(`${server.url}/api/day/2020-01-02/backlog`);
    await expect(again.json()).resolves.toMatchObject({
      swept: { entered: 0, existing: 1 },
      openCount: 1,
    });
  });

  it('takes a note and refuses one over the cap', async () => {
    const server = await boot();
    await seedHttpBlock(server);
    const swept = await (await request(`${server.url}/api/day/2020-01-02/backlog`)).json();
    const id = swept.items[0].id;

    const written = await request(`${server.url}/api/backlog/${id}`, { note: 'Why it slipped.' }, 'PATCH');
    expect(written.status).toBe(200);
    await expect(written.json()).resolves.toMatchObject({ note: 'Why it slipped.' });

    const long = await request(
      `${server.url}/api/backlog/${id}`,
      { note: 'x'.repeat(MAX_BACKLOG_NOTE_LENGTH + 1) },
      'PATCH',
    );
    expect(long.status).toBe(400);
    await expect(long.json()).resolves.toMatchObject({ error: 'invalid_note' });
  });

  it('reschedules, does late and drops over HTTP', async () => {
    const server = await boot();
    const block = await seedHttpBlock(server);
    await request(`${server.url}/api/day/2020-01-02/backlog`);
    const swept = await (await fetch(`${server.url}/api/backlog`)).json();
    const id = swept.items[0].id;

    const rescheduled = await request(`${server.url}/api/backlog/${id}/reschedule`, {
      day: dayKeyPlus(7),
    });
    expect(rescheduled.status).toBe(200);
    const rescheduledBody = await rescheduled.json();
    expect(rescheduledBody.item).toMatchObject({ status: 'rescheduled' });
    expect(rescheduledBody.block).toMatchObject({ taskId: null, ideaId: null });
    expect(rescheduledBody.item.rescheduledBlockId).toBe(rescheduledBody.block.id);

    const again = await request(`${server.url}/api/backlog/${id}/done`);
    expect(again.status).toBe(409);
    await expect(again.json()).resolves.toMatchObject({ error: 'item_resolved' });

    // The block the item was rescheduled to is a real day block now.
    const day = await (await fetch(`${server.url}/api/day/${rescheduledBody.block.day}`)).json();
    expect(day.blocks.some((entry) => entry.id === rescheduledBody.block.id)).toBe(true);

    expect(block.id).toBe(rescheduledBody.item.blockId);
  });

  it('does late and refuses a drop with no reason', async () => {
    const server = await boot();
    await seedHttpBlock(server);
    await request(`${server.url}/api/day/2020-01-02/backlog`);
    const swept = await (await fetch(`${server.url}/api/backlog`)).json();
    const id = swept.items[0].id;

    const dropped = await request(`${server.url}/api/backlog/${id}/drop`, {});
    expect(dropped.status).toBe(400);
    await expect(dropped.json()).resolves.toMatchObject({ error: 'invalid_reason' });

    const done = await request(`${server.url}/api/backlog/${id}/done`);
    expect(done.status).toBe(200);
    await expect(done.json()).resolves.toMatchObject({ status: 'done', late: true });
  });

  it('enter-interrupted is a route and the cause is the service’s, not the body’s', async () => {
    const server = await boot();
    const block = await seedHttpBlock(server);

    const entered = await request(`${server.url}/api/blocks/${block.id}/interrupt`);
    expect(entered.status).toBe(201);
    await expect(entered.json()).resolves.toMatchObject({
      item: { cause: 'interrupted', blockId: block.id },
    });

    const duplicate = await request(`${server.url}/api/blocks/${block.id}/interrupt`);
    expect(duplicate.status).toBe(409);
    await expect(duplicate.json()).resolves.toMatchObject({
      error: 'already_in_backlog',
    });
  });

  it('refuses a sealed day over HTTP with the day route’s failure', async () => {
    const server = await boot();
    await seedHttpBlock(server);
    await request(`${server.url}/api/day/2020-01-02/backlog`);
    const swept = await (await fetch(`${server.url}/api/backlog`)).json();
    const id = swept.items[0].id;

    // Seal the target through the real route and the real helper.
    const sealed = await request(`${server.url}/api/day/2020-01-05/seal`);
    expect(sealed.status).toBe(200);
    await expect(sealed.json()).resolves.toMatchObject({
      day: '2020-01-05',
      sealed: true,
    });

    const refused = await request(`${server.url}/api/backlog/${id}/reschedule`, {
      day: '2020-01-05',
    });
    expect(refused.status).toBe(409);
    const body = await refused.json();
    expect(body.error).toBe('day_sealed');
    expect(body.detail).toMatch(/2020-01-05 is sealed/);

    // The same status and sentence a block create on that day answers with.
    const create = await request(`${server.url}/api/blocks`, {
      day: '2020-01-05',
      startMin: 600,
      endMin: 660,
      title: 'Too late',
    });
    expect(create.status).toBe(409);
    await expect(create.json()).resolves.toMatchObject({
      error: 'day_sealed',
      detail: body.detail,
    });
  });

  it('has no route that lets a caller name an arbitrary cause', async () => {
    const server = await boot();
    const block = await seedHttpBlock(server);

    const response = await request(`${server.url}/api/backlog`, {
      blockId: block.id,
      cause: 'missed',
    });

    expect(response.status).toBe(405);
    await expect(response.json()).resolves.toMatchObject({ error: 'method_not_allowed' });
  });

  it('answers 404 for unknown items and refuses DELETE', async () => {
    const server = await boot();
    await seedHttpBlock(server);
    await request(`${server.url}/api/day/2020-01-02/backlog`);
    const swept = await (await fetch(`${server.url}/api/backlog`)).json();
    const id = swept.items[0].id;

    expect((await fetch(`${server.url}/api/backlog/nope`)).status).toBe(405);
    expect((await request(`${server.url}/api/backlog/nope`, { note: 'x' }, 'PATCH')).status).toBe(404);
    expect((await request(`${server.url}/api/backlog/nope/reschedule`, { day: dayKeyPlus(1) })).status).toBe(404);

    const removed = await fetch(`${server.url}/api/backlog/${id}`, { method: 'DELETE' });
    expect(removed.status).toBe(404);
    await expect(removed.json()).resolves.toMatchObject({ error: 'not_found' });
  });
});

describe('reconciling backlog items on block edit (#56)', () => {
  it('updates the single backlog item title and window without duplicating or orphaning', () => {
    const block = seedBlock(db, {
      day: TODAY,
      startMin: 975,
      endMin: 1005,
      title: 'Design review',
    });
    // Now is 20:00 on TODAY; 16:15-16:45 has already ended.
    const eightPm = new Date(2026, 11, 4, 20, 0, 0);
    expect(sweepMissedBacklog(db, TODAY, eightPm)).toMatchObject({ entered: 1 });
    const [initial] = readBacklog(db);
    writeBacklogNote(db, initial.id, { note: 'Wait for notes.' }, eightPm);

    const edited = updateBlock(
      db,
      block.id,
      { title: 'Design review v2', endMin: 1035 },
      new Date(2026, 11, 4, 20, 1, 0),
    );
    expect(edited?.ok).toBe(true);

    const afterEdit = readBacklog(db);
    expect(afterEdit).toHaveLength(1);
    expect(afterEdit[0]).toMatchObject({
      id: initial.id,
      blockId: block.id,
      title: 'Design review v2',
      startMin: 975,
      endMin: 1035,
      status: 'open',
      note: 'Wait for notes.',
    });

    // Re-sweeping the day never creates a duplicate row.
    expect(sweepMissedBacklog(db, TODAY, new Date(2026, 11, 4, 20, 2, 0))).toMatchObject({
      entered: 0,
      existing: 1,
    });
    expect(readBacklog(db)).toHaveLength(1);

    // Rebuilding from events preserves the exact reconciled item.
    expect(rebuildBacklog(db).ok).toBe(true);
    expect(readBacklog(db)).toEqual(afterEdit);
  });

  it('resolves an open missed item when edited into the future, and reopens it if missed again', () => {
    const block = seedBlock(db, {
      day: TODAY,
      startMin: 975,
      endMin: 1005,
      title: 'Design review',
    });
    const eightPm = new Date(2026, 11, 4, 20, 0, 0);
    expect(sweepMissedBacklog(db, TODAY, eightPm)).toMatchObject({ entered: 1 });
    const [initial] = readBacklog(db);
    writeBacklogNote(db, initial.id, { note: 'Keep this note.' }, eightPm);

    // Move forward to 21:00-22:00 today (in the future at 20:01).
    const movedForward = updateBlock(
      db,
      block.id,
      { title: 'Design review v2', startMin: 1260, endMin: 1320 },
      new Date(2026, 11, 4, 20, 1, 0),
    );
    expect(movedForward?.ok).toBe(true);

    const payload = readBacklogPayload(db, new Date(2026, 11, 4, 20, 1, 0));
    expect(payload.openCount).toBe(0);
    expect(payload.items).toHaveLength(1);
    expect(payload.items[0]).toMatchObject({
      id: initial.id,
      blockId: block.id,
      title: 'Design review v2',
      startMin: 1260,
      endMin: 1320,
      status: 'rescheduled',
      rescheduledBlockId: block.id,
      note: 'Keep this note.',
    });

    // Rebuilding before 22:00 keeps it resolved.
    expect(rebuildBacklog(db).ok).toBe(true);
    expect(readBacklog(db)).toMatchObject([
      { id: initial.id, status: 'rescheduled', title: 'Design review v2', note: 'Keep this note.' },
    ]);

    // After 22:05, if still unworked, sweeping reopens the SAME item cleanly.
    const lateSweep = sweepMissedBacklog(db, TODAY, new Date(2026, 11, 4, 22, 5, 0));
    expect(lateSweep).toMatchObject({ entered: 1, existing: 0 });
    const reopened = readBacklog(db);
    expect(reopened).toHaveLength(1);
    expect(reopened[0]).toMatchObject({
      id: initial.id,
      blockId: block.id,
      title: 'Design review v2',
      status: 'open',
      rescheduledBlockId: null,
      note: 'Keep this note.',
    });

    expect(rebuildBacklog(db).ok).toBe(true);
    expect(readBacklog(db)).toEqual(reopened);
  });

  it('resolves an open missed item when moved to a future day via week move', () => {
    const block = seedBlock(db, {
      day: TODAY,
      startMin: 975,
      endMin: 1005,
      title: 'Design review',
    });
    const eightPm = new Date(2026, 11, 4, 20, 0, 0);
    expect(sweepMissedBacklog(db, TODAY, eightPm)).toMatchObject({ entered: 1 });

    const moved = moveBlockToDay(
      db,
      block.id,
      { day: '2026-12-05' },
      new Date(2026, 11, 4, 20, 1, 0),
    );
    expect(moved?.ok).toBe(true);

    const payload = readBacklogPayload(db, new Date(2026, 11, 4, 20, 1, 0));
    expect(payload.openCount).toBe(0);
    expect(payload.items).toHaveLength(1);
    expect(payload.items[0]).toMatchObject({
      blockId: block.id,
      day: '2026-12-05',
      status: 'rescheduled',
      rescheduledDay: '2026-12-05',
    });

    expect(rebuildBacklog(db).ok).toBe(true);
    expect(readBacklog(db)).toHaveLength(1);
    expect(readBacklog(db)[0]).toMatchObject({
      blockId: block.id,
      day: '2026-12-05',
      status: 'rescheduled',
    });
  });
});
