import { describe, expect, it } from 'vitest';
import {
  DAY_MINUTES,
  MIN_DURATION_MINUTES,
  blockAtMinute,
  blockHeight,
  clampMinutes,
  clampRange,
  conflictIds,
  createRange,
  fitCreateRange,
  layoutDay,
  minVisualSpanMinutes,
  minutesAtOffset,
  moveRange,
  nextFreeRange,
  overlapsOf,
  planPush,
  rangesOverlap,
  resizeRange,
  resizeRangeTop,
  roundRangeToGrid,
  snapMinutes,
  snappedDeltaMinutes,
  snappedMinutesAtOffset,
} from './blocks';

describe('snapMinutes', () => {
  it('rounds to the nearest quarter hour', () => {
    expect(snapMinutes(0)).toBe(0);
    expect(snapMinutes(7)).toBe(0);
    expect(snapMinutes(8)).toBe(15);
    expect(snapMinutes(22)).toBe(15);
    expect(snapMinutes(23)).toBe(30);
    expect(snapMinutes(1439)).toBe(1440);
  });

  it('leaves exact quarter hours alone', () => {
    for (const minute of [0, 15, 30, 45, 60, 1425]) {
      expect(snapMinutes(minute)).toBe(minute);
    }
  });
});

describe('clampMinutes', () => {
  it('keeps minutes inside the displayed day', () => {
    expect(clampMinutes(-30)).toBe(0);
    expect(clampMinutes(0)).toBe(0);
    expect(clampMinutes(720)).toBe(720);
    expect(clampMinutes(DAY_MINUTES)).toBe(DAY_MINUTES);
    expect(clampMinutes(1500)).toBe(DAY_MINUTES);
  });
});

describe('clampRange', () => {
  it('enforces the fifteen-minute minimum duration', () => {
    expect(clampRange({ startMin: 600, endMin: 600 })).toEqual({
      startMin: 600,
      endMin: 600 + MIN_DURATION_MINUTES,
    });
    expect(clampRange({ startMin: 600, endMin: 590 })).toEqual({
      startMin: 600,
      endMin: 615,
    });
  });

  it('keeps the whole range inside the day', () => {
    expect(clampRange({ startMin: -30, endMin: 60 })).toEqual({
      startMin: 0,
      endMin: 60,
    });
    expect(clampRange({ startMin: 1400, endMin: 1500 })).toEqual({
      startMin: 1400,
      endMin: 1440,
    });
    expect(clampRange({ startMin: 1500, endMin: 1600 })).toEqual({
      startMin: 1425,
      endMin: 1440,
    });
  });
});

describe('createRange', () => {
  it('makes a thirty-minute block snapped to fifteen', () => {
    expect(createRange(9 * 60 + 7)).toEqual({ startMin: 540, endMin: 570 });
    expect(createRange(9 * 60 + 8)).toEqual({ startMin: 555, endMin: 585 });
  });

  it('does not start a block so late that it leaves the day', () => {
    expect(createRange(DAY_MINUTES)).toEqual({ startMin: 1425, endMin: 1440 });
    expect(createRange(1430)).toEqual({ startMin: 1425, endMin: 1440 });
  });
});

describe('fitCreateRange', () => {
  it('uses the default 30m duration in open space', () => {
    expect(fitCreateRange(14 * 60 + 45, [])).toEqual({
      startMin: 14 * 60 + 45,
      endMin: 15 * 60 + 15,
    });
  });

  it('clamps to 15m inside a 15m gap right before another block', () => {
    expect(
      fitCreateRange(14 * 60 + 45, [{ id: 'next', startMin: 15 * 60, endMin: 16 * 60 }]),
    ).toEqual({
      startMin: 14 * 60 + 45,
      endMin: 15 * 60,
    });
  });

  it('keeps 30m when a 30m gap exists before another block', () => {
    expect(
      fitCreateRange(14 * 60 + 30, [{ id: 'next', startMin: 15 * 60, endMin: 16 * 60 }]),
    ).toEqual({
      startMin: 14 * 60 + 30,
      endMin: 15 * 60,
    });
  });

  it('ignores interrupted blocks when fitting a gap', () => {
    expect(
      fitCreateRange(14 * 60 + 45, [
        { id: 'parked', startMin: 15 * 60, endMin: 16 * 60, interrupted: true },
      ]),
    ).toEqual({
      startMin: 14 * 60 + 45,
      endMin: 15 * 60 + 15,
    });
  });
});

describe('moveRange', () => {
  it('keeps the duration and snaps the new start', () => {
    expect(moveRange({ startMin: 540, endMin: 600 }, 15)).toEqual({
      startMin: 555,
      endMin: 615,
    });
    expect(moveRange({ startMin: 540, endMin: 600 }, 7)).toEqual({
      startMin: 540,
      endMin: 600,
    });
    expect(moveRange({ startMin: 540, endMin: 600 }, 8)).toEqual({
      startMin: 555,
      endMin: 615,
    });
  });

  it('clamps the block to the top of the day', () => {
    expect(moveRange({ startMin: 15, endMin: 75 }, -60)).toEqual({
      startMin: 0,
      endMin: 60,
    });
  });

  it('clamps the block to the bottom of the day', () => {
    expect(moveRange({ startMin: 1350, endMin: 1410 }, 120)).toEqual({
      startMin: 1380,
      endMin: 1440,
    });
  });
});

describe('resizeRange', () => {
  it('moves only the bottom edge and snaps it', () => {
    expect(resizeRange({ startMin: 540, endMin: 600 }, 15)).toEqual({
      startMin: 540,
      endMin: 615,
    });
    expect(resizeRange({ startMin: 540, endMin: 600 }, 7)).toEqual({
      startMin: 540,
      endMin: 600,
    });
  });

  it('never shrinks below fifteen minutes', () => {
    expect(resizeRange({ startMin: 540, endMin: 600 }, -120)).toEqual({
      startMin: 540,
      endMin: 555,
    });
  });

  it('never grows past midnight-to-midnight of the displayed day', () => {
    expect(resizeRange({ startMin: 1380, endMin: 1410 }, 120)).toEqual({
      startMin: 1380,
      endMin: 1440,
    });
  });
});

describe('snappedMinutesAtOffset', () => {
  it('maps pixels to quarter hours on a 54px hour', () => {
    expect(snappedMinutesAtOffset(0, 54)).toBe(0);
    expect(snappedMinutesAtOffset(27, 54)).toBe(30);
    expect(snappedMinutesAtOffset(54, 54)).toBe(60);
    expect(snappedMinutesAtOffset(13.5, 54)).toBe(15);
  });

  it('survives a zero-height grid instead of dividing by zero', () => {
    expect(snappedMinutesAtOffset(10, 0)).toBe(0);
  });
});

describe('rangesOverlap', () => {
  it('is false for adjacent blocks', () => {
    expect(rangesOverlap(540, 600, 600, 660)).toBe(false);
    expect(rangesOverlap(600, 660, 540, 600)).toBe(false);
  });

  it('is true when the windows share a minute', () => {
    expect(rangesOverlap(540, 600, 570, 630)).toBe(true);
    expect(rangesOverlap(540, 600, 555, 570)).toBe(true);
    expect(rangesOverlap(540, 620, 560, 580)).toBe(true);
  });
});

describe('conflictIds', () => {
  it('marks both members of an overlapping pair', () => {
    const ids = conflictIds([
      { id: 'a', startMin: 540, endMin: 600 },
      { id: 'b', startMin: 570, endMin: 630 },
      { id: 'c', startMin: 630, endMin: 690 },
    ]);
    expect([...ids].sort()).toEqual(['a', 'b']);
  });

  it('marks nothing for a gapless plan', () => {
    const ids = conflictIds([
      { id: 'a', startMin: 540, endMin: 600 },
      { id: 'b', startMin: 600, endMin: 660 },
    ]);
    expect(ids.size).toBe(0);
  });

  it('marks three mutually overlapping blocks', () => {
    const ids = conflictIds([
      { id: 'a', startMin: 540, endMin: 600 },
      { id: 'b', startMin: 555, endMin: 615 },
      { id: 'c', startMin: 570, endMin: 630 },
    ]);
    expect([...ids].sort()).toEqual(['a', 'b', 'c']);
  });

  it('excludes interrupted blocks from overlap conflicts (#56)', () => {
    const ids = conflictIds([
      { id: 'displaced', startMin: 1200, endMin: 1260, interrupted: true },
      { id: 'urgent', startMin: 1200, endMin: 1260 },
    ]);
    expect([...ids]).toEqual([]);
  });
});

describe('blockAtMinute', () => {
  it('finds the block containing a minute and ignores its end', () => {
    const blocks = [{ id: 'a', startMin: 540, endMin: 600 }];
    expect(blockAtMinute(blocks, 540)?.id).toBe('a');
    expect(blockAtMinute(blocks, 599)?.id).toBe('a');
    expect(blockAtMinute(blocks, 600)).toBeNull();
    expect(blockAtMinute(blocks, 539)).toBeNull();
  });
});

describe('blockHeight', () => {
  it('never draws a block shorter than the 24px minimum', () => {
    expect(blockHeight({ startMin: 540, endMin: 555 }, 54)).toBe(24);
    expect(blockHeight({ startMin: 540, endMin: 600 }, 54)).toBeGreaterThan(24);
  });
});

describe('minVisualSpanMinutes', () => {
  it('derives the visual minimum span for 54px/hr and guards invalid heights', () => {
    expect(minVisualSpanMinutes(54)).toBe(29);
    expect(minVisualSpanMinutes(0)).toBe(MIN_DURATION_MINUTES);
  });
});

describe('layoutDay', () => {
  it('gives two overlapping blocks two columns of half width each', () => {
    const layout = layoutDay([
      { id: 'a', startMin: 540, endMin: 600 },
      { id: 'b', startMin: 570, endMin: 630 },
    ]);

    expect(layout.get('a')).toMatchObject({ column: 0, columns: 2, left: 0, width: 50 });
    expect(layout.get('b')).toMatchObject({ column: 1, columns: 2, left: 50, width: 50 });
  });

  it('gives three mutually overlapping blocks three columns', () => {
    const layout = layoutDay([
      { id: 'a', startMin: 540, endMin: 600 },
      { id: 'b', startMin: 570, endMin: 630 },
      { id: 'c', startMin: 585, endMin: 645 },
    ]);

    expect([...layout.values()].map((entry) => entry.columns)).toEqual([3, 3, 3]);
    expect(layout.get('a')?.column).toBe(0);
    expect(layout.get('b')?.column).toBe(1);
    expect(layout.get('c')?.column).toBe(2);
  });

  it('keeps adjacent blocks at full width', () => {
    const layout = layoutDay([
      { id: 'a', startMin: 540, endMin: 600 },
      { id: 'b', startMin: 600, endMin: 660 },
    ]);

    expect(layout.get('a')).toMatchObject({ column: 0, columns: 1, left: 0, width: 100 });
    expect(layout.get('b')).toMatchObject({ column: 0, columns: 1, left: 0, width: 100 });
  });

  it('reuses a freed column in a chain instead of leaving a gap', () => {
    const layout = layoutDay([
      { id: 'a', startMin: 540, endMin: 600 },
      { id: 'b', startMin: 570, endMin: 630 },
      { id: 'c', startMin: 600, endMin: 660 },
    ]);

    expect(layout.get('a')).toMatchObject({ column: 0, columns: 2, left: 0, width: 50 });
    expect(layout.get('b')).toMatchObject({ column: 1, columns: 2, left: 50, width: 50 });
    expect(layout.get('c')).toMatchObject({ column: 0, columns: 2, left: 0, width: 50 });
  });

  it('leaves an empty day empty', () => {
    expect(layoutDay([]).size).toBe(0);
  });

  it('splits adjacent 15m blocks into columns without marking conflicts when given minVisualSpanMinutes(54)', () => {
    const blocks = [
      { id: 'a', startMin: 600, endMin: 615 },
      { id: 'b', startMin: 615, endMin: 630 },
      { id: 'c', startMin: 630, endMin: 645 },
    ];
    const layout = layoutDay(blocks, minVisualSpanMinutes(54));

    expect(conflictIds(blocks).size).toBe(0);
    expect(layout.get('a')).toMatchObject({ column: 0, columns: 2, left: 0, width: 50 });
    expect(layout.get('b')).toMatchObject({ column: 1, columns: 2, left: 50, width: 50 });
    expect(layout.get('c')).toMatchObject({ column: 0, columns: 2, left: 0, width: 50 });
  });

  it('keeps adjacent 30m blocks full width under minVisualSpanMinutes(54)', () => {
    const layout = layoutDay(
      [
        { id: 'a', startMin: 660, endMin: 690 },
        { id: 'b', startMin: 690, endMin: 720 },
      ],
      minVisualSpanMinutes(54),
    );

    expect(layout.get('a')).toMatchObject({ column: 0, columns: 1, left: 0, width: 100 });
    expect(layout.get('b')).toMatchObject({ column: 0, columns: 1, left: 0, width: 100 });
  });
});

describe('snapping, exact and back', () => {
  it('takes a finer step when asked, for a Shift drag', () => {
    expect(snapMinutes(607, 1)).toBe(607);
    expect(snapMinutes(607, 5)).toBe(605);
    expect(snapMinutes(607)).toBe(600);
  });

  it('measures an unsnapped offset and a snapped one', () => {
    expect(minutesAtOffset(54, 54)).toBe(60);
    expect(minutesAtOffset(13, 54)).toBeCloseTo(14.444, 3);
    expect(snappedMinutesAtOffset(13, 54)).toBe(15);
    expect(snappedMinutesAtOffset(13, 54, 1)).toBe(14);
  });

  it('clamps an offset outside the day', () => {
    expect(minutesAtOffset(-100, 54)).toBe(0);
    expect(minutesAtOffset(10_000, 54)).toBe(DAY_MINUTES);
  });

  it('preserves signed deltas (both upward negative and downward positive) in snappedDeltaMinutes', () => {
    expect(snappedDeltaMinutes(-54, 54)).toBe(-60);
    expect(snappedDeltaMinutes(-13.5, 54)).toBe(-15);
    expect(snappedDeltaMinutes(0, 54)).toBe(0);
    expect(snappedDeltaMinutes(54, 54)).toBe(60);
    expect(snappedDeltaMinutes(-13, 54, 1)).toBe(-14);
    expect(snappedDeltaMinutes(-20, 0)).toBe(0);
    expect(snappedDeltaMinutes(Number.NaN, 54)).toBe(0);
  });

  it('rounds a preview back to the quarter-hour record', () => {
    expect(roundRangeToGrid({ startMin: 607, endMin: 668 })).toEqual({
      startMin: 600,
      endMin: 675,
    });
    // A rounding that collapses the range keeps the minimum duration.
    expect(roundRangeToGrid({ startMin: 599, endMin: 601 })).toEqual({
      startMin: 600,
      endMin: 615,
    });
  });
});

describe('resizeRangeTop', () => {
  it('moves the top edge and keeps the bottom', () => {
    expect(resizeRangeTop({ startMin: 540, endMin: 600 }, -15)).toEqual({
      startMin: 525,
      endMin: 600,
    });
    expect(resizeRangeTop({ startMin: 540, endMin: 600 }, 15)).toEqual({
      startMin: 555,
      endMin: 600,
    });
  });

  it('never passes the bottom edge', () => {
    expect(resizeRangeTop({ startMin: 540, endMin: 600 }, 120)).toEqual({
      startMin: 585,
      endMin: 600,
    });
  });

  it('never leaves the day', () => {
    expect(resizeRangeTop({ startMin: 15, endMin: 60 }, -120)).toEqual({
      startMin: 0,
      endMin: 60,
    });
  });
});

describe('overlapsOf', () => {
  const blocks = [
    { id: 'a', startMin: 540, endMin: 600 },
    { id: 'b', startMin: 600, endMin: 660 },
    { id: 'c', startMin: 570, endMin: 630 },
  ];

  it('finds every overlapping block and skips the one being edited', () => {
    expect(overlapsOf({ startMin: 555, endMin: 585 }, blocks).map((b) => b.id)).toEqual([
      'a',
      'c',
    ]);
    expect(
      overlapsOf({ startMin: 555, endMin: 585 }, blocks, 'a').map((b) => b.id),
    ).toEqual(['c']);
  });

  it('treats touching edges as adjacent, not overlapping', () => {
    expect(
      overlapsOf({ startMin: 600, endMin: 660 }, [
        { id: 'a', startMin: 540, endMin: 600 },
        { id: 'b', startMin: 600, endMin: 660 },
      ], 'b'),
    ).toEqual([]);
  });
});

/** A plan that is not a refusal, so its shifts are readable. */
function pushed(plan: ReturnType<typeof planPush>) {
  if (plan.kind === 'refused') throw new Error(plan.reason);
  return plan;
}

describe('planPush', () => {
  it('is clear when nothing is under the range', () => {
    const plan = pushed(planPush({ startMin: 540, endMin: 600 }, [
      { id: 'a', startMin: 600, endMin: 660, title: 'Read' },
    ]));
    expect(plan.kind).toBe('clear');
    expect(plan.shifts).toEqual([]);
  });

  it('pushes the block it lands on down, out of the way', () => {
    const plan = pushed(planPush({ startMin: 540, endMin: 600 }, [
      { id: 'a', startMin: 570, endMin: 630, title: 'Read' },
    ]));
    expect(plan.kind).toBe('push');
    expect(plan.shifts).toEqual([
      { id: 'a', from: { startMin: 570, endMin: 630 }, to: { startMin: 600, endMin: 660 } },
    ]);
  });

  it('pushes a block that starts before the range up instead', () => {
    const plan = pushed(planPush({ startMin: 600, endMin: 660 }, [
      { id: 'a', startMin: 540, endMin: 630, title: 'Read' },
    ]));
    expect(plan.kind).toBe('push');
    // Its ninety minutes keep their length and end where the moved block starts.
    expect(plan.shifts[0]).toEqual({
      id: 'a',
      from: { startMin: 540, endMin: 630 },
      to: { startMin: 510, endMin: 600 },
    });
  });

  it('cascades into the next block', () => {
    const plan = pushed(planPush({ startMin: 540, endMin: 600 }, [
      { id: 'a', startMin: 570, endMin: 630, title: 'A' },
      { id: 'b', startMin: 620, endMin: 680, title: 'B' },
    ]));
    expect(plan.kind).toBe('push');
    const shifts = new Map(plan.shifts.map((shift) => [shift.id, shift.to]));
    expect(shifts.get('a')).toEqual({ startMin: 600, endMin: 660 });
    expect(shifts.get('b')).toEqual({ startMin: 660, endMin: 720 });
  });

  it('refuses when the push would leave the day', () => {
    const plan = planPush({ startMin: 1380, endMin: 1440 }, [
      { id: 'a', startMin: 1395, endMin: 1440, title: 'Read' },
    ]);
    expect(plan.kind).toBe('refused');
    if (plan.kind !== 'refused') throw new Error('expected a refusal');
    expect(plan.reason).toContain('Read');
    expect(plan.withIds).toContain('a');
  });
});

describe('nextFreeRange', () => {
  const blocks = [
    { id: 'a', startMin: 540, endMin: 600 },
    { id: 'b', startMin: 600, endMin: 660 },
  ];

  it('finds the first free slot at or after a minute', () => {
    expect(nextFreeRange(blocks, 30, 615)).toEqual({ startMin: 660, endMin: 690 });
  });

  it('wraps to the start of the day when nothing is free after', () => {
    const late = [...blocks, { id: 'late', startMin: 1380, endMin: 1440 }];
    expect(nextFreeRange(late, 30, 1395)).toEqual({ startMin: 0, endMin: 30 });
  });

  it('returns null when the day has no room', () => {
    expect(
      nextFreeRange([{ id: 'all', startMin: 0, endMin: DAY_MINUTES }], 30, 0),
    ).toBeNull();
  });
});
