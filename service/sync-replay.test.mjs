import { describe, expect, it } from 'vitest';
import { checkboxKey } from '../src/markdown.ts';
import { rebuildBacklog } from './backlog.mjs';
import { rebuildDay } from './blocks.mjs';
import { closeDb, openDb } from './db.mjs';
import { rebuildHabits } from './habits.mjs';
import { rebuildIdeas } from './ideas.mjs';
import { readDayLog } from './log.mjs';
import { createNote, readNoteById, writeCheck, writeCheckById, writeNote } from './notes.mjs';
import { isDayMarkedOff } from './off-day-state.mjs';
import { findAutoClosedSessions, rebuildSessions } from './sessions.mjs';
import { rebuildUrgentQueue } from './urgent-queue.mjs';

const DAY = '2026-12-22';

function freshDb() {
  return openDb(':memory:');
}

function insertRaw(db, rows) {
  const stmt = db.prepare(
    'INSERT INTO events (id, at, day, type, payload, hlc) VALUES (?, ?, ?, ?, ?, ?)',
  );
  for (const row of rows) {
    stmt.run(
      row.id,
      row.at,
      row.day ?? DAY,
      row.type,
      JSON.stringify(row.payload),
      row.hlc ?? null,
    );
  }
}

describe('multi-device deterministic replay (ADR 0010)', () => {
  it('breaks same-timestamp ties by event id, never rowid, across blocks and off-day state', () => {
    const events = [
      {
        id: '01900000-0000-7000-8000-000000000001',
        at: '2026-12-22T09:00:00.000Z',
        type: 'block_created',
        payload: { blockId: 'b1', day: DAY, startMin: 540, endMin: 600, title: 'Initial' },
      },
      {
        id: '01900000-0000-7000-8000-000000000002',
        at: '2026-12-22T09:05:00.000Z',
        type: 'block_renamed',
        payload: { blockId: 'b1', from: 'Initial', to: 'Alpha' },
      },
      {
        id: '01900000-0000-7000-8000-000000000003',
        at: '2026-12-22T09:05:00.000Z',
        type: 'block_renamed',
        payload: { blockId: 'b1', from: 'Initial', to: 'Beta' },
      },
      {
        id: '01900000-0000-7000-8000-000000000010',
        at: '2026-12-22T09:10:00.000Z',
        type: 'day_marked_off',
        payload: { day: DAY },
      },
      {
        id: '01900000-0000-7000-8000-000000000011',
        at: '2026-12-22T09:10:00.000Z',
        type: 'day_unmarked_off',
        payload: { day: DAY },
      },
    ];

    const forward = freshDb();
    const reverse = freshDb();
    try {
      insertRaw(forward, events);
      insertRaw(reverse, [...events].reverse());

      rebuildDay(forward, DAY);
      rebuildDay(reverse, DAY);

      const blockF = forward.prepare('SELECT id, title FROM blocks').all();
      const blockR = reverse.prepare('SELECT id, title FROM blocks').all();
      expect(blockF).toEqual([{ id: 'b1', title: 'Beta' }]);
      expect(blockR).toEqual(blockF);

      expect(isDayMarkedOff(forward, DAY)).toBe(false);
      expect(isDayMarkedOff(reverse, DAY)).toBe(false);
    } finally {
      closeDb(forward);
      closeDb(reverse);
    }
  });

  it('orders by HLC ahead of wall clock so causally newer skewed edits win', () => {
    const db = freshDb();
    try {
      insertRaw(db, [
        {
          id: '01900000-0000-7000-8000-000000000001',
          at: '2026-12-22T09:00:00.000Z',
          type: 'block_created',
          payload: { blockId: 'b1', day: DAY, startMin: 540, endMin: 600, title: 'Base' },
          hlc: '2026-12-22T09:00:00.000Z-000000-dev-a',
        },
        {
          id: '01900000-0000-7000-8000-000000000002',
          at: '2026-12-22T09:05:00.000Z', // fast wall clock
          type: 'block_renamed',
          payload: { blockId: 'b1', from: 'Base', to: 'Skewed older' },
          hlc: '2026-12-22T09:05:00.000Z-000000-dev-a',
        },
        {
          id: '01900000-0000-7000-8000-000000000003',
          at: '2026-12-22T09:01:00.000Z', // slow wall clock, causally newer HLC
          type: 'block_renamed',
          payload: { blockId: 'b1', from: 'Skewed older', to: 'Causal reply' },
          hlc: '2026-12-22T09:05:00.000Z-000001-dev-b',
        },
      ]);

      rebuildDay(db, DAY);
      expect(db.prepare('SELECT title FROM blocks WHERE id = ?').get('b1')).toEqual({
        title: 'Causal reply',
      });
    } finally {
      closeDb(db);
    }
  });

  it('preserves all worked minutes for overlapping completed sessions in either order', () => {
    const events = [
      {
        id: '01900000-0000-7000-8000-000000000001',
        at: '2026-12-22T09:00:00.000Z',
        type: 'session_started',
        payload: { sessionId: 's1', blockId: 'b1', startedAt: '2026-12-22T09:00:00.000Z' },
      },
      {
        id: '01900000-0000-7000-8000-000000000002',
        at: '2026-12-22T09:05:00.000Z',
        type: 'session_started',
        payload: { sessionId: 's2', blockId: 'b2', startedAt: '2026-12-22T09:05:00.000Z' },
      },
      {
        id: '01900000-0000-7000-8000-000000000003',
        at: '2026-12-22T09:30:00.000Z',
        type: 'session_stopped',
        payload: {
          sessionId: 's2',
          blockId: 'b2',
          stoppedAt: '2026-12-22T09:30:00.000Z',
          durationMinutes: 25,
        },
      },
      {
        id: '01900000-0000-7000-8000-000000000004',
        at: '2026-12-22T10:00:00.000Z',
        type: 'session_stopped',
        payload: {
          sessionId: 's1',
          blockId: 'b1',
          stoppedAt: '2026-12-22T10:00:00.000Z',
          durationMinutes: 60,
        },
      },
    ];

    const a = freshDb();
    const b = freshDb();
    try {
      insertRaw(a, events);
      insertRaw(b, [...events].reverse());

      rebuildSessions(a);
      rebuildSessions(b);

      const expected = [
        {
          id: 's1',
          block_id: 'b1',
          day: DAY,
          started_at: '2026-12-22T09:00:00.000Z',
          stopped_at: '2026-12-22T10:00:00.000Z',
        },
        {
          id: 's2',
          block_id: 'b2',
          day: DAY,
          started_at: '2026-12-22T09:05:00.000Z',
          stopped_at: '2026-12-22T09:30:00.000Z',
        },
      ];
      expect(a.prepare('SELECT id, block_id, day, started_at, stopped_at FROM sessions ORDER BY id').all()).toEqual(expected);
      expect(b.prepare('SELECT id, block_id, day, started_at, stopped_at FROM sessions ORDER BY id').all()).toEqual(expected);
      expect(findAutoClosedSessions(a)).toEqual([]);
    } finally {
      closeDb(a);
      closeDb(b);
    }
  });

  it('keeps the latest of two genuinely open sessions active and auto-closes the earlier with a log notice', () => {
    const db = freshDb();
    try {
      insertRaw(db, [
        {
          id: '01900000-0000-7000-8000-000000000001',
          at: '2026-12-22T08:00:00.000Z',
          type: 'block_created',
          payload: { blockId: 'b1', day: DAY, startMin: 480, endMin: 540, title: 'Morning plan' },
        },
        {
          id: '01900000-0000-7000-8000-000000000002',
          at: '2026-12-22T08:00:00.000Z',
          type: 'block_created',
          payload: { blockId: 'b2', day: DAY, startMin: 540, endMin: 600, title: 'Phone task' },
        },
        {
          id: '01900000-0000-7000-8000-000000000003',
          at: '2026-12-22T09:00:00.000Z',
          type: 'session_started',
          payload: { sessionId: 's1', blockId: 'b1', startedAt: '2026-12-22T09:00:00.000Z' },
        },
        {
          id: '01900000-0000-7000-8000-000000000004',
          at: '2026-12-22T09:15:00.000Z',
          type: 'session_started',
          payload: { sessionId: 's2', blockId: 'b2', startedAt: '2026-12-22T09:15:00.000Z' },
        },
      ]);

      rebuildDay(db, DAY);
      const result = rebuildSessions(db);
      expect(result.ok).toBe(true);

      const rows = db
        .prepare('SELECT id, block_id, started_at, stopped_at FROM sessions ORDER BY id')
        .all();
      expect(rows).toEqual([
        {
          id: 's1',
          block_id: 'b1',
          started_at: '2026-12-22T09:00:00.000Z',
          stopped_at: '2026-12-22T09:15:00.000Z',
        },
        {
          id: 's2',
          block_id: 'b2',
          started_at: '2026-12-22T09:15:00.000Z',
          stopped_at: null,
        },
      ]);

      const log = readDayLog(db, DAY, new Date('2026-12-22T12:00:00.000Z'));
      const notice = log.entries.find((entry) => entry.type === 'session_auto_closed');
      expect(notice).toBeDefined();
      expect(notice?.sentence).toMatch(/auto-closed/i);
      expect(notice?.sentence).toMatch(/Morning plan/);
    } finally {
      closeDb(db);
    }
  });

  it('resolves duplicate offline backlog and urgent-queue collisions deterministically', () => {
    const db = freshDb();
    try {
      insertRaw(db, [
        {
          id: '01900000-0000-7000-8000-000000000001',
          at: '2026-12-22T10:00:00.000Z',
          type: 'block_missed',
          payload: {
            backlogId: 'bl-win',
            blockId: 'b1',
            cause: 'missed',
            day: DAY,
            startMin: 540,
            endMin: 600,
            title: 'Missed block',
          },
        },
        {
          id: '01900000-0000-7000-8000-000000000002',
          at: '2026-12-22T10:00:00.000Z',
          type: 'block_missed',
          payload: {
            backlogId: 'bl-lose',
            blockId: 'b1',
            cause: 'missed',
            day: DAY,
            startMin: 540,
            endMin: 600,
            title: 'Missed block',
          },
        },
        {
          id: '01900000-0000-7000-8000-000000000003',
          at: '2026-12-22T10:05:00.000Z',
          type: 'backlog_note_written',
          payload: { backlogId: 'bl-lose', blockId: 'b1', from: '', to: 'From device B' },
        },
        {
          id: '01900000-0000-7000-8000-000000000010',
          at: '2026-12-22T10:00:00.000Z',
          type: 'urgent_queued',
          payload: { queueId: 'uq-win', sessionId: 's1', blockId: 'u1', day: DAY, title: 'Urgent' },
        },
        {
          id: '01900000-0000-7000-8000-000000000011',
          at: '2026-12-22T10:00:00.000Z',
          type: 'urgent_queued',
          payload: { queueId: 'uq-lose', sessionId: 's1', blockId: 'u1', day: DAY, title: 'Urgent' },
        },
        {
          id: '01900000-0000-7000-8000-000000000012',
          at: '2026-12-22T10:10:00.000Z',
          type: 'urgent_started',
          payload: { queueId: 'uq-lose', blockId: 'u1', title: 'Urgent', started: true, reason: null },
        },
      ]);

      rebuildBacklog(db);
      rebuildUrgentQueue(db);

      expect(db.prepare('SELECT id, note FROM backlog_items').all()).toEqual([
        { id: 'bl-win', note: 'From device B' },
      ]);
      expect(db.prepare('SELECT id, consumed_at FROM urgent_queue').all()).toEqual([
        { id: 'uq-win', consumed_at: '2026-12-22T10:10:00.000Z' },
      ]);
    } finally {
      closeDb(db);
    }
  });

  it('appends ideas missing from a winning idea_reordered snapshot sorted by (created_at, id)', () => {
    const db = freshDb();
    try {
      insertRaw(db, [
        {
          id: '01900000-0000-7000-8000-000000000001',
          at: '2026-12-22T09:00:00.000Z',
          type: 'idea_created',
          payload: { ideaId: 'i1', title: 'One', body: '' },
        },
        {
          id: '01900000-0000-7000-8000-000000000002',
          at: '2026-12-22T09:01:00.000Z',
          type: 'idea_created',
          payload: { ideaId: 'i2', title: 'Two', body: '' },
        },
        {
          id: '01900000-0000-7000-8000-000000000003',
          at: '2026-12-22T09:02:00.000Z',
          type: 'idea_created',
          payload: { ideaId: 'i-b', title: 'Late B', body: '' },
        },
        {
          id: '01900000-0000-7000-8000-000000000004',
          at: '2026-12-22T09:02:00.000Z',
          type: 'idea_created',
          payload: { ideaId: 'i-a', title: 'Late A', body: '' },
        },
        {
          id: '01900000-0000-7000-8000-000000000005',
          at: '2026-12-22T09:05:00.000Z',
          type: 'idea_reordered',
          payload: { order: ['i2', 'i1'] },
        },
      ]);

      rebuildIdeas(db);
      expect(db.prepare('SELECT id, q_order FROM ideas ORDER BY q_order, id').all()).toEqual([
        { id: 'i2', q_order: 0 },
        { id: 'i1', q_order: 1 },
        { id: 'i-a', q_order: 2 },
        { id: 'i-b', q_order: 3 },
      ]);
    } finally {
      closeDb(db);
    }
  });

  it('accepts offline events targeting a sealed day and flags them in the Activity Log', () => {
    const db = freshDb();
    try {
      insertRaw(db, [
        {
          id: '01900000-0000-7000-8000-000000000001',
          at: '2026-12-22T09:00:00.000Z',
          type: 'habit_created',
          payload: { habitId: 'h1', title: 'Walk', order: 0 },
        },
        {
          id: '01900000-0000-7000-8000-000000000002',
          at: '2026-12-22T23:59:59.000Z',
          type: 'day_sealed',
          payload: { day: DAY },
        },
        {
          id: '01900000-0000-7000-8000-000000000003',
          at: '2026-12-23T00:02:00.000Z',
          type: 'habit_ticked',
          payload: { habitId: 'h1', day: DAY },
        },
      ]);

      rebuildHabits(db);
      expect(db.prepare('SELECT habit_id, day FROM habit_ticks').all()).toEqual([
        { habit_id: 'h1', day: DAY },
      ]);

      const log = readDayLog(db, DAY, new Date('2026-12-23T01:00:00.000Z'));
      const tick = log.entries.find((entry) => entry.type === 'habit_ticked');
      expect(tick).toBeDefined();
      expect(tick?.postSeal).toBe(true);
      expect(tick?.sentence).toMatch(/after.*seal/i);
    } finally {
      closeDb(db);
    }
  });

  it('does not falsely flag same-millisecond HLC events as postSeal against a legacy day_sealed without hlc', () => {
    const db = freshDb();
    try {
      insertRaw(db, [
        {
          id: '01900000-0000-7000-8000-000000000001',
          at: '2026-12-22T09:00:00.000Z',
          type: 'habit_created',
          payload: { habitId: 'h1', title: 'Read', order: 0 },
          hlc: null,
        },
        {
          id: '01900000-0000-7000-8000-000000000002',
          at: '2026-12-22T23:59:59.000Z',
          type: 'day_sealed',
          payload: { day: DAY },
          hlc: null,
        },
        {
          id: '01900000-0000-7000-8000-000000000003',
          at: '2026-12-22T23:59:59.000Z',
          type: 'habit_ticked',
          payload: { habitId: 'h1', day: DAY },
          hlc: '2026-12-22T23:59:59.000Z-000000-dev-a',
        },
        {
          id: '01900000-0000-7000-8000-000000000004',
          at: '2026-12-23T00:00:00.000Z',
          type: 'habit_unticked',
          payload: { habitId: 'h1', day: DAY },
          hlc: '2026-12-23T00:00:00.000Z-000000-dev-a',
        },
      ]);

      rebuildHabits(db);
      const log = readDayLog(db, DAY, new Date('2026-12-23T01:00:00.000Z'));
      const sameMs = log.entries.find((entry) => entry.id === '01900000-0000-7000-8000-000000000003');
      const afterSeal = log.entries.find((entry) => entry.id === '01900000-0000-7000-8000-000000000004');
      expect(sameMs?.postSeal).toBeUndefined();
      expect(afterSeal?.postSeal).toBe(true);
    } finally {
      closeDb(db);
    }
  });

  it('preserves HLC ordering and annotation superseding order when autoClosed notices exist', () => {
    const db = freshDb();
    try {
      insertRaw(db, [
        {
          id: '01900000-0000-7000-8000-000000000001',
          at: '2026-12-22T08:00:00.000Z',
          type: 'block_created',
          payload: { blockId: 'b1', day: DAY, startMin: 480, endMin: 540, title: 'Block A' },
          hlc: '2026-12-22T08:00:00.000Z-000000-dev-a',
        },
        {
          id: '01900000-0000-7000-8000-000000000002',
          at: '2026-12-22T08:00:00.000Z',
          type: 'block_created',
          payload: { blockId: 'b2', day: DAY, startMin: 540, endMin: 600, title: 'Block B' },
          hlc: '2026-12-22T08:00:00.000Z-000001-dev-a',
        },
        {
          id: '01900000-0000-7000-8000-000000000003',
          at: '2026-12-22T09:00:00.000Z',
          type: 'session_started',
          payload: { sessionId: 's1', blockId: 'b1', startedAt: '2026-12-22T09:00:00.000Z' },
          hlc: '2026-12-22T09:00:00.000Z-000000-dev-a',
        },
        {
          id: '01900000-0000-7000-8000-000000000004',
          at: '2026-12-22T09:15:00.000Z',
          type: 'session_started',
          payload: { sessionId: 's2', blockId: 'b2', startedAt: '2026-12-22T09:15:00.000Z' },
          hlc: '2026-12-22T09:15:00.000Z-000000-dev-b',
        },
        // Causally older annotation with a FASTER wall clock (09:20)
        {
          id: '01900000-0000-7000-8000-000000000005',
          at: '2026-12-22T09:20:00.000Z',
          type: 'event_annotated',
          payload: { eventId: '01900000-0000-7000-8000-000000000001', text: 'Earlier causal note' },
          hlc: '2026-12-22T09:16:00.000Z-000000-dev-a',
        },
        // Causally newer annotation with a SLOWER wall clock (09:17)
        {
          id: '01900000-0000-7000-8000-000000000006',
          at: '2026-12-22T09:17:00.000Z',
          type: 'event_annotated',
          payload: { eventId: '01900000-0000-7000-8000-000000000001', text: 'Latest causal note' },
          hlc: '2026-12-22T09:20:00.000Z-000001-dev-b',
        },
      ]);

      rebuildDay(db, DAY);
      rebuildSessions(db);
      const log = readDayLog(db, DAY, new Date('2026-12-22T12:00:00.000Z'));
      expect(log.entries.some((entry) => entry.type === 'session_auto_closed')).toBe(true);

      const blockEntry = log.entries.find((entry) => entry.id === '01900000-0000-7000-8000-000000000001');
      expect(blockEntry?.annotation?.text).toBe('Latest causal note');

      const earlierIdx = log.entries.findIndex((entry) => entry.id === '01900000-0000-7000-8000-000000000005');
      const newerIdx = log.entries.findIndex((entry) => entry.id === '01900000-0000-7000-8000-000000000006');
      expect(earlierIdx).toBeGreaterThan(-1);
      expect(newerIdx).toBeGreaterThan(earlierIdx);
    } finally {
      closeDb(db);
    }
  });

  it('folds real checkbox toggles into note Markdown via note_written with baseUpdatedAt', () => {
    const db = freshDb();
    try {
      const created = createNote(
        db,
        DAY,
        { title: 'Checklist', markdown: '- [ ] write the ticket\n- [ ] ship it' },
        new Date('2026-12-22T09:00:00.000Z'),
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const key = checkboxKey('write the ticket', 0);
      const ticked = writeCheckById(
        db,
        created.note.id,
        { key, checked: true },
        new Date('2026-12-22T09:01:00.000Z'),
      );
      expect(ticked.ok).toBe(true);
      if (!ticked.ok) return;

      expect(ticked.note.markdown).toBe('- [x] write the ticket\n- [ ] ship it');
      expect(ticked.note.checks).toEqual({});
      expect(db.prepare('SELECT COUNT(*) AS n FROM note_checks').get().n).toBe(0);

      const noteEvents = db
        .prepare("SELECT type, payload FROM events WHERE type = 'note_written'")
        .all();
      expect(noteEvents).toHaveLength(1);
      const payload = JSON.parse(String(noteEvents[0].payload));
      expect(payload.markdown).toBe('- [x] write the ticket\n- [ ] ship it');
      expect(payload.baseUpdatedAt).toBe(created.note.updatedAt);

      // Legacy day-keyed route also folds real checkbox toggles
      const unticked = writeCheck(
        db,
        DAY,
        { key, checked: false },
        new Date('2026-12-22T09:02:00.000Z'),
      );
      expect(unticked.ok).toBe(true);
      expect(readNoteById(db, created.note.id)?.markdown).toBe(
        '- [ ] write the ticket\n- [ ] ship it',
      );
      expect(writeNote).toBeTypeOf('function');
    } finally {
      closeDb(db);
    }
  });
});
