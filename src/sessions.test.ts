import { describe, expect, it } from 'vitest';
import {
  blockCovering,
  elapsedSeconds,
  formatElapsed,
  resolveCurrentState,
} from './sessions';

const blocks = [
  { id: 'morning', startMin: 540, endMin: 600 },
  { id: 'midday', startMin: 660, endMin: 720 },
];

const session = { blockId: 'morning' };

describe('resolveCurrentState', () => {
  it('reads current when a session is open', () => {
    expect(resolveCurrentState(blocks, session, 1000)).toEqual({
      state: 'current',
      blockId: 'morning',
    });
  });

  it('lets current win over a block that covers the moment', () => {
    // Nothing is scheduled at 09:30 except the block that is being worked on.
    expect(resolveCurrentState(blocks, { blockId: 'midday' }, 570)).toEqual({
      state: 'current',
      blockId: 'midday',
    });
  });

  it('reads current for a running block that is not on this day', () => {
    // The block's window is not in this list, yet something runs. Saying
    // NOTHING SCHEDULED here would be a lie.
    expect(resolveCurrentState(blocks, { blockId: 'yesterday' }, 1000)).toEqual({
      state: 'current',
      blockId: 'yesterday',
    });
  });

  it('reads scheduled for the block covering this moment', () => {
    expect(resolveCurrentState(blocks, null, 570)).toEqual({
      state: 'scheduled',
      blockId: 'morning',
    });
  });

  it('includes the start minute and excludes the end minute', () => {
    expect(resolveCurrentState(blocks, null, 540)).toMatchObject({ blockId: 'morning' });
    expect(resolveCurrentState(blocks, null, 599)).toMatchObject({ blockId: 'morning' });
    expect(resolveCurrentState(blocks, null, 600)).toEqual({
      state: 'nothing',
      blockId: null,
    });
  });

  it('reads nothing when no block covers the moment', () => {
    expect(resolveCurrentState(blocks, null, 630)).toEqual({
      state: 'nothing',
      blockId: null,
    });
    expect(resolveCurrentState([], null, 0)).toEqual({ state: 'nothing', blockId: null });
  });

  it('names the earliest block when two cover the same minute', () => {
    const overlapping = [
      { id: 'later', startMin: 600, endMin: 660 },
      { id: 'earlier', startMin: 540, endMin: 660 },
    ];
    expect(blockCovering(overlapping, 620)?.id).toBe('earlier');
    expect(resolveCurrentState(overlapping, null, 620)).toEqual({
      state: 'scheduled',
      blockId: 'earlier',
    });
  });
});

describe('elapsedSeconds', () => {
  const start = '2026-12-04T09:00:00.000Z';

  it('counts whole seconds from the session start', () => {
    expect(elapsedSeconds(start, new Date('2026-12-04T09:01:30.500Z'))).toBe(90);
  });

  it('reads zero at the moment of the start', () => {
    expect(elapsedSeconds(start, new Date(start))).toBe(0);
  });

  it('reads zero when the clock is behind the start', () => {
    expect(elapsedSeconds(start, new Date('2026-12-04T08:59:00.000Z'))).toBe(0);
  });

  it('reads zero for a timestamp it cannot parse', () => {
    expect(elapsedSeconds('not a timestamp', new Date())).toBe(0);
  });
});

describe('formatElapsed', () => {
  it('reads hours, minutes and seconds', () => {
    expect(formatElapsed(0)).toBe('00:00:00');
    expect(formatElapsed(5)).toBe('00:00:05');
    expect(formatElapsed(61)).toBe('00:01:01');
    expect(formatElapsed(3661)).toBe('01:01:01');
  });

  it('keeps counting past a day instead of wrapping', () => {
    expect(formatElapsed(90_061)).toBe('25:01:01');
  });

  it('never shows a negative or fractional timer', () => {
    expect(formatElapsed(-30)).toBe('00:00:00');
    expect(formatElapsed(59.9)).toBe('00:00:59');
    expect(formatElapsed(Number.NaN)).toBe('00:00:00');
  });
});
