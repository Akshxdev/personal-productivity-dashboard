import { describe, expect, it } from 'vitest';
import { dayBounds, dayOf, isDayKey, minutesSinceDayStart } from './day.mjs';

// A fixed local timezone is assumed: dates are built from explicit local
// components, so the tests pass in any zone the machine happens to use.
describe('dayOf', () => {
  it('keeps 23:59 on the day it belongs to', () => {
    expect(dayOf(new Date(2026, 11, 4, 23, 59, 0))).toBe('2026-12-04');
  });

  it('starts the new day at 00:00', () => {
    expect(dayOf(new Date(2026, 11, 5, 0, 0, 0))).toBe('2026-12-05');
  });

  it('stays on the new day at 00:01', () => {
    expect(dayOf(new Date(2026, 11, 5, 0, 1, 0))).toBe('2026-12-05');
  });

  it('keeps 00:30 on the calendar date it belongs to', () => {
    expect(dayOf(new Date(2026, 11, 5, 0, 30, 0))).toBe('2026-12-05');
  });

  it('keeps 04:59 on the calendar date it belongs to', () => {
    expect(dayOf(new Date(2026, 11, 5, 4, 59, 0))).toBe('2026-12-05');
  });

  it('crosses a month and year boundary forwards', () => {
    expect(dayOf(new Date(2026, 11, 31, 23, 59, 0))).toBe('2026-12-31');
    expect(dayOf(new Date(2027, 0, 1, 0, 0, 0))).toBe('2027-01-01');
  });

  it('rejects an invalid date', () => {
    expect(() => dayOf(new Date(Number.NaN))).toThrow(TypeError);
  });
});

describe('minutesSinceDayStart', () => {
  it('is zero at the boundary', () => {
    expect(minutesSinceDayStart(new Date(2026, 11, 5, 0, 0, 0))).toBe(0);
  });

  it('counts the small hours from midnight', () => {
    expect(minutesSinceDayStart(new Date(2026, 11, 5, 0, 30, 0))).toBe(30);
    expect(minutesSinceDayStart(new Date(2026, 11, 5, 4, 59, 0))).toBe(4 * 60 + 59);
  });

  it('counts a normal evening', () => {
    expect(minutesSinceDayStart(new Date(2026, 11, 4, 23, 59, 0))).toBe(23 * 60 + 59);
  });
});

describe('isDayKey', () => {
  it('accepts real calendar dates only', () => {
    expect(isDayKey('2026-12-04')).toBe(true);
    expect(isDayKey('2026-02-30')).toBe(false);
    expect(isDayKey('2026-13-01')).toBe(false);
    expect(isDayKey('4 December 2026')).toBe(false);
    expect(isDayKey('')).toBe(false);
  });
});

describe('dayBounds', () => {
  it('brackets the day at 00:00 local time', () => {
    const { start, end } = dayBounds('2026-12-04');
    expect([start.getHours(), start.getMinutes()]).toEqual([0, 0]);
    expect([end.getHours(), end.getMinutes()]).toEqual([0, 0]);
    expect(start.getDate()).toBe(4);
    expect(end.getDate()).toBe(5);
    expect(end.getTime() - start.getTime()).toBe(24 * 60 * 60 * 1000);
  });
});
