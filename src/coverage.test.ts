import { describe, expect, it } from 'vitest';
import { coverageLabel, formatCoverage, formatDuration } from './coverage';

describe('formatDuration', () => {
  it('reads as whole minutes and hours', () => {
    expect(formatDuration(0)).toBe('0m');
    expect(formatDuration(45)).toBe('45m');
    expect(formatDuration(60)).toBe('1h');
    expect(formatDuration(135)).toBe('2h 15m');
    expect(formatDuration(1440)).toBe('24h');
  });

  it('treats a corrupt figure as no time rather than a negative duration', () => {
    expect(formatDuration(Number.NaN)).toBe('0m');
    expect(formatDuration(-30)).toBe('0m');
  });
});

describe('formatCoverage', () => {
  it('rounds to whole percent and clamps to one block', () => {
    expect(formatCoverage(0)).toBe('0%');
    expect(formatCoverage(0.5)).toBe('50%');
    expect(formatCoverage(0.9)).toBe('90%');
    expect(formatCoverage(1)).toBe('100%');
    expect(formatCoverage(1.4)).toBe('100%');
    expect(formatCoverage(2 / 3)).toBe('67%');
  });

  it('stays unknown for a cached block from before coverage existed', () => {
    expect(formatCoverage(null)).toBeNull();
  });
});

describe('coverageLabel', () => {
  it('pairs the percentage with its band', () => {
    expect(coverageLabel(0.5, 'partial')).toBe('50% · partial');
    expect(coverageLabel(0.9, 'done')).toBe('90% · done');
    expect(coverageLabel(0, 'missed')).toBe('0% · missed');
  });

  it('says nothing when either half is unknown', () => {
    expect(coverageLabel(null, 'done')).toBeNull();
    expect(coverageLabel(0.5, null)).toBeNull();
  });
});
