import { describe, expect, it } from 'vitest';
import {
  BACKLOG_CAUSES,
  type BacklogItem,
  type BacklogPayload,
  parseBacklogItem,
  parseBacklogPayload,
} from './api';
import {
  MAX_BACKLOG_NOTE_LENGTH,
  ageDays,
  backlogDropSlot,
  backlogPayload,
  backlogSummaryLabel,
  compareBacklog,
  countOpenBacklog,
  defaultBacklogStart,
  formatAge,
  oldestOpenItem,
  replaceBacklogItem,
  sortBacklog,
  summarizeBacklog,
} from './backlog';

const NOW = new Date('2026-12-04T12:00:00.000Z');

function item(overrides: Partial<BacklogItem> = {}): BacklogItem {
  return {
    id: 'backlog-1',
    blockId: 'block-1',
    cause: 'missed',
    note: '',
    status: 'open',
    day: '2026-12-02',
    startMin: 240,
    endMin: 300,
    title: 'Deep work',
    enteredAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    resolvedAt: null,
    rescheduledBlockId: null,
    rescheduledDay: null,
    late: false,
    dropReason: null,
    ...overrides,
  };
}

function payload(overrides: Partial<BacklogPayload> = {}): BacklogPayload {
  return {
    items: [item()],
    openCount: 1,
    oldestOpenAgeDays: 0,
    generatedAt: NOW.toISOString(),
    ...overrides,
  };
}

describe('sortBacklog', () => {
  it('answers an empty list for an empty list', () => {
    expect(sortBacklog([])).toEqual([]);
  });

  it('puts open items first and the oldest of them first', () => {
    const sorted = sortBacklog([
      item({ id: 'dropped', status: 'dropped' }),
      item({ id: 'newer', enteredAt: '2026-12-04T09:00:00.000Z' }),
      item({ id: 'older', enteredAt: '2026-12-01T09:00:00.000Z' }),
    ]);

    expect(sorted.map((entry) => entry.id)).toEqual(['older', 'newer', 'dropped']);
  });

  it('does not mutate the input', () => {
    const input = [item({ id: 'b' }), item({ id: 'a' })];
    const before = input.map((entry) => entry.id);

    sortBacklog(input);

    expect(input.map((entry) => entry.id)).toEqual(before);
  });

  it('compares by id when the timestamps tie, so the order is stable', () => {
    const a = item({ id: 'aaa' });
    const b = item({ id: 'bbb' });
    expect(compareBacklog(a, b)).toBeLessThan(0);
    expect(compareBacklog(b, a)).toBeGreaterThan(0);
    expect(compareBacklog(a, a)).toBe(0);
  });
});

describe('counting the queue', () => {
  it('counts only open items', () => {
    expect(countOpenBacklog([])).toBe(0);
    expect(
      countOpenBacklog([
        item({ id: 'a', status: 'open' }),
        item({ id: 'b', status: 'rescheduled' }),
        item({ id: 'c', status: 'done' }),
        item({ id: 'd', status: 'dropped' }),
      ]),
    ).toBe(1);
  });

  it('names the oldest open item and answers null for an empty queue', () => {
    expect(oldestOpenItem([])).toBeNull();
    expect(
      oldestOpenItem([
        item({ id: 'other', status: 'dropped', enteredAt: '2026-01-01T00:00:00.000Z' }),
        item({ id: 'newer', enteredAt: '2026-12-03T12:00:00.000Z' }),
        item({ id: 'older', enteredAt: '2026-12-01T12:00:00.000Z' }),
      ])?.id,
    ).toBe('older');
  });
});

describe('ageDays', () => {
  it('counts whole days waited', () => {
    expect(ageDays('2026-12-04T12:00:00.000Z', NOW)).toBe(0);
    expect(ageDays('2026-12-03T12:00:00.000Z', NOW)).toBe(1);
    expect(ageDays('2026-12-01T11:59:00.000Z', NOW)).toBe(3);
  });

  it('reads a future timestamp as zero, not a negative age', () => {
    expect(ageDays('2026-12-10T12:00:00.000Z', NOW)).toBe(0);
  });

  it('reads a broken timestamp as zero', () => {
    expect(ageDays('not a date', NOW)).toBe(0);
  });
});

describe('formatAge', () => {
  it('says today for zero days and N d beyond', () => {
    expect(formatAge(0)).toBe('today');
    expect(formatAge(1)).toBe('1d');
    expect(formatAge(5)).toBe('5d');
    expect(formatAge(-2)).toBe('today');
    expect(formatAge(Number.NaN)).toBe('today');
  });
});

describe('summarizeBacklog and the collapsed label', () => {
  it('reports an empty queue without inventing an age', () => {
    expect(summarizeBacklog([], NOW)).toEqual({
      openCount: 0,
      oldestOpenAgeDays: null,
    });
    expect(backlogSummaryLabel([], NOW)).toBe('empty');
  });

  it('reports the open count and the oldest age', () => {
    const items = [
      item({ id: 'oldest', enteredAt: '2026-11-29T12:00:00.000Z' }),
      item({ id: 'newer', enteredAt: '2026-12-04T09:00:00.000Z' }),
      item({ id: 'done', status: 'done', enteredAt: '2026-11-01T12:00:00.000Z' }),
    ];

    expect(summarizeBacklog(items, NOW)).toEqual({
      openCount: 2,
      oldestOpenAgeDays: 5,
    });
    expect(backlogSummaryLabel(items, NOW)).toBe('2 · oldest 5d');
  });
});

describe('replaceBacklogItem', () => {
  it('replaces an item and keeps the list in order', () => {
    const older = item({ id: 'a', enteredAt: '2026-12-01T12:00:00.000Z' });
    const newer = item({ id: 'b', enteredAt: '2026-12-02T12:00:00.000Z' });
    const items = [older, newer];

    const next = replaceBacklogItem(items, { ...newer, status: 'dropped' });

    expect(next.map((entry) => entry.id)).toEqual(['a', 'b']);
    expect(next.find((entry) => entry.id === 'b')?.status).toBe('dropped');
  });

  it('appends an item it has not seen', () => {
    const next = replaceBacklogItem([], item({ id: 'new' }));
    expect(next.map((entry) => entry.id)).toEqual(['new']);
  });
});

describe('backlogPayload', () => {
  it('derives the summary the snapshot stores', () => {
    const items = [
      item({ id: 'oldest', enteredAt: '2026-11-29T12:00:00.000Z' }),
      item({ id: 'done', status: 'done' }),
    ];

    const built = backlogPayload(items, NOW);

    expect(built.openCount).toBe(1);
    expect(built.oldestOpenAgeDays).toBe(5);
    expect(built.generatedAt).toBe(NOW.toISOString());
    expect(built.items.map((entry) => entry.id)).toEqual(['oldest', 'done']);
  });
});

describe('parseBacklogItem', () => {
  it('parses a complete item', () => {
    expect(parseBacklogItem(item())).toEqual(item());
  });

  it('keeps a resolved item’s note, reason and late mark', () => {
    const resolved = item({
      status: 'dropped',
      note: 'Not this week.',
      dropReason: 'Not worth an hour.',
      resolvedAt: '2026-12-04T11:00:00.000Z',
    });

    expect(parseBacklogItem(resolved)).toEqual(resolved);
  });

  it('rejects an item with no cause or an unknown one', () => {
    expect(parseBacklogItem({ ...item(), cause: undefined })).toBeNull();
    expect(parseBacklogItem({ ...item(), cause: 'dropped' })).toBeNull();
  });

  it('rejects an item with an unknown status', () => {
    expect(parseBacklogItem({ ...item(), status: 'archived' })).toBeNull();
  });

  it('rejects an item missing its note or its block', () => {
    expect(parseBacklogItem({ ...item(), note: undefined })).toBeNull();
    expect(parseBacklogItem({ ...item(), blockId: undefined })).toBeNull();
    expect(parseBacklogItem({ ...item(), startMin: 'nine' })).toBeNull();
  });

  it('reads a missing late flag as false, for an older snapshot', () => {
    expect(parseBacklogItem({ ...item(), late: undefined })?.late).toBe(false);
  });
});

describe('parseBacklogPayload', () => {
  it('parses the payload and an empty queue', () => {
    expect(parseBacklogPayload(payload())).toEqual(payload());
    expect(
      parseBacklogPayload(
        payload({ items: [], openCount: 0, oldestOpenAgeDays: null }),
      ),
    ).toEqual(payload({ items: [], openCount: 0, oldestOpenAgeDays: null }));
  });

  it('rejects one malformed item instead of drawing the rest', () => {
    const bad = { ...item(), cause: 'invented' };
    expect(
      parseBacklogPayload(payload({ items: [item(), bad as unknown as BacklogItem] })),
    ).toBeNull();
  });

  it('rejects a payload without its derived figures', () => {
    expect(parseBacklogPayload({ ...payload(), openCount: undefined })).toBeNull();
    expect(parseBacklogPayload({ ...payload(), oldestOpenAgeDays: 'five' })).toBeNull();
    expect(parseBacklogPayload(null)).toBeNull();
  });
});

describe('the write caps', () => {
  it('match the short-note intent', () => {
    expect(MAX_BACKLOG_NOTE_LENGTH).toBe(200);
    expect([...BACKLOG_CAUSES]).toEqual(['missed', 'interrupted']);
  });
});

describe('defaultBacklogStart', () => {
  const DAY = '2026-12-16';
  const NOW = new Date(2026, 11, 16, 9, 30, 0);

  function backlog(overrides: Partial<BacklogItem> = {}): BacklogItem {
    return item({ day: DAY, startMin: 9 * 60, endMin: 10 * 60, ...overrides });
  }

  it('keeps a future non-overlapping start for a missed item on today', () => {
    expect(
      defaultBacklogStart({
        item: backlog({ cause: 'missed', startMin: 600, endMin: 660 }),
        targetDay: DAY,
        today: DAY,
        now: NOW,
        blocks: [],
      }),
    ).toBe(600);
  });

  it('moves an interrupted item to the first free slot at or after now', () => {
    expect(
      defaultBacklogStart({
        item: backlog({ cause: 'interrupted' }),
        targetDay: DAY,
        today: DAY,
        now: NOW,
        blocks: [
          { startMin: 570, endMin: 630 },
          { startMin: 570, endMin: 630, interrupted: true },
        ],
      }),
    ).toBe(630);
  });

  it('moves a start in the past on today to the next free slot', () => {
    expect(
      defaultBacklogStart({
        item: backlog({ cause: 'missed', startMin: 480, endMin: 540 }),
        targetDay: DAY,
        today: DAY,
        now: NOW,
        blocks: [{ startMin: 600, endMin: 660 }],
      }),
    ).toBe(660);
  });

  it('moves a future start that overlaps an active block', () => {
    expect(
      defaultBacklogStart({
        item: backlog({ cause: 'missed', startMin: 600, endMin: 660 }),
        targetDay: DAY,
        today: DAY,
        now: NOW,
        blocks: [{ startMin: 600, endMin: 660 }],
      }),
    ).toBe(660);
  });

  it('rounds up to the quarter hour when now is off grid', () => {
    expect(
      defaultBacklogStart({
        item: backlog({ cause: 'interrupted' }),
        targetDay: DAY,
        today: DAY,
        now: new Date(2026, 11, 16, 9, 31, 0),
        blocks: [],
      }),
    ).toBe(585);
  });

  it('finds the first free slot on the target day when another day is chosen', () => {
    expect(
      defaultBacklogStart({
        item: backlog({ cause: 'interrupted', startMin: 540, endMin: 600 }),
        targetDay: '2026-12-17',
        today: DAY,
        now: NOW,
        blocks: [{ startMin: 540, endMin: 600 }],
      }),
    ).toBe(0);
  });

  it('falls back to the original start when the day has no free slot', () => {
    expect(
      defaultBacklogStart({
        item: backlog({ cause: 'interrupted' }),
        targetDay: DAY,
        today: DAY,
        now: NOW,
        blocks: [{ startMin: 0, endMin: 1440 }],
      }),
    ).toBe(540);
  });

  it('keeps the original start on a future day when nothing overlaps it', () => {
    expect(
      defaultBacklogStart({
        item: backlog({ cause: 'missed', startMin: 540, endMin: 600 }),
        targetDay: '2026-12-17',
        today: DAY,
        now: NOW,
        blocks: [],
      }),
    ).toBe(540);
  });
});

describe('backlogDropSlot', () => {
  it('snaps the pointer to the grid and keeps the item duration', () => {
    expect(
      backlogDropSlot({ day: '2026-12-10', offsetPx: 54 * 9 + 13, hourHeight: 54, durationMinutes: 30 }),
    ).toEqual({ day: '2026-12-10', startMin: 555, endMin: 585 });
  });

  it('clamps the start so the whole item stays inside the day', () => {
    expect(
      backlogDropSlot({ day: '2026-12-10', offsetPx: 10_000, hourHeight: 54, durationMinutes: 60 }),
    ).toEqual({ day: '2026-12-10', startMin: 1380, endMin: 1440 });
  });

  it('never makes a slot shorter than the grid', () => {
    expect(
      backlogDropSlot({ day: '2026-12-10', offsetPx: 0, hourHeight: 54, durationMinutes: 0 }),
    ).toEqual({ day: '2026-12-10', startMin: 0, endMin: 15 });
  });
});
