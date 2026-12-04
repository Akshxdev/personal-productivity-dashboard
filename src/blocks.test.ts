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
  layoutDay,
  moveRange,
  rangesOverlap,
  resizeRange,
  snapMinutes,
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
});
