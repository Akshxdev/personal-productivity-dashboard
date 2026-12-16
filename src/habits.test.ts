import { describe, expect, it } from 'vitest';
import type { HabitsPayload } from './api';
import {
  activeHabits,
  applyTick,
  replaceHabit,
  streakNote,
  streakRun,
  streakUnit,
  streakZeroReason,
  verdictOf,
  VERDICT_MARK,
  type DayVerdict,
} from './habits';

/**
 * The pure rules of the habits surface. The streak itself is the service's, in
 * one function there; these tests cover the page-side reading of what it sent,
 * which must not claim a verdict the service did not derive.
 */

function payload(overrides: Partial<HabitsPayload> = {}): HabitsPayload {
  return {
    today: '2026-12-10',
    window: { from: '2026-12-04', to: '2026-12-10' },
    habits: [
      {
        id: 'h1',
        title: 'Read 20 pages',
        order: 0,
        retiredAt: null,
        ticks: ['2026-12-09'],
      },
      {
        id: 'h2',
        title: 'Walk before nine',
        order: 1,
        retiredAt: '2026-12-08T10:00:00.000Z',
        ticks: ['2026-12-05'],
      },
    ],
    days: [
      {
        day: '2026-12-09',
        scheduled: true,
        markedOff: false,
        sealed: true,
        clean: true,
        judged: true,
        misses: 0,
        ticks: { h1: true },
      },
      {
        day: '2026-12-10',
        scheduled: true,
        markedOff: false,
        sealed: false,
        clean: false,
        judged: false,
        misses: 0,
        ticks: {},
      },
    ],
    streak: { current: 3, best: 7 },
    lastJudgedDay: '2026-12-09',
    generatedAt: '2026-12-10T12:00:00.000Z',
    ...overrides,
  };
}

describe('the habit grid', () => {
  it('shows the standing habits and hides a retired one', () => {
    const active = activeHabits(payload().habits);
    expect(active.map((habit) => habit.id)).toEqual(['h1']);
  });

  it('flips a cell on optimistically in both directions', () => {
    const before = payload();
    const ticked = applyTick(before, 'h1', '2026-12-10', true);
    expect(ticked.habits[0]?.ticks).toEqual(['2026-12-09', '2026-12-10']);
    expect(ticked.days[1]?.ticks.h1).toBe(true);

    const unticked = applyTick(ticked, 'h1', '2026-12-09', false);
    expect(unticked.habits[0]?.ticks).toEqual(['2026-12-10']);
    expect(unticked.days[0]?.ticks.h1).toBeUndefined();
  });

  it('does not touch the source payload when it flips a cell', () => {
    const before = payload();
    applyTick(before, 'h1', '2026-12-10', true);
    expect(before.habits[0]?.ticks).toEqual(['2026-12-09']);
    expect(before.days[1]?.ticks).toEqual({});
  });

  it('keeps habits in order and appends a new one at its place', () => {
    const existing = payload().habits;
    const added = { id: 'h3', title: 'No phone', order: 2, retiredAt: null, ticks: [] };
    expect(replaceHabit(existing, added).map((habit) => habit.id)).toEqual(['h1', 'h2', 'h3']);
  });

  it('replaces a habit instead of duplicating it', () => {
    const existing = payload().habits;
    const retired = { ...existing[0]!, retiredAt: '2026-12-10T12:00:00.000Z' };
    const next = replaceHabit(existing, retired);
    expect(next).toHaveLength(2);
    expect(next[0]?.retiredAt).not.toBeNull();
  });
});

describe('the day verdict', () => {
  const cases: Array<[string, Parameters<typeof verdictOf>[0], DayVerdict]> = [
    [
      'a day with no blocks is off',
      { day: 'd', scheduled: false, markedOff: false, sealed: true, clean: false, judged: true, misses: 0, ticks: {} },
      'off',
    ],
    [
      'a scheduled day that met is clean',
      { day: 'd', scheduled: true, markedOff: false, sealed: true, clean: true, judged: true, misses: 0, ticks: {} },
      'clean',
    ],
    [
      'a scheduled day that did not meet failed',
      { day: 'd', scheduled: true, markedOff: false, sealed: true, clean: false, judged: true, misses: 2, ticks: {} },
      'failed',
    ],
    [
      'a day still ahead of itself is pending',
      { day: 'd', scheduled: true, markedOff: false, sealed: false, clean: false, judged: false, misses: 0, ticks: {} },
      'pending',
    ],
  ];

  for (const [name, day, expected] of cases) {
    it(name, () => {
      expect(verdictOf(day)).toBe(expected);
    });
  }

  it('says off before it says failed for an unjudged day with no blocks', () => {
    // Off outranks pending: a day with nothing planned is neutral whatever the
    // clock says, so the streak carries across it.
    expect(
      verdictOf({
        day: 'd',
        scheduled: false,
        markedOff: false,
        sealed: false,
        clean: false,
        judged: false,
        misses: 0,
        ticks: {},
      }),
    ).toBe('off');
  });
});

describe('the streak line', () => {
  it('says there is no run yet when the best is zero', () => {
    expect(streakNote(0)).toBe('no clean day yet');
  });

  it('states the best beside a broken current streak', () => {
    expect(streakNote(7)).toBe('best 7');
  });

  it('states the rule in words, singular for one day', () => {
    expect(streakRun(0)).toBe('0 clean days in a row');
    expect(streakRun(1)).toBe('1 clean day in a row');
    expect(streakRun(4)).toBe('4 clean days in a row');
    expect(streakUnit(1)).toBe('clean day in a row');
    expect(streakUnit(2)).toBe('clean days in a row');
  });

  it('explains a zero streak with the last judged day, or none yet', () => {
    expect(streakZeroReason('2026-12-09')).toBe('last judged 2026-12-09');
    expect(streakZeroReason(null)).toBe('no judged day yet');
  });
});

describe('the three day states', () => {
  it('has a glyph for each verdict, so colour is not the only mark', () => {
    expect(VERDICT_MARK.clean).toBe('✓');
    expect(VERDICT_MARK.failed).toBe('×');
    expect(VERDICT_MARK.off).toBe('–');
  });
});
