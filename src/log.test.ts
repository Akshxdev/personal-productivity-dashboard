import { describe, expect, it } from 'vitest';
import type { LogEntry } from './api';
import {
  LOG_PAGE_SIZE,
  LOG_PAGE_STEP,
  MAX_ANNOTATION_LENGTH,
  filterLog,
  filterGroupOf,
  hourGroups,
  newAnnotationId,
  sliceHourGroups,
} from './log';
import { MAX_ANNOTATION_LENGTH as SERVICE_MAX_ANNOTATION_LENGTH } from '../service/log.mjs';

/**
 * The Log's reading rules, without a DOM: grouping by the hour a fact happened
 * in, and the three filters. The drawer is a view over these answers.
 *
 * Every instant here is built on the machine's own clock (`local`), because the
 * service labels a row with the wall time of the machine that wrote it; an
 * ISO string with a `Z` would make these assertions depend on the time zone the
 * suite happens to run in.
 */

/** The instant `hours:minutes` on 4 December 2026, on this machine's clock. */
function local(hours: number, minutes = 0, dayOffset = 0): string {
  return new Date(2026, 11, 4 + dayOffset, hours, minutes, 0, 0).toISOString();
}

/** The wall-clock label the service would print for that instant. */
function clock(hours: number, minutes = 0): string {
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

function entry(
  overrides: Partial<LogEntry> & Pick<LogEntry, 'id' | 'at' | 'type' | 'timeLabel' | 'sentence'>,
): LogEntry {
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
    at: local(9, 0),
    type: 'block_created',
    timeLabel: clock(9, 0),
    sentence: 'Created "Deep work", 09:00–10:00',
    subject: blockSubject,
  }),
  entry({
    id: 's1',
    at: local(9, 20),
    type: 'session_started',
    timeLabel: clock(9, 20),
    sentence: 'Started "Deep work"',
    subject: blockSubject,
  }),
  entry({
    id: 's2',
    at: local(9, 35),
    type: 'session_stopped',
    timeLabel: clock(9, 35),
    sentence: 'Stopped "Deep work" after 15m',
    subject: blockSubject,
  }),
  entry({
    id: 'h1',
    at: local(10, 15),
    type: 'habit_ticked',
    timeLabel: clock(10, 15),
    sentence: 'Ticked "Read 20 pages"',
    subject: habitSubject,
  }),
  entry({
    id: 'n1',
    at: local(10, 40),
    type: 'note_written',
    timeLabel: clock(10, 40),
    sentence: "Wrote the day's note (12 words)",
  }),
  entry({
    id: 'a1',
    at: local(10, 45),
    type: 'event_annotated',
    timeLabel: clock(10, 45),
    sentence: 'The loop was tight',
    target: { id: 's1', timeLabel: clock(9, 20), sentence: 'Started "Deep work"' },
  }),
  entry({
    id: 'a2',
    at: local(10, 50),
    type: 'event_annotated',
    timeLabel: clock(10, 50),
    sentence: 'Note to self',
    target: { id: 'n1', timeLabel: clock(10, 40), sentence: "Wrote the day's note (12 words)" },
  }),
  entry({
    id: 'i1',
    at: local(11, 0),
    type: 'idea_created',
    timeLabel: clock(11, 0),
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
    const at = local(12, 0);
    const first = entry({ id: 'x1', at, type: 'block_created', timeLabel: '12:00', sentence: 'First' });
    const second = entry({ id: 'x2', at, type: 'block_created', timeLabel: '12:00', sentence: 'Second' });

    expect(hourGroups([first, second])[0]!.entries.map((row) => row.id)).toEqual(['x2', 'x1']);
  });

  it('takes the hour from the instant, not from the label the service printed', () => {
    // The label is display text. A group built by parsing it would believe a
    // row that reads `09:00` happened in that hour even when it did not.
    const misleading = entry({
      id: 'x1',
      at: local(9, 40),
      type: 'session_started',
      timeLabel: '09:05',
      sentence: 'Started "Deep work"',
      subject: blockSubject,
    });

    expect(hourGroups([misleading]).map((group) => group.label)).toEqual(['09:00']);
  });

  it("keeps an after-midnight row in the hour the day's clock gives it", () => {
    const afterMidnight = entry({
      id: 'x1',
      at: local(0, 12, 1),
      type: 'session_stopped',
      timeLabel: clock(0, 12),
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
      at: local(20, 0, 2),
      type: 'event_annotated',
      timeLabel: '6 Dec 20:00',
      outOfDay: true,
      sentence: 'Worth repeating',
      target: { id: 'b1', timeLabel: clock(9, 0), sentence: 'Created "Deep work"' },
    });

    const groups = hourGroups([...day, writtenLater]);
    expect(groups[0]!.label).toBe('6 Dec 20:00');
    expect(groups[0]!.entries.map((row) => row.id)).toEqual(['x1']);
  });

  it('keeps two out-of-day rows in the same hour in one group', () => {
    // Two notes written on the same later evening: they are one hour of that
    // date, not one group per minute.
    const first = entry({
      id: 'x1',
      at: local(20, 0, 2),
      type: 'event_annotated',
      timeLabel: '6 Dec 20:00',
      outOfDay: true,
      sentence: 'First thought',
      target: { id: 'b1', timeLabel: clock(9, 0), sentence: 'Created "Deep work"' },
    });
    const second = entry({
      id: 'x2',
      at: local(20, 5, 2),
      type: 'event_annotated',
      timeLabel: '6 Dec 20:05',
      outOfDay: true,
      sentence: 'Second thought',
      target: { id: 'b1', timeLabel: clock(9, 0), sentence: 'Created "Deep work"' },
    });
    const otherDay = entry({
      id: 'x3',
      at: local(20, 5, 3),
      type: 'event_annotated',
      timeLabel: '7 Dec 20:05',
      outOfDay: true,
      sentence: 'Days later',
      target: { id: 'b1', timeLabel: clock(9, 0), sentence: 'Created "Deep work"' },
    });

    const groups = hourGroups([first, second, otherDay]);
    expect(groups.map((group) => group.label)).toEqual(['7 Dec 20:00', '6 Dec 20:00']);
    expect(groups[1]!.entries.map((row) => row.id)).toEqual(['x2', 'x1']);
  });

  it('reads an empty day as no groups rather than an error', () => {
    expect(hourGroups([])).toEqual([]);
  });
});

describe('the annotation line', () => {
  it('is capped by the service’s own constant, not a copy of the number', () => {
    // The drawer's input and the service's validator must not drift apart: the
    // constant is imported from `service/log.mjs`, so this compares the two
    // modules rather than restating 280 here.
    expect(MAX_ANNOTATION_LENGTH).toBe(SERVICE_MAX_ANNOTATION_LENGTH);
  });

  it('names a write uniquely, so a retry is the same write and two are not', () => {
    const first = newAnnotationId();
    const second = newAnnotationId();
    expect(first).not.toBe(second);
    expect(first.length).toBeGreaterThan(8);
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

  it('reads a picked idea as a Block, because picking one puts a Block in the day', () => {
    const picked = entry({
      id: 'p1',
      at: local(12, 0),
      type: 'idea_picked',
      timeLabel: clock(12, 0),
      sentence: 'Picked the idea "Ship it" into 12:00–12:30',
      subject: { kind: 'block', label: 'Ship it' },
    });
    expect(filterLog([picked], 'blocks').visible.map((row) => row.id)).toEqual(['p1']);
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

  it('survives annotations that name each other in a cycle', () => {
    // A corrupt snapshot can name a target that leads back to the row being
    // read. Following it must stop, not recurse until the stack dies.
    const first = entry({
      id: 'c1',
      at: local(10, 0),
      type: 'event_annotated',
      timeLabel: clock(10, 0),
      sentence: 'One',
      target: { id: 'c2', timeLabel: clock(10, 1), sentence: 'Two' },
    });
    const second = entry({
      id: 'c2',
      at: local(10, 1),
      type: 'event_annotated',
      timeLabel: clock(10, 1),
      sentence: 'Two',
      target: { id: 'c1', timeLabel: clock(10, 0), sentence: 'One' },
    });
    const byId = new Map([first, second].map((row) => [row.id, row]));

    expect(filterLog([first, second], 'sessions').visible).toEqual([]);
    expect(filterGroupOf('event_annotated', null, first.target, byId)).toBeNull();
  });

  it('answers for a fact this build has no prefix for from the subject it carries', () => {
    // The service writes the subject, so a newer build's event type still
    // lands in the right filter.
    expect(
      filterGroupOf('task_moved', { kind: 'habit', label: 'Read' }, null, new Map()),
    ).toBe('habits');
    expect(filterGroupOf('task_moved', { kind: 'block', label: 'Work' }, null, new Map())).toBe(
      'blocks',
    );
  });
});

describe('sliceHourGroups', () => {
  it('caps rendered rows across hour groups while preserving newest-first order', () => {
    const entries: LogEntry[] = [];
    for (let i = 0; i < 2000; i++) {
      const hour = 6 + Math.floor(i / 150); // 06:00 .. 19:00
      const minute = i % 60;
      const isBlock = i % 10 === 0;
      entries.push(
        entry({
          id: `e-${i}`,
          at: new Date(2026, 11, 4, hour, minute, i % 60, 0).toISOString(),
          type: isBlock ? 'block_created' : 'habit_ticked',
          timeLabel: clock(hour, minute),
          sentence: isBlock ? `Created "B${i}"` : 'Ticked "Read"',
          subject: isBlock ? blockSubject : habitSubject,
        }),
      );
    }

    const { visible, hidden } = filterLog(entries, 'all');
    expect(visible.length).toBe(2000);
    expect(hidden).toBe(0);

    const groups = hourGroups(visible);
    const firstPage = sliceHourGroups(groups, LOG_PAGE_SIZE);
    expect(firstPage.shownCount).toBe(LOG_PAGE_SIZE);
    expect(firstPage.groups[0]?.label).toBe('19:00');
    expect(firstPage.groups.reduce((sum, g) => sum + g.entries.length, 0)).toBe(LOG_PAGE_SIZE);
    // Input groups are not mutated.
    expect(groups.reduce((sum, g) => sum + g.entries.length, 0)).toBe(2000);

    const secondPage = sliceHourGroups(groups, LOG_PAGE_SIZE + LOG_PAGE_STEP);
    expect(secondPage.shownCount).toBe(LOG_PAGE_SIZE + LOG_PAGE_STEP);
    expect(secondPage.groups.length).toBeGreaterThan(firstPage.groups.length);

    const allRows = sliceHourGroups(groups, Number.POSITIVE_INFINITY);
    expect(allRows.shownCount).toBe(2000);
    expect(allRows.groups.length).toBe(groups.length);

    const blocksOnly = filterLog(entries, 'blocks');
    expect(blocksOnly.visible.length).toBe(200);
    expect(blocksOnly.hidden).toBe(1800);
    const blocksPage = sliceHourGroups(hourGroups(blocksOnly.visible), LOG_PAGE_SIZE);
    expect(blocksPage.shownCount).toBe(LOG_PAGE_SIZE);
  });

  it('handles zero, negative, and NaN limits without throwing', () => {
    const groups = hourGroups(day);
    expect(sliceHourGroups(groups, 0)).toEqual({ groups: [], shownCount: 0 });
    expect(sliceHourGroups(groups, -5)).toEqual({ groups: [], shownCount: 0 });
    expect(sliceHourGroups(groups, Number.NaN)).toEqual({ groups: [], shownCount: 0 });
  });
});
