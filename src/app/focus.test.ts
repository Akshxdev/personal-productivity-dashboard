import { describe, expect, it } from 'vitest';
import { focusBlock, focusForView, focusIfPresent, type Focusable } from './focus';

/**
 * Where focus goes when the node that had it is about to unmount.
 *
 * These are the decisions the shell and the day grid make after a view change,
 * a drawer close and a finished rename. They are held here, with plain objects,
 * because the rule is "which node", not "a browser": a dropped `focus()` shows
 * up as a target that was never focused rather than as a keyboard user landing
 * on `document.body`.
 */

/** A node that records the focus it was given. */
function target(name: string): Focusable & { focused: number } {
  const node = {
    name,
    focused: 0,
    focus() {
      node.focused += 1;
    },
  };
  return node;
}

describe('focusForView', () => {
  it('lands on the week board when the week opens', () => {
    const day = target('day tab');
    const week = target('week board');
    const month = target('month grid');

    expect(focusForView('week', { day, week, month })).toBe(true);
    expect(week.focused).toBe(1);
    expect(day.focused).toBe(0);
    expect(month.focused).toBe(0);
  });

  it('lands on the month grid when the month opens', () => {
    const day = target('day tab');
    const week = target('week board');
    const month = target('month grid');

    expect(focusForView('month', { day, week, month })).toBe(true);
    expect(month.focused).toBe(1);
    expect(week.focused).toBe(0);
    expect(day.focused).toBe(0);
  });

  it('lands back on the Day tab when the day returns', () => {
    const day = target('day tab');
    const week = target('week board');

    expect(focusForView('day', { day, week })).toBe(true);
    expect(day.focused).toBe(1);
  });

  it('lands on the archive when Cadence opens', () => {
    const day = target('day tab');
    const cadence = target('cadence section');

    expect(focusForView('cadence', { day, cadence })).toBe(true);
    expect(cadence.focused).toBe(1);
    expect(day.focused).toBe(0);
  });

  it('falls back to the tab when the archive is not mounted yet', () => {
    const day = target('day tab');

    expect(focusForView('cadence', { day, cadence: null })).toBe(true);
    expect(day.focused).toBe(1);
  });

  it('falls back to the tab when the board is not mounted', () => {
    const day = target('day tab');

    expect(focusForView('week', { day, week: null })).toBe(true);
    expect(focusForView('month', { day, month: null })).toBe(true);
    expect(day.focused).toBe(2);
  });

  it('says so when there is nowhere to put focus', () => {
    expect(focusForView('day', { day: null })).toBe(false);
    expect(focusForView('week', { day: null, week: null })).toBe(false);
  });
});

describe('focusIfPresent', () => {
  it('focuses a node that is there and reports it', () => {
    const node = target('toggle');
    expect(focusIfPresent(node)).toBe(true);
    expect(node.focused).toBe(1);
  });

  it('does nothing, and says so, when the node has unmounted', () => {
    expect(focusIfPresent(null)).toBe(false);
    expect(focusIfPresent(undefined)).toBe(false);
  });
});

describe('focusBlock', () => {
  it('returns focus to the block that was renamed', () => {
    const read = target('read block');
    const walk = target('walk block');
    const refs = new Map<string, Focusable>([
      ['b1', read],
      ['b2', walk],
    ]);

    expect(focusBlock(refs, 'b1')).toBe(true);
    expect(read.focused).toBe(1);
    expect(walk.focused).toBe(0);
  });

  it('reports a block that is no longer on the grid', () => {
    expect(focusBlock(new Map(), 'b1')).toBe(false);
    expect(focusBlock(new Map(), null)).toBe(false);
    expect(focusBlock(null, 'b1')).toBe(false);
  });
});
