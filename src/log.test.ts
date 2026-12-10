import { describe, expect, it } from 'vitest';
import type { LogEntry } from './api';
import { MAX_ANNOTATION_LENGTH, filterLog, hourGroups } from './log';

/**
 * The Log's reading rules, without a DOM: grouping by the hour a fact happened
 * in, and the three filters. The drawer is a view over these answers.
 */

function entry(overrides: Partial<LogEntry> & Pick<LogEntry, 'id' | 'at' | 'type' | 'timeLabel' | 'sentence'>): LogEntry {
  return {
    day: '2026-12-04',
    kind: overrides.type === 'event_annotated' ? 'annotation' : 'system',
    afterMidnight: false,
    outOfDay: false,
    subject: null,
    annotation: null,
    target: null,
    ...overrides,
  };
}

const blockSubject = { kind: 'block' as const, label: 'Deep work' };
const habitSubject = { kind: 'habit' as const, label: 'Read 20 pages' };

/** A day in the order the service reads it: `at`, then insertion order. */
const day: LogEntry[] = [
  entry({
    id: 'b1',
    at: '2026-12-04T09:00:00.000Z',
    type: 'block_created',
    timeLabel: '09:00',
    sentence: 'Created "Deep work", 09:00–10:00',
    subject: blockSubject,
  }),
  entry({
    id: 's1',
    at: '2026-12-04T09:20:00.000Z',
    type: 'session_started',
    timeLabel: '09:20',
    sentence: 'Started "Deep work"',
    subject: blockSubject,
  }),
  entry({
    id: 's2',
    at: '2026-12-04T09:35:00.000Z',
    type: 'session_stopped',
    timeLabel: '09:35',
    sentence: 'Stopped "Deep work" after 15m',
    subject: blockSubject,
  }),
  entry({
    id: 'h1',
    at: '2026-12-04T10:15:00.000Z',
    type: 'habit_ticked',
    timeLabel: '10:15',
    sentence: 'Ticked "Read 20 pages"',
    subject: habitSubject,
  }),
  entry({
    id: 'n1',
    at: '2026-12-04T10:40:00.000Z',
    type: 'note_written',
    timeLabel: '10:40',
    sentence: "Wrote the day's note (12 words)",
  }),
  entry({
    id: 'a1',
    at: '2026-12-04T10:45:00.000Z',
    type: 'event_annotated',
    timeLabel: '10:45',
    sentence: 'The loop was tight',
    target: { id: 's1', timeLabel: '09:20', sentence: 'Started "Deep work"' },
  }),
  entry({
    id: 'a2',
    at: '2026-12-04T10:50:00.000Z',
    type: 'event_annotated',
    timeLabel: '10:50',
    sentence: 'Note to self',
    target: { id: 'n1', timeLabel: '10:40', sentence: "Wrote the day's note (12 words)" },
  }),
  entry({
    id: 'i1',
    at: '2026-12-04T11:00:00.000Z',
    type: 'idea_created',
    timeLabel: '11:00',
    sentence: 'Added the idea "Ship it"',
  }),
];

describe('hourGroups', () => {
  it('groups by the hour, newest hour first, and newest row first in each hour', () => {
    const groups = hourGroups(day);

    expect(groups.map((group) => group.label)).toEqual(['11:00', '10:00', '09:00']);
    expect(groups[0]!.entries.map((row) => row.id)).toEqual(['i1']);
    expect(groups[1]!.entries.map((row) => row.id)).toEqual(['a2', 'a1', 'n1', 'h1']);
    expect(groups[2]!.entries.map((row) => row.id)).toEqual(['s2', 's1', 'b1']);
  });

  it('does not trust the input order', () => {
    const shuffled = [day[3]!, day[0]!, day[7]!, day[2]!];
    expect(hourGroups(shuffled).map((group) => group.label)).toEqual(['11:00', '10:00', '09:00']);
  });

  it('keeps the later write first when two facts share an instant', () => {
    const at = '2026-12-04T12:00:00.000Z';
    const first = entry({ id: 'x1', at, type: 'block_created', timeLabel: '12:00', sentence: 'First' });
    const second = entry({ id: 'x2', at, type: 'block_created', timeLabel: '12:00', sentence: 'Second' });

    expect(hourGroups([first, second])[0]!.entries.map((row) => row.id)).toEqual(['x2', 'x1']);
  });

  it("keeps an after-midnight row in the hour the day's clock gives it", () => {
    const afterMidnight = entry({
      id: 'x1',
      at: '2026-12-05T00:12:00.000Z',
      type: 'session_stopped',
      timeLabel: '00:12',
      afterMidnight: true,
      sentence: 'Stopped "Deep work" after 22m',
      subject: blockSubject,
    });

    // Newest-first by the day's clock, not by the calendar instant: `00:00`
    // is the day's first hour and reads last in a reversed list, not above
    // the evening it followed.
    expect(hourGroups([...day, afterMidnight]).map((group) => group.label)).toEqual([
      '11:00',
      '10:00',
      '09:00',
      '00:00',
    ]);
  });

  it('keeps a row written on another day under its own dated label', () => {
    const writtenLater = entry({
      id: 'x1',
      at: '2026-12-06T20:00:00.000Z',
      type: 'event_annotated',
      timeLabel: '6 Dec 20:00',
      outOfDay: true,
      sentence: 'Worth repeating',
      target: { id: 'b1', timeLabel: '09:00', sentence: 'Created "Deep work"' },
    });

    const groups = hourGroups([...day, writtenLater]);
    expect(groups[0]!.label).toBe('6 Dec 20:00');
    expect(groups[0]!.entries.map((row) => row.id)).toEqual(['x1']);
  });

  it('reads an empty day as no groups rather than an error', () => {
    expect(hourGroups([])).toEqual([]);
  });
});

describe('the annotation line', () => {
  it('is one line of at most 280 characters, the same cap the service enforces', () => {
    expect(MAX_ANNOTATION_LENGTH).toBe(280);
  });
});

describe('filterLog', () => {
  it('shows the whole day under All and hides nothing', () => {
    const { visible, hidden } = filterLog(day, 'all');
    expect(visible).toHaveLength(8);
    expect(hidden).toBe(0);
  });

  it('shows sessions, and a note about a session answers for it', () => {
    const { visible, hidden } = filterLog(day, 'sessions');
    // Two session facts and the annotation that explains one of them. The
    // annotation stays its own row; it is not folded into its target.
    expect(visible.map((row) => row.id)).toEqual(['s1', 's2', 'a1']);
    expect(hidden).toBe(5);
  });

  it('shows Blocks and counts every hidden row', () => {
    const { visible, hidden } = filterLog(day, 'blocks');
    expect(visible.map((row) => row.id)).toEqual(['b1']);
    expect(hidden).toBe(7);
  });

  it('shows Habits and counts every hidden row', () => {
    const { visible, hidden } = filterLog(day, 'habits');
    expect(visible.map((row) => row.id)).toEqual(['h1']);
    expect(hidden).toBe(7);
  });

  it('hides a row that belongs to none of the three under each named filter', () => {
    // The note, the annotation about the note, the idea: no Block or Habit.
    for (const filter of ['sessions', 'blocks', 'habits'] as const) {
      const hiddenIds = filterLog(day, filter).visible.map((row) => row.id);
      expect(hiddenIds).not.toContain('n1');
      expect(hiddenIds).not.toContain('a2');
      expect(hiddenIds).not.toContain('i1');
    }
  });

  it('keeps every row in the record, whatever the filter hides', () => {
    for (const filter of ['sessions', 'blocks', 'habits'] as const) {
      const { visible, hidden } = filterLog(day, filter);
      expect(visible.length + hidden).toBe(day.length);
    }
  });
});
