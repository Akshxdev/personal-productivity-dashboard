import { describe, expect, it } from 'vitest';
import type { BacklogItem, DayBlock, WeekDay, WeekPayload } from './api';
import {
  WEEK_LENGTH,
  activeWeekBlocks,
  applyBlockMove,
  applyCopiedBlocks,
  barRatio,
  collisionLabel,
  columnLabel,
  copyPlanPreview,
  copyPlanRefusal,
  dayMonthLabel,
  emptyWeek,
  isWeekEmpty,
  mondayOf,
  openBacklogItems,
  shiftWeek,
  weekBarScale,
  weekRangeLabel,
  weekTotal,
  weekdayLabel,
  windowOverlap,
  withRecalculatedTotal,
} from './week';

/**
 * The board's arithmetic, tested without a browser. Every day key is a 05:00
 * day from `service/day.mjs`; the fixture week is Monday 2026-11-30 to Sunday
 * 2026-12-06, which crosses a month boundary on its own.
 */

const MONDAY = '2026-11-30';
const SUNDAY = '2026-12-06';

function block(overrides: Partial<DayBlock> = {}): DayBlock {
  const startMin = overrides.startMin ?? 540;
  const endMin = overrides.endMin ?? 600;
  return {
    id: 'block-a',
    taskId: null,
    ideaId: null,
    day: MONDAY,
    startMin,
    endMin,
    title: 'Deep work',
    conflict: false,
    plannedMinutes: endMin - startMin,
    workedMinutes: 0,
    coverage: 0,
    outcome: 'missed',
    ...overrides,
  };
}

function day(overrides: Partial<WeekDay> & { day: string }): WeekDay {
  return {
    markedOff: false,
    sealed: false,
    blocks: [],
    stats: { plannedMinutes: 0, workedMinutes: 0 },
    ...overrides,
  };
}

function week(days: WeekDay[]): WeekPayload {
  const payload: WeekPayload = {
    start: days[0]?.day ?? MONDAY,
    end: days[days.length - 1]?.day ?? SUNDAY,
    days,
    stats: { plannedMinutes: 0, workedMinutes: 0 },
    generatedAt: '2026-12-04T20:00:00.000Z',
  };
  return withRecalculatedTotal(payload);
}

function item(overrides: Partial<BacklogItem> & { id: string; enteredAt: string }): BacklogItem {
  return {
    blockId: `block-${overrides.id}`,
    cause: 'missed',
    note: '',
    status: 'open',
    day: '2026-12-01',
    startMin: 540,
    endMin: 600,
    title: 'Slipped',
    updatedAt: overrides.enteredAt,
    resolvedAt: null,
    rescheduledBlockId: null,
    rescheduledDay: null,
    late: false,
    dropReason: '',
    ...overrides,
  };
}

describe('the week is Monday to Sunday', () => {
  it('puts a midweek day in the week that starts on Monday', () => {
    expect(mondayOf('2026-12-02')).toBe(MONDAY);
    expect(emptyWeek('2026-12-02').days.map((entry) => entry.day)).toEqual([
      '2026-11-30',
      '2026-12-01',
      '2026-12-02',
      '2026-12-03',
      '2026-12-04',
      '2026-12-05',
      '2026-12-06',
    ]);
  });

  it('holds Monday and Sunday as the two edges of one week', () => {
    expect(mondayOf(MONDAY)).toBe(MONDAY);
    expect(mondayOf(SUNDAY)).toBe(MONDAY);
    expect(shiftWeek(SUNDAY, 0)).toBe(MONDAY);
  });

  it('moves a whole week at a time and never drifts off the weekday', () => {
    expect(shiftWeek(MONDAY, 1)).toBe('2026-12-07');
    expect(shiftWeek(MONDAY, -1)).toBe('2026-11-23');
    expect(shiftWeek('2026-12-02', 1)).toBe('2026-12-07');
    expect(shiftWeek('2026-12-02', -1)).toBe('2026-11-23');
  });

  it('crosses a month boundary without losing a day', () => {
    const days = emptyWeek('2026-12-01').days.map((entry) => entry.day);
    expect(days[0]).toBe(MONDAY);
    expect(days).toContain('2026-11-30');
    expect(days).toContain('2026-12-01');
    expect(days.at(-1)).toBe(SUNDAY);
    expect(days).toHaveLength(WEEK_LENGTH);
  });

  it('reads the edges of the week through the 05:00 day key', () => {
    // 04:59 on Monday is still Sunday, so the selected week is the previous one.
    expect(mondayOf('2026-11-29')).toBe('2026-11-23');
    // 05:00 on Monday is the new day and the new week.
    expect(mondayOf('2026-11-30')).toBe(MONDAY);
    // The Sunday at the end of the fixture week still belongs to it.
    expect(mondayOf(SUNDAY)).toBe(MONDAY);
    // The Monday after it does not.
    expect(mondayOf('2026-12-07')).toBe('2026-12-07');
  });

  it('labels the range and its columns from the day keys', () => {
    expect(weekdayLabel(MONDAY)).toBe('Mon');
    expect(weekdayLabel(SUNDAY)).toBe('Sun');
    expect(dayMonthLabel(MONDAY)).toBe('30 Nov');
    expect(dayMonthLabel(SUNDAY)).toBe('6 Dec');
    expect(columnLabel(MONDAY)).toBe('Mon 30 Nov');
    expect(weekRangeLabel(MONDAY, SUNDAY)).toBe('30 November – 6 December 2026');
    // Across a new year both years appear.
    expect(weekRangeLabel('2026-12-28', '2027-01-03')).toBe(
      '28 December 2026 – 3 January 2027',
    );
  });

  it('falls back to the key for something that is not a date', () => {
    expect(weekdayLabel('nope')).toBe('nope');
    expect(columnLabel('nope')).toBe('nope nope');
    expect(weekRangeLabel('a', 'b')).toBe('a – b');
  });
});

describe('an empty week', () => {
  it('is seven empty columns with a zero total, not null', () => {
    const empty = emptyWeek(MONDAY);
    expect(empty.start).toBe(MONDAY);
    expect(empty.end).toBe(SUNDAY);
    expect(empty.days).toHaveLength(7);
    expect(empty.stats).toEqual({ plannedMinutes: 0, workedMinutes: 0 });
    // Every day is unsealed and empty; the board draws, it does not spinner.
    for (const entry of empty.days) {
      expect(entry.blocks).toEqual([]);
      expect(entry.stats).toEqual({ plannedMinutes: 0, workedMinutes: 0 });
      expect(entry.sealed).toBe(false);
    }
    expect(isWeekEmpty(empty)).toBe(true);
  });

  it('is not empty merely because nothing was worked', () => {
    // A planned-but-unworked day still holds a block, so the week has a plan.
    const planned = week([
      day({
        day: MONDAY,
        blocks: [block({ workedMinutes: 0, coverage: 0 })],
        stats: { plannedMinutes: 60, workedMinutes: 0 },
      }),
    ]);
    expect(isWeekEmpty(planned)).toBe(false);
  });
});

describe('one planned day', () => {
  it('reads as a week with five empty columns and a summed total', () => {
    const planned = week([
      day({
        day: MONDAY,
        blocks: [block({ plannedMinutes: 120 })],
        stats: { plannedMinutes: 120, workedMinutes: 0 },
      }),
      ...emptyWeek(MONDAY).days.slice(1),
    ]);

    expect(planned.stats).toEqual({ plannedMinutes: 120, workedMinutes: 0 });
    expect(isWeekEmpty(planned)).toBe(false);
    expect(planned.days.filter((entry) => entry.blocks.length > 0)).toHaveLength(1);
  });

  it('draws a planned bar and an empty worked bar', () => {
    const stats = { plannedMinutes: 120, workedMinutes: 0 };
    const scale = weekBarScale([day({ day: MONDAY, stats })]);
    const bars = barRatio(stats, scale);

    expect(scale).toBe(120);
    expect(bars.plannedPct).toBe(100);
    expect(bars.workedPct).toBe(0);
    expect(bars.ratio).toBe(0);
  });
});

describe('planned against worked', () => {
  it('shares one scale across the week, so a longer day reads longer', () => {
    const days = [
      day({ day: MONDAY, stats: { plannedMinutes: 60, workedMinutes: 30 } }),
      day({ day: '2026-12-01', stats: { plannedMinutes: 240, workedMinutes: 120 } }),
    ];
    const scale = weekBarScale(days);
    expect(scale).toBe(240);

    const monday = barRatio(days[0]!.stats, scale);
    const tuesday = barRatio(days[1]!.stats, scale);
    expect(monday.plannedPct).toBe(25);
    expect(monday.workedPct).toBe(12.5);
    expect(tuesday.plannedPct).toBe(100);
    expect(tuesday.workedPct).toBe(50);
  });

  it('lets a day that worked more than it planned read longer, not capped', () => {
    const stats = { plannedMinutes: 60, workedMinutes: 120 };
    const bars = barRatio(stats, weekBarScale([day({ day: MONDAY, stats })]));
    // The scale is the week's largest figure, so both bars are honest.
    expect(bars.plannedPct).toBe(50);
    expect(bars.workedPct).toBe(100);
    expect(bars.ratio).toBe(1);
  });

  it('answers two empty bars for a day with no plan at all', () => {
    const bars = barRatio({ plannedMinutes: 0, workedMinutes: 0 }, 0);
    expect(bars.plannedPct).toBe(0);
    expect(bars.workedPct).toBe(0);
    expect(bars.ratio).toBeNull();
  });

  it('never divides by a zero scale', () => {
    expect(weekBarScale([])).toBe(1);
    expect(weekBarScale([day({ day: MONDAY })])).toBe(1);
  });

  it('sums the columns and never trusts a supplied total', () => {
    const days = [
      day({ day: MONDAY, stats: { plannedMinutes: 60, workedMinutes: 45 } }),
      day({ day: '2026-12-01', stats: { plannedMinutes: 90, workedMinutes: 30 } }),
    ];
    expect(weekTotal(days)).toEqual({ plannedMinutes: 150, workedMinutes: 75 });

    const stale = {
      start: MONDAY,
      end: SUNDAY,
      days,
      stats: { plannedMinutes: 9_999, workedMinutes: 9_999 },
      generatedAt: '2026-12-04T20:00:00.000Z',
    };
    expect(withRecalculatedTotal(stale).stats).toEqual({
      plannedMinutes: 150,
      workedMinutes: 75,
    });
  });
});

describe('applying a cross-day move', () => {
  it('moves the block and the planned minutes, and leaves the worked grams', () => {
    const before = week([
      day({
        day: MONDAY,
        blocks: [block({ id: 'moving', plannedMinutes: 60, workedMinutes: 30 })],
        stats: { plannedMinutes: 60, workedMinutes: 30 },
      }),
      ...emptyWeek(MONDAY).days.slice(1),
    ]);

    const after = applyBlockMove(
      before,
      'moving',
      '2026-12-01',
      block({ id: 'moving', day: '2026-12-01' }),
    );

    const monday = after.days.find((entry) => entry.day === MONDAY);
    const tuesday = after.days.find((entry) => entry.day === '2026-12-01');
    expect(monday?.blocks).toEqual([]);
    // The work happened on Monday, so Monday keeps the worked minutes.
    expect(monday?.stats).toEqual({ plannedMinutes: 0, workedMinutes: 30 });
    expect(tuesday?.blocks.map((entry) => entry.id)).toEqual(['moving']);
    expect(tuesday?.stats).toEqual({ plannedMinutes: 60, workedMinutes: 0 });
  });

  it('leaves the week alone when the block is not in it', () => {
    const before = emptyWeek(MONDAY);
    expect(applyBlockMove(before, 'elsewhere', '2026-12-01', block())).toBe(before);
  });
});

describe('applying copied blocks', () => {
  it('adds the copies to the target column and nothing to the source', () => {
    const before = emptyWeek(MONDAY);
    const copies = [
      block({ id: 'copy-a', day: '2026-12-01' }),
      block({ id: 'copy-b', day: '2026-12-01', startMin: 660, endMin: 720 }),
    ];

    const after = applyCopiedBlocks(before, '2026-12-01', copies);
    const tuesday = after.days.find((entry) => entry.day === '2026-12-01');
    const monday = after.days.find((entry) => entry.day === MONDAY);

    expect(tuesday?.blocks.map((entry) => entry.id)).toEqual(['copy-a', 'copy-b']);
    expect(tuesday?.stats).toEqual({ plannedMinutes: 120, workedMinutes: 0 });
    expect(monday?.blocks).toEqual([]);
    expect(after.stats).toEqual({ plannedMinutes: 120, workedMinutes: 0 });
  });

  it('adds nothing for an empty copy', () => {
    const before = emptyWeek(MONDAY);
    expect(applyCopiedBlocks(before, '2026-12-01', [])).toEqual(before);
  });
});

describe('the backlog strip', () => {
  it('orders by age, oldest first, and keeps only open items', () => {
    const items = [
      item({ id: 'newest', enteredAt: '2026-12-04T10:00:00.000Z' }),
      item({ id: 'oldest', enteredAt: '2026-11-30T10:00:00.000Z' }),
      item({ id: 'done', enteredAt: '2026-11-28T10:00:00.000Z', status: 'done' }),
      item({ id: 'middle', enteredAt: '2026-12-02T10:00:00.000Z' }),
    ];

    expect(openBacklogItems(items).map((entry) => entry.id)).toEqual([
      'oldest',
      'middle',
      'newest',
    ]);
  });

  it('breaks a tie by id so the order never flickers between two reads', () => {
    const at = '2026-12-04T10:00:00.000Z';
    const items = [
      item({ id: 'b', enteredAt: at }),
      item({ id: 'a', enteredAt: at }),
    ];
    expect(openBacklogItems(items).map((entry) => entry.id)).toEqual(['a', 'b']);
  });

  it('answers an empty strip for an empty queue', () => {
    expect(openBacklogItems([])).toEqual([]);
  });
});

describe('the copy form refuses before the round trip', () => {
  const days = [
    day({ day: MONDAY }),
    day({ day: '2026-12-01', sealed: true }),
    day({ day: '2026-12-02' }),
  ];

  it('refuses a copy onto the same day in one sentence', () => {
    const refusal = copyPlanRefusal(MONDAY, MONDAY, days);
    expect(refusal).toBe(
      'Mon 30 Nov is the same day. Pick a different day to copy the plan to.',
    );
  });

  it('refuses a copy onto a sealed day in one sentence', () => {
    const refusal = copyPlanRefusal(MONDAY, '2026-12-01', days);
    expect(refusal).toBe('Tue 1 Dec is sealed. A sealed day cannot be changed.');
  });

  it('lets a valid copy through to the service', () => {
    expect(copyPlanRefusal(MONDAY, '2026-12-02', days)).toBeNull();
  });
});

/**
 * The confirm a copy must pass. A copy is one `block.created` event per Block,
 * so the preview is also the event count; and because a copy adds rather than
 * replaces, every window it would land on top of is reported, never resolved.
 */
describe('what a copy would do', () => {
  const TUESDAY = '2026-12-01';

  function plan(targetBlocks: DayBlock[], sourceBlocks: DayBlock[]) {
    return week([
      day({ day: MONDAY, blocks: sourceBlocks }),
      day({ day: TUESDAY, blocks: targetBlocks }),
      ...emptyWeek(MONDAY).days.slice(2),
    ]);
  }

  it('names one block per block.created event the copy will write', () => {
    const payload = plan(
      [],
      [
        block({ id: 'a', day: MONDAY, startMin: 540, endMin: 600 }),
        block({ id: 'b', day: MONDAY, startMin: 660, endMin: 720 }),
      ],
    );

    const preview = copyPlanPreview(payload.days, MONDAY, TUESDAY);
    expect(preview.from).toBe(MONDAY);
    expect(preview.to).toBe(TUESDAY);
    expect(preview.blocks.map((entry) => entry.id)).toEqual(['a', 'b']);
    expect(preview.collisions).toEqual([]);
  });

  it('reports an overlap on the target day instead of overwriting it', () => {
    const payload = plan(
      [block({ id: 'there', day: TUESDAY, startMin: 570, endMin: 630, title: 'Review' })],
      [block({ id: 'copy', day: MONDAY, startMin: 540, endMin: 600, title: 'Deep work' })],
    );

    const preview = copyPlanPreview(payload.days, MONDAY, TUESDAY);
    expect(preview.collisions).toHaveLength(1);
    expect(preview.collisions[0]).toMatchObject({
      overlapMinutes: 30,
      incoming: { id: 'copy' },
      existing: { id: 'there' },
    });
    expect(collisionLabel(preview.collisions[0]!)).toBe(
      'Deep work 09:00–10:00 would overlap Review 09:30–10:30 (30m).',
    );
  });

  it('treats a shared edge as touching, not as an overlap', () => {
    expect(windowOverlap({ startMin: 540, endMin: 600 }, { startMin: 600, endMin: 660 })).toBe(0);
    expect(windowOverlap({ startMin: 600, endMin: 660 }, { startMin: 540, endMin: 600 })).toBe(0);
    expect(windowOverlap({ startMin: 540, endMin: 600 }, { startMin: 540, endMin: 600 })).toBe(60);
    expect(windowOverlap({ startMin: 540, endMin: 600 }, { startMin: 700, endMin: 760 })).toBe(0);
  });

  it('reports every collision, one per colliding pair, in time order', () => {
    const payload = plan(
      [
        block({ id: 'late', day: TUESDAY, startMin: 660, endMin: 720, title: 'Review' }),
        block({ id: 'early', day: TUESDAY, startMin: 540, endMin: 600, title: 'Standup' }),
      ],
      [
        block({ id: 'copy-late', day: MONDAY, startMin: 660, endMin: 720, title: 'Calls' }),
        block({ id: 'copy-early', day: MONDAY, startMin: 540, endMin: 600, title: 'Deep work' }),
      ],
    );

    const preview = copyPlanPreview(payload.days, MONDAY, TUESDAY);
    expect(preview.collisions.map((entry) => entry.incoming.id)).toEqual([
      'copy-early',
      'copy-late',
    ]);
    expect(preview.collisions.map((entry) => entry.existing.id)).toEqual(['early', 'late']);
    expect(preview.collisions.every((entry) => entry.overlapMinutes === 60)).toBe(true);
  });

  it('answers an empty copy for an empty source, not an error', () => {
    const payload = plan([], []);
    const preview = copyPlanPreview(payload.days, MONDAY, TUESDAY);
    expect(preview.blocks).toEqual([]);
    expect(preview.collisions).toEqual([]);
  });

  it('answers an empty preview for a day it cannot see', () => {
    const payload = plan([], [block({ day: MONDAY })]);
    expect(copyPlanPreview(payload.days, '2026-01-01', TUESDAY).blocks).toEqual([]);
    expect(copyPlanPreview(payload.days, MONDAY, '2026-01-01').blocks).toEqual([]);
  });

  it('excludes interrupted history blocks from activeWeekBlocks, isWeekEmpty, and copy previews', () => {
    const interrupted = block({
      id: 'parked',
      day: MONDAY,
      startMin: 540,
      endMin: 600,
      interrupted: true,
    });
    const active = block({ id: 'live', day: MONDAY, startMin: 540, endMin: 600 });

    expect(activeWeekBlocks([interrupted, active]).map((entry) => entry.id)).toEqual(['live']);
    expect(isWeekEmpty(plan([interrupted], []))).toBe(true);

    const preview = copyPlanPreview(
      plan(
        [block({ id: 'target-ghost', day: TUESDAY, startMin: 540, endMin: 600, interrupted: true })],
        [interrupted, active],
      ).days,
      MONDAY,
      TUESDAY,
    );
    expect(preview.blocks.map((entry) => entry.id)).toEqual(['live']);
    expect(preview.collisions).toEqual([]);
  });
});
