import { describe, expect, it } from 'vitest';
import { formatDayMinutes, formatWindow, isGridMinute, minutesFromClock } from './time';

describe('formatDayMinutes', () => {
  it('counts from the start of the day, which is midnight', () => {
    expect(formatDayMinutes(0)).toBe('00:00');
    expect(formatDayMinutes(720)).toBe('12:00');
    expect(formatDayMinutes(1439)).toBe('23:59');
  });

  it('labels the closing edge of the grid as the next midnight', () => {
    expect(formatDayMinutes(1440)).toBe('00:00');
  });
});

describe('formatWindow', () => {
  it('writes both edges', () => {
    expect(formatWindow(480, 540)).toBe('08:00 – 09:00');
  });
});

describe('minutesFromClock', () => {
  it('reads a clock time as an offset from midnight', () => {
    expect(minutesFromClock('00:00')).toBe(0);
    expect(minutesFromClock('12:00')).toBe(720);
    expect(minutesFromClock('23:59')).toBe(1439);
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
