import { describe, expect, it } from 'vitest';
import { formatDayMinutes, formatWindow, isGridMinute, minutesFromClock } from './time';

describe('formatDayMinutes', () => {
  it('counts from the start of the day, not midnight', () => {
    expect(formatDayMinutes(0)).toBe('05:00');
    expect(formatDayMinutes(420)).toBe('12:00');
    expect(formatDayMinutes(1439)).toBe('04:59');
  });

  it('wraps past midnight without moving the offset', () => {
    expect(formatDayMinutes(1260)).toBe('02:00');
  });
});

describe('formatWindow', () => {
  it('writes both edges', () => {
    expect(formatWindow(480, 540)).toBe('13:00 – 14:00');
  });
});

describe('minutesFromClock', () => {
  it('reads a clock time as an offset from 05:00', () => {
    expect(minutesFromClock('05:00')).toBe(0);
    expect(minutesFromClock('12:00')).toBe(420);
    expect(minutesFromClock('04:59')).toBe(1439);
  });

  it('is null for anything that is not a clock time', () => {
    expect(minutesFromClock('')).toBeNull();
    expect(minutesFromClock('24:00')).toBeNull();
    expect(minutesFromClock('12:60')).toBeNull();
    expect(minutesFromClock('noon')).toBeNull();
  });
});

describe('isGridMinute', () => {
  it('accepts the quarter hour and nothing between', () => {
    expect(isGridMinute(0)).toBe(true);
    expect(isGridMinute(480)).toBe(true);
    expect(isGridMinute(485)).toBe(false);
    expect(isGridMinute(Number.NaN)).toBe(false);
  });
});
