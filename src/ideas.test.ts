import { describe, expect, it } from 'vitest';
import type { Idea } from './api';
import {
  DEFAULT_IDEA_FILTER,
  applyIdeaPatch,
  compareIdeas,
  countOpen,
  currentQuarterMinute,
  filterIdeas,
  firstOpenInQueue,
  moveInQueue,
  pickSlotForToday,
  queueNumber,
  queueNumbers,
  replaceIdea,
  sortIdeas,
  tagsOf,
  toggleDoneStatus,
} from './ideas';

function idea(overrides: Partial<Idea> = {}): Idea {
  return {
    id: 'idea-1',
    title: 'An idea',
    body: '',
    status: 'open',
    actionTaken: '',
    qOrder: 0,
    tags: [],
    dropReason: null,
    createdAt: '2026-12-04T10:00:00.000Z',
    updatedAt: '2026-12-04T10:00:00.000Z',
    droppedAt: null,
    picks: [],
    ...overrides,
  };
}

describe('toggleDoneStatus', () => {
  it('marks an open idea done', () => {
    expect(toggleDoneStatus('open')).toBe('done');
  });

  it('reopens a done idea', () => {
    expect(toggleDoneStatus('done')).toBe('open');
  });

  it('marks a dropped idea done rather than reopening it silently', () => {
    expect(toggleDoneStatus('dropped')).toBe('done');
  });
});

describe('sortIdeas', () => {
  it('answers an empty list for an empty list', () => {
    expect(sortIdeas([])).toEqual([]);
  });

  it('puts the queue first, Q1 before Q2, whatever the status', () => {
    const sorted = sortIdeas([
      idea({ id: 'third', qOrder: 2, status: 'dropped' }),
      idea({ id: 'first', qOrder: 0, status: 'open' }),
      idea({ id: 'second', qOrder: 1, status: 'done' }),
    ]);

    expect(sorted.map((entry) => entry.id)).toEqual(['first', 'second', 'third']);
  });

  it('breaks a queue tie newest first and does not mutate the input', () => {
    const older = idea({ id: 'older', createdAt: '2026-12-01T09:00:00.000Z' });
    const newer = idea({ id: 'newer', createdAt: '2026-12-04T09:00:00.000Z' });
    const input = [older, newer];

    expect(sortIdeas(input).map((entry) => entry.id)).toEqual(['newer', 'older']);
    expect(input.map((entry) => entry.id)).toEqual(['older', 'newer']);
  });

  it('compares by id when the position and timestamps tie, so the order is stable', () => {
    const a = idea({ id: 'aaa' });
    const b = idea({ id: 'bbb' });
    expect(compareIdeas(a, b)).toBeLessThan(0);
    expect(compareIdeas(b, a)).toBeGreaterThan(0);
    expect(compareIdeas(a, a)).toBe(0);
  });
});

describe('countOpen', () => {
  it('counts only open ideas and answers 0 for an empty list', () => {
    expect(countOpen([])).toBe(0);
    expect(
      countOpen([
        idea({ id: 'a', status: 'open' }),
        idea({ id: 'b', status: 'done' }),
        idea({ id: 'c', status: 'dropped' }),
        idea({ id: 'd', status: 'open' }),
      ]),
    ).toBe(2);
  });
});

describe('queueNumber', () => {
  it('shows the first queue slot as Q1', () => {
    expect(queueNumber(0)).toBe(1);
    expect(queueNumber(4)).toBe(5);
  });
});

describe('queueNumbers', () => {
  it('numbers every idea by its place in the full sorted queue, whatever its status', () => {
    const numbers = queueNumbers([
      idea({ id: 'third', qOrder: 2, status: 'dropped' }),
      idea({ id: 'first', qOrder: 0, status: 'open' }),
      idea({ id: 'second', qOrder: 1, status: 'done' }),
    ]);
    expect(numbers.get('first')).toBe(1);
    expect(numbers.get('second')).toBe(2);
    expect(numbers.get('third')).toBe(3);
  });
});

describe('firstOpenInQueue', () => {
  it('finds the first open idea with its full-queue number, not Q1 by assumption', () => {
    const found = firstOpenInQueue([
      idea({ id: 'done-first', qOrder: 0, status: 'done', title: 'Finished' }),
      idea({ id: 'open-second', qOrder: 1, status: 'open', title: 'Next thing' }),
      idea({ id: 'open-third', qOrder: 2, status: 'open', title: 'Later' }),
    ]);
    expect(found?.number).toBe(2);
    expect(found?.idea.title).toBe('Next thing');
  });

  it('answers null when nothing is open', () => {
    expect(firstOpenInQueue([])).toBeNull();
    expect(
      firstOpenInQueue([idea({ id: 'a', status: 'done' }), idea({ id: 'b', status: 'dropped' })]),
    ).toBeNull();
  });
});

describe('replaceIdea', () => {
  it('replaces an idea in place and keeps the list ordered', () => {
    const open = idea({ id: 'open', qOrder: 0 });
    const done = idea({ id: 'done', qOrder: 1, status: 'done' });

    const next = replaceIdea([open, done], { ...open, qOrder: 2, status: 'dropped' });
    expect(next.map((entry) => entry.id)).toEqual(['done', 'open']);
    expect(next[1]?.status).toBe('dropped');
  });

  it('appends an idea it has not seen', () => {
    const next = replaceIdea(
      [idea({ id: 'a', qOrder: 0 })],
      idea({ id: 'b', qOrder: 1, createdAt: '2026-12-05T10:00:00.000Z' }),
    );
    expect(next.map((entry) => entry.id)).toEqual(['a', 'b']);
  });
});

describe('applyIdeaPatch', () => {
  it('applies the patch and stamps updatedAt', () => {
    const before = idea({ title: 'Old', actionTaken: '' });
    const after = applyIdeaPatch(before, {
      title: 'New',
      actionTaken: 'Wrote it down.',
      status: 'done',
    });

    expect(after).toMatchObject({
      title: 'New',
      actionTaken: 'Wrote it down.',
      status: 'done',
      body: '',
      droppedAt: null,
    });
    expect(after.updatedAt).not.toBe(before.updatedAt);
    expect(before.title).toBe('Old');
  });

  it('keeps the drop reason and time on screen until the service answers', () => {
    const after = applyIdeaPatch(idea(), {
      status: 'dropped',
      reason: '  Not worth a slot.  ',
    });
    expect(after.status).toBe('dropped');
    expect(after.dropReason).toBe('Not worth a slot.');
    expect(after.droppedAt).toBe(after.updatedAt);
  });

  it('clears the drop reason when the idea is reopened', () => {
    const dropped = idea({
      status: 'dropped',
      dropReason: 'Stale',
      droppedAt: '2026-12-05T10:00:00.000Z',
    });
    const after = applyIdeaPatch(dropped, { status: 'open' });
    expect(after.dropReason).toBeNull();
    expect(after.droppedAt).toBeNull();
  });

  it('does not put the reason on the idea as a stray field', () => {
    const after = applyIdeaPatch(idea(), {
      status: 'dropped',
      reason: 'Clear enough',
    });
    expect(after).not.toHaveProperty('reason');
  });
});

describe('filterIdeas', () => {
  const ideas = [
    idea({ id: 'a', qOrder: 0, status: 'open', tags: ['Work'] }),
    idea({ id: 'b', qOrder: 1, status: 'open', tags: ['home', 'Work'] }),
    idea({ id: 'c', qOrder: 2, status: 'done', tags: ['home'] }),
    idea({ id: 'd', qOrder: 3, status: 'dropped', tags: [] }),
  ];

  it('defaults to open ideas and says how many it hid', () => {
    const { visible, hidden } = filterIdeas(ideas, DEFAULT_IDEA_FILTER);
    expect(visible.map((entry) => entry.id)).toEqual(['a', 'b']);
    expect(hidden).toBe(2);
  });

  it('filters by a tag without case and counts what is hidden', () => {
    const { visible, hidden } = filterIdeas(ideas, { status: 'all', tag: 'HOME' });
    expect(visible.map((entry) => entry.id)).toEqual(['b', 'c']);
    expect(hidden).toBe(2);
  });

  it('combines a status and a tag', () => {
    const { visible, hidden } = filterIdeas(ideas, { status: 'done', tag: 'home' });
    expect(visible.map((entry) => entry.id)).toEqual(['c']);
    expect(hidden).toBe(3);
  });

  it('keeps the queue order among the visible ideas', () => {
    const { visible } = filterIdeas(ideas, { status: 'all', tag: null });
    expect(visible.map((entry) => entry.qOrder)).toEqual([0, 1, 2, 3]);
  });
});

describe('tagsOf', () => {
  it('collects distinct tags alphabetically, ignoring case', () => {
    expect(
      tagsOf([
        idea({ tags: ['Work', 'home'] }),
        idea({ tags: ['work', 'admin'] }),
      ]),
    ).toEqual(['admin', 'home', 'Work']);
  });

  it('answers an empty list when nothing is tagged', () => {
    expect(tagsOf([idea(), idea()])).toEqual([]);
  });
});

describe('moveInQueue', () => {
  const ideas = [
    idea({ id: 'a', qOrder: 0 }),
    idea({ id: 'b', qOrder: 1 }),
    idea({ id: 'c', qOrder: 2 }),
  ];

  it('moves one visible step and answers the whole order', () => {
    expect(moveInQueue(ideas, 'b', -1)).toEqual(['b', 'a', 'c']);
    expect(moveInQueue(ideas, 'b', 1)).toEqual(['a', 'c', 'b']);
  });

  it('answers null at either end so the buttons can be disabled', () => {
    expect(moveInQueue(ideas, 'a', -1)).toBeNull();
    expect(moveInQueue(ideas, 'c', 1)).toBeNull();
    expect(moveInQueue(ideas, 'missing', 1)).toBeNull();
  });

  it('steps past the next visible idea, not past a hidden one', () => {
    // b is hidden by the filter; moving a down should land it after c.
    const order = moveInQueue(ideas, 'a', 1, ['a', 'c']);
    expect(order).toEqual(['c', 'b', 'a']);
  });

  it('accepts minimal queue entries, as the Cadence cards carry them', () => {
    const refs = [
      { id: 'old', qOrder: 0, createdAt: '2026-12-01T09:00:00.000Z' },
      { id: 'new', qOrder: 1, createdAt: '2026-12-02T09:00:00.000Z' },
    ];
    expect(moveInQueue(refs, 'new', -1)).toEqual(['new', 'old']);
  });
});

describe('scheduling an idea for today', () => {
  const today = '2026-12-18';

  it('rounds the current time up to the next quarter hour', () => {
    expect(currentQuarterMinute(new Date(2026, 11, 18, 18, 34))).toBe(18 * 60 + 45);
    expect(currentQuarterMinute(new Date(2026, 11, 18, 9, 30))).toBe(9 * 60 + 30);
  });

  it('picks the first free 30-minute slot at or after max(09:00, now)', () => {
    const evening = new Date(2026, 11, 18, 18, 34);
    expect(
      pickSlotForToday({ day: today, today, now: evening, blocks: [] }),
    ).toBe(18 * 60 + 45);
    expect(
      pickSlotForToday({
        day: today,
        today,
        now: evening,
        blocks: [{ startMin: 18 * 60 + 45, endMin: 19 * 60 }],
      }),
    ).toBe(19 * 60);
    // Before 09:00 the first candidate is still 09:00.
    expect(
      pickSlotForToday({
        day: today,
        today,
        now: new Date(2026, 11, 18, 7, 50),
        blocks: [],
      }),
    ).toBe(9 * 60);
  });

  it('answers null when no slot is left today, and leaves other days to the service', () => {
    expect(
      pickSlotForToday({
        day: today,
        today,
        now: new Date(2026, 11, 18, 18, 34),
        blocks: [{ startMin: 0, endMin: 1440 }],
      }),
    ).toBeNull();
    expect(
      pickSlotForToday({
        day: '2026-12-19',
        today,
        now: new Date(2026, 11, 18, 18, 34),
        blocks: [],
      }),
    ).toBeNull();
  });
});
