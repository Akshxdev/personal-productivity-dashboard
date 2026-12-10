import { describe, expect, it } from 'vitest';
import type { MonthDay, MonthPayload } from './api';
import {
  MONTH_WEEK_LENGTH,
  cellBarFractions,
  daysInMonth,
  emptyMonth,
  firstOfMonth,
  isInMonth,
  isMonthEmpty,
  isMonthKey,
  monthBarScale,
  monthCells,
  monthDayOf,
  monthKeyOf,
  monthLabel,
  monthRangeLabel,
  monthWeeks,
  moveCell,
  readMonthFor,
  shiftMonth,
  shiftMonthAnchor,
  unknownMonthDay,
  withUnknownCells,
} from './month';
import { dayOf } from '../service/day.mjs';

/**
 * The month grid's arithmetic, tested without a browser. Every day key is a
 * 05:00 day from `service/day.mjs`, so a cell at a month edge is still exactly
 * the day it names (ADR 0002). The fixture month is December 2026, which begins
 * on a Tuesday and ends on a Thursday: a grid that starts on Monday must
 * therefore reach back to 30 November.
 */

const DECEMBER = '2026-12';

function day(overrides: Partial<MonthDay> & { day: string }): MonthDay {
  return {
    known: true,
    sealed: false,
    hasNote: false,
    slips: 0,
    stats: { plannedMinutes: 0, workedMinutes: 0 },
    ...overrides,
  };
}

function month(payload: Partial<MonthPayload> & { month: string }): MonthPayload {
  return {
    days: monthCells(payload.month).map((key) => day({ day: key })),
    stats: { plannedMinutes: 0, workedMinutes: 0, slips: 0, plannedDays: 0 },
    firstRecordedDay: null,
    generatedAt: '2026-12-04T20:00:00.000Z',
    known: true,
    ...payload,
  };
}

describe('the month key', () => {
  it('accepts a real month and refuses anything else', () => {
    expect(isMonthKey('2026-12')).toBe(true);
    expect(isMonthKey('2026-01')).toBe(true);
    expect(isMonthKey('2026-13')).toBe(false);
    expect(isMonthKey('2026-00')).toBe(false);
    expect(isMonthKey('2026-2')).toBe(false);
    expect(isMonthKey('not-a-month')).toBe(false);
    expect(isMonthKey(12)).toBe(false);
  });

  it('reads the month a day key belongs to', () => {
    expect(monthKeyOf('2026-12-31')).toBe(DECEMBER);
    expect(monthKeyOf('2026-01-01')).toBe('2026-01');
  });

  it('labels a month for a heading', () => {
    expect(monthLabel(DECEMBER)).toBe('December 2026');
    expect(monthLabel('2027-01')).toBe('January 2027');
    expect(monthLabel('nope')).toBe('nope');
  });

  it('moves a month without drifting into a wrong month', () => {
    expect(shiftMonth(DECEMBER, -1)).toBe('2026-11');
    expect(shiftMonth(DECEMBER, 1)).toBe('2027-01');
    expect(shiftMonth('2026-01', -1)).toBe('2025-12');
    expect(shiftMonth(DECEMBER, 0)).toBe(DECEMBER);
    expect(shiftMonth(DECEMBER, 12)).toBe('2027-12');
    expect(shiftMonth('bogus', 1)).toBe('bogus');
  });

  it('moves a day-key anchor by whole months', () => {
    // The workspace anchor is a day key (today, or the 1st after a press):
    // feeding it straight to `shiftMonth` matched no month pattern and left
    // the anchor unchanged, so Previous and Next looked dead.
    expect(shiftMonthAnchor('2026-12-11', 1)).toBe('2027-01-01');
    expect(shiftMonthAnchor('2026-12-11', -1)).toBe('2026-11-01');
    expect(shiftMonthAnchor('2026-12-31', 1)).toBe('2027-01-01');
    expect(shiftMonthAnchor('2027-01-01', -1)).toBe('2026-12-01');
    // Repeated presses keep moving: the new anchor is itself a day key.
    expect(shiftMonthAnchor(shiftMonthAnchor('2026-12-11', 1), 1)).toBe('2027-02-01');
    expect(shiftMonthAnchor(shiftMonthAnchor('2026-12-11', -1), -1)).toBe('2026-10-01');
    expect(shiftMonthAnchor('bogus', 1)).toBe('bogus');
  });

  it('knows how long a month is, leap years included', () => {
    expect(daysInMonth(DECEMBER)).toBe(31);
    expect(daysInMonth('2026-02')).toBe(28);
    expect(daysInMonth('2028-02')).toBe(29);
    expect(daysInMonth('2026-04')).toBe(30);
  });
});

describe('the read a month board may draw', () => {
  const december = month({ month: DECEMBER });
  const january = month({ month: '2027-01' });

  it('never returns a payload for another month, live or cached', () => {
    // The failed/in-flight read for the anchor month must not fall back to
    // the last month's facts, from either source.
    expect(readMonthFor('2027-01', december, december)).toBeNull();
    expect(readMonthFor(DECEMBER, january, january)).toBeNull();
    expect(readMonthFor(DECEMBER, null, null)).toBeNull();
  });

  it('prefers the live read for this month, then the cache for this month', () => {
    expect(readMonthFor(DECEMBER, december, january)).toBe(december);
    expect(readMonthFor(DECEMBER, null, december)).toBe(december);
    expect(readMonthFor(DECEMBER, january, december)).toBe(december);
  });
});

describe('the month grid is whole Monday-to-Sunday weeks', () => {
  it('starts on or before the 1st and ends on or after the last day', () => {
    const cells = monthCells(DECEMBER);
    expect(cells[0]).toBe('2026-11-30');
    expect(cells[cells.length - 1]).toBe('2027-01-03');
  });

  it('draws a clean nine days to a month grid', () => {
    for (const key of ['2026-12', '2026-02', '2026-08', '2027-01', '2028-02']) {
      const cells = monthCells(key);
      expect(cells.length % MONTH_WEEK_LENGTH).toBe(0);
      // Every cell is a distinct, real day key, Monday first.
      expect(new Set(cells).size).toBe(cells.length);
      for (const cell of cells) expect(dayOf(new Date(`${cell}T12:00:00`))).toBe(cell);
      // The first cell is a Monday and the last is a Sunday.
      expect(new Date(`${cells[0]}T12:00:00`).getDay()).toBe(1);
      expect(new Date(`${cells[cells.length - 1]}T12:00:00`).getDay()).toBe(0);
    }
  });

  it('puts the first and last day of the month in the month, and no neighbour', () => {
    const cells = monthCells(DECEMBER);
    const inside = cells.filter((cell) => isInMonth(cell, DECEMBER));
    expect(inside[0]).toBe('2026-12-01');
    expect(inside[inside.length - 1]).toBe('2026-12-31');
    expect(inside).toHaveLength(31);
    // The lead-in and the tail belong to their own months, not to December.
    expect(cells.filter((cell) => monthKeyOf(cell) !== DECEMBER)).toEqual([
      '2026-11-30',
      '2027-01-01',
      '2027-01-02',
      '2027-01-03',
    ]);
  });

  it('groups the cells into weeks of seven columns', () => {
    const weeks = monthWeeks(DECEMBER);
    expect(weeks).toHaveLength(5);
    for (const week of weeks) expect(week).toHaveLength(7);
    expect(weeks[0]).toEqual([
      '2026-11-30',
      '2026-12-01',
      '2026-12-02',
      '2026-12-03',
      '2026-12-04',
      '2026-12-05',
      '2026-12-06',
    ]);
  });

  it('answers no cells for a month that is not one', () => {
    expect(monthCells('2026-13')).toEqual([]);
    expect(monthCells('2026-02-30')).toEqual([]);
    expect(firstOfMonth(DECEMBER)).toBe('2026-12-01');
  });

  it('keeps the midnight boundary at both edges of the month', () => {
    // A cell at the December edge is midnight on 1 Dec to midnight on 2 Dec:
    // the last minute of 30 November belongs to 30 November's cell.
    expect(dayOf(new Date(2026, 10, 30, 23, 59, 0))).toBe('2026-11-30');
    expect(dayOf(new Date(2026, 11, 1, 0, 0, 0))).toBe('2026-12-01');

    // And at the month's own end: 23:59 on 31 December is still December.
    expect(dayOf(new Date(2026, 11, 31, 23, 59, 0))).toBe('2026-12-31');
    expect(dayOf(new Date(2027, 0, 1, 0, 0, 0))).toBe('2027-01-01');

    // Both of those keys are cells of the December grid.
    const cells = monthCells(DECEMBER);
    expect(cells).toContain('2026-12-01');
    expect(cells).toContain('2026-12-31');
  });

  it('names the range the grid covers', () => {
    expect(monthRangeLabel(DECEMBER)).toBe('December 2026 · 1–31');
    expect(monthRangeLabel('2026-02')).toBe('February 2026 · 1–28');
  });

  it('moves the focused cell with the arrow keys and stops at the edges', () => {
    const cells = monthCells(DECEMBER);
    const first = cells[0] as string;
    const last = cells[cells.length - 1] as string;

    expect(moveCell(cells, '2026-12-01', 'ArrowRight')).toBe('2026-12-02');
    expect(moveCell(cells, '2026-12-01', 'ArrowLeft')).toBe('2026-11-30');
    expect(moveCell(cells, '2026-12-01', 'ArrowDown')).toBe('2026-12-08');
    expect(moveCell(cells, '2026-12-01', 'ArrowUp')).toBe(null);
    // Without a month key, Home and End are the grid's own edges: the first and
    // last cells drawn, which are whole-week padding around the month.
    expect(moveCell(cells, first, 'Home')).toBe(first);
    expect(moveCell(cells, '2026-12-02', 'Home')).toBe(first);
    expect(moveCell(cells, '2026-12-02', 'End')).toBe(last);
    expect(moveCell(cells, last, 'ArrowRight')).toBe(null);
    expect(moveCell(cells, 'not-a-cell', 'ArrowRight')).toBe(null);
  });

  it('sends Home and End to the month\'s own first and last day', () => {
    const cells = monthCells(DECEMBER);
    // The grid starts on 30 November and ends on 3 January, but the month on
    // screen is December: Home is its 1st, End its 31st, never a neighbour.
    expect(moveCell(cells, '2026-12-04', 'Home', DECEMBER)).toBe('2026-12-01');
    expect(moveCell(cells, '2026-12-04', 'End', DECEMBER)).toBe('2026-12-31');
    expect(moveCell(cells, '2026-11-30', 'End', DECEMBER)).toBe('2026-12-31');
    expect(moveCell(cells, '2027-01-02', 'Home', DECEMBER)).toBe('2026-12-01');
    // A key with no cell in the month falls back to the grid's edges rather than
    // answering nothing.
    expect(moveCell(cells, '2026-12-04', 'Home', '2027-02')).toBe(cells[0]);
    expect(moveCell(cells, '2026-12-04', 'End', '2027-02')).toBe(cells[cells.length - 1]);
  });

  it('draws a 28, a 30 and a 31-day month without dropping or padding a day', () => {
    for (const [key, length] of [
      ['2026-02', 28],
      ['2026-11', 30],
      ['2026-12', 31],
    ] as const) {
      const cells = monthCells(key);
      const inside = cells.filter((cell) => isInMonth(cell, key));
      expect(inside).toHaveLength(length);
      // Monday-first: the first cell is a Monday and the last a Sunday, and each
      // row is one whole week of seven cells.
      for (const week of monthWeeks(key)) {
        expect(week).toHaveLength(7);
        expect(new Date(`${week[0]}T12:00:00`).getDay()).toBe(1);
        expect(new Date(`${week[6]}T12:00:00`).getDay()).toBe(0);
      }
    }
  });
});

describe('a month before anything is read', () => {
  it('draws every cell as unknown, not as an empty day', () => {
    const payload = emptyMonth(DECEMBER);
    expect(payload.known).toBe(false);
    expect(payload.days).toHaveLength(35);
    for (const entry of payload.days) {
      expect(entry.known).toBe(false);
      expect(entry.stats).toEqual({ plannedMinutes: 0, workedMinutes: 0 });
    }
  });

  it('does not call an unread month empty', () => {
    expect(isMonthEmpty(emptyMonth(DECEMBER))).toBe(false);
  });

  it('marks a day the read did not answer for as unknown, never as zero', () => {
    const payload = withUnknownCells(
      month({ month: DECEMBER, days: [day({ day: '2026-12-01' })] }),
    );
    expect(payload.days.find((entry) => entry.day === '2026-12-01')?.known).toBe(true);
    expect(payload.days.find((entry) => entry.day === '2026-12-02')?.known).toBe(false);
  });

  it('answers an unknown day for a cell the payload does not name', () => {
    const payload = month({ month: DECEMBER });
    const missing = monthDayOf(payload, '2027-01-09');
    expect(missing.known).toBe(false);
    expect(missing.day).toBe('2027-01-09');
  });
});

describe('the month twin bars', () => {
  it('scales both bars to the month, not to each cell', () => {
    const payload = month({
      month: DECEMBER,
      days: [
        day({ day: '2026-12-01', stats: { plannedMinutes: 60, workedMinutes: 30 } }),
        day({ day: '2026-12-02', stats: { plannedMinutes: 240, workedMinutes: 480 } }),
        day({ day: '2026-12-03', stats: { plannedMinutes: 0, workedMinutes: 0 } }),
      ],
    });
    const scale = monthBarScale(payload.days);
    expect(scale).toBe(480);

    const first = cellBarFractions({ plannedMinutes: 60, workedMinutes: 30 }, scale);
    expect(first.plannedPct).toBeCloseTo(12.5, 5);
    expect(first.workedPct).toBeCloseTo(6.25, 5);
    expect(first.ratio).toBe(0.5);

    // More work than planned reads longer, never past the full width.
    const second = cellBarFractions({ plannedMinutes: 240, workedMinutes: 480 }, scale);
    expect(second.plannedPct).toBe(50);
    expect(second.workedPct).toBe(100);
    expect(second.ratio).toBe(1);
  });

  it('draws an empty cell as two empty bars, not a division by zero', () => {
    const bars = cellBarFractions({ plannedMinutes: 0, workedMinutes: 0 }, 60);
    expect(bars).toEqual({ plannedPct: 0, workedPct: 0, ratio: null });
  });

  it('draws nothing at all for a day that was not read', () => {
    const bars = cellBarFractions({ plannedMinutes: 0, workedMinutes: 0 }, 60, false);
    expect(bars).toEqual({ plannedPct: 0, workedPct: 0, ratio: null });
  });

  it('keeps a zero scale usable', () => {
    expect(monthBarScale([])).toBe(1);
    expect(monthBarScale([day({ day: '2026-12-01' })])).toBe(1);
    expect(monthBarScale([unknownMonthDay('2026-12-01')])).toBe(1);
  });

  it('draws a planned day with no worked minutes as a full outline and no fill', () => {
    const bars = cellBarFractions({ plannedMinutes: 120, workedMinutes: 0 }, 120);
    expect(bars.plannedPct).toBe(100);
    expect(bars.workedPct).toBe(0);
    expect(bars.ratio).toBe(0);
  });
});

describe('what a month says about itself', () => {
  it('is empty when no cell planned anything, and only then', () => {
    const quiet = month({ month: DECEMBER });
    expect(isMonthEmpty(quiet)).toBe(true);

    const planned = month({
      month: DECEMBER,
      days: [day({ day: '2026-12-01', stats: { plannedMinutes: 30, workedMinutes: 0 } })],
    });
    expect(isMonthEmpty(planned)).toBe(false);
  });

  it('carries the seal, the note and the slips a cell draws', () => {
    const payload = month({
      month: DECEMBER,
      days: [
        day({ day: '2026-12-01', sealed: true }),
        day({ day: '2026-12-02', hasNote: true }),
        day({ day: '2026-12-03', slips: 2 }),
      ],
    });
    const byDay = new Map(payload.days.map((entry) => [entry.day, entry]));
    expect(byDay.get('2026-12-01')?.sealed).toBe(true);
    expect(byDay.get('2026-12-02')?.hasNote).toBe(true);
    expect(byDay.get('2026-12-03')?.slips).toBe(2);
  });
});
