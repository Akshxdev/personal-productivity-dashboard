import { describe, expect, it } from 'vitest';
import type { Idea } from './api';
import { applyIdeaPatch, compareIdeas, countOpen, replaceIdea, sortIdeas } from './ideas';

function idea(overrides: Partial<Idea> = {}): Idea {
  return {
    id: 'idea-1',
    title: 'An idea',
    body: '',
    status: 'open',
    actionTaken: '',
    createdAt: '2026-12-04T10:00:00.000Z',
    updatedAt: '2026-12-04T10:00:00.000Z',
    droppedAt: null,
    picks: [],
    ...overrides,
  };
}

describe('sortIdeas', () => {
  it('answers an empty list for an empty list', () => {
    expect(sortIdeas([])).toEqual([]);
  });

  it('puts open first, then done, then dropped', () => {
    const sorted = sortIdeas([
      idea({ id: 'd', status: 'dropped' }),
      idea({ id: 'o', status: 'open' }),
      idea({ id: 'n', status: 'done' }),
    ]);

    expect(sorted.map((entry) => entry.id)).toEqual(['o', 'n', 'd']);
  });

  it('keeps the newest idea first inside a status and does not mutate the input', () => {
    const older = idea({ id: 'older', createdAt: '2026-12-01T09:00:00.000Z' });
    const newer = idea({ id: 'newer', createdAt: '2026-12-04T09:00:00.000Z' });
    const input = [older, newer];

    expect(sortIdeas(input).map((entry) => entry.id)).toEqual(['newer', 'older']);
    expect(input.map((entry) => entry.id)).toEqual(['older', 'newer']);
  });

  it('compares by id when the timestamps tie, so the order is stable', () => {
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

describe('replaceIdea', () => {
  it('replaces an idea in place and keeps the list ordered', () => {
    const open = idea({ id: 'open' });
    const done = idea({ id: 'done', status: 'done' });

    const next = replaceIdea([open, done], { ...open, status: 'dropped' });
    expect(next.map((entry) => entry.id)).toEqual(['done', 'open']);
    expect(next[1]?.status).toBe('dropped');
  });

  it('appends an idea it has not seen', () => {
    const next = replaceIdea(
      [idea({ id: 'a' })],
      idea({ id: 'b', createdAt: '2026-12-05T10:00:00.000Z' }),
    );
    expect(next.map((entry) => entry.id)).toEqual(['b', 'a']);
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
});
