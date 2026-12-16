import { describe, expect, it } from 'vitest';
import type { DayPayload } from './api';
import {
  blockCovering,
  elapsedSeconds,
  formatElapsed,
  mergeSessionWrite,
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

  it('never recommends an interrupted block sent to backlog as Scheduled (#56)', () => {
    const withInterrupted = [
      { id: 'displaced', startMin: 1200, endMin: 1260, interrupted: true },
    ];
    expect(blockCovering(withInterrupted, 1215)).toBeNull();
    expect(resolveCurrentState(withInterrupted, null, 1215)).toEqual({
      state: 'nothing',
      blockId: null,
    });

    const alongsideActive = [
      { id: 'displaced', startMin: 1200, endMin: 1260, interrupted: true },
      { id: 'active', startMin: 1200, endMin: 1260 },
    ];
    expect(blockCovering(alongsideActive, 1215)?.id).toBe('active');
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

describe('resolveCurrentState with nothing to resolve against', () => {
  it('reads unknown when the page has no plan and no cache', () => {
    expect(resolveCurrentState([], null, 0, false)).toEqual({
      state: 'unknown',
      blockId: null,
    });
  });

  it('reads unknown even when a block would otherwise cover the moment', () => {
    // The blocks are known but the session state is not: saying SCHEDULED would
    // claim nothing is running, and the page cannot know that.
    expect(resolveCurrentState(blocks, null, 570, false)).toEqual({
      state: 'unknown',
      blockId: null,
    });
  });

  it('reads unknown when an open session failed validation', () => {
    // parseDayPayload dropped it, so the rule is handed null and no trust.
    expect(resolveCurrentState(blocks, null, 570, false).blockId).toBeNull();
    expect(resolveCurrentState(blocks, { blockId: 'morning' }, 1000, false)).toEqual({
      state: 'unknown',
      blockId: null,
    });
  });

  it('tells all four states apart', () => {
    expect(resolveCurrentState(blocks, null, 570, false).state).toBe('unknown');
    expect(resolveCurrentState(blocks, { blockId: 'morning' }, 1000).state).toBe('current');
    expect(resolveCurrentState(blocks, null, 570).state).toBe('scheduled');
    expect(resolveCurrentState(blocks, null, 630).state).toBe('nothing');
  });
});

const todayPlan: DayPayload = {
  date: '2026-12-05',
  dayStart: '2026-12-05T00:00:00.000Z',
  dayEnd: '2026-12-06T00:00:00.000Z',
  blocks: [
    {
      id: 'today-block',
      taskId: null,
      ideaId: null,
      day: '2026-12-05',
      startMin: 60,
      endMin: 120,
      title: 'Today',
      conflict: false,
      plannedMinutes: 60,
      workedMinutes: 0,
      coverage: 0,
      outcome: 'missed',
    },
  ],
  sessions: [],
  openSession: null,
  markedOff: false,
  sealed: false,
  stats: { plannedMinutes: 60, workedMinutes: 0 },
  generatedAt: '2026-12-05T05:30:00.000Z',
};

const yesterdayPlan: DayPayload = {
  date: '2026-12-04',
  dayStart: '2026-12-04T00:00:00.000Z',
  dayEnd: '2026-12-05T00:00:00.000Z',
  blocks: [],
  sessions: [
    {
      id: 'session-1',
      blockId: 'late-block',
      day: '2026-12-04',
      startedAt: '2026-12-05T04:30:00.000Z',
      stoppedAt: '2026-12-05T05:10:00.000Z',
      minutes: 40,
    },
  ],
  openSession: null,
  markedOff: false,
  sealed: false,
  stats: { plannedMinutes: 0, workedMinutes: 40 },
  generatedAt: '2026-12-05T05:10:00.000Z',
};

describe('mergeSessionWrite', () => {
  it('takes the answer whole when it is for the day on screen', () => {
    expect(mergeSessionWrite(todayPlan, { ...todayPlan, generatedAt: 'later' })).toMatchObject({
      date: '2026-12-05',
      generatedAt: 'later',
    });
  });

  it('keeps today’s plan when a stop answers for the day the session began', () => {
    // 04:30 on the 5th is still the 4th's day; the stop at 05:10 answers for
    // 2026-12-04 while the page shows 2026-12-05. Adopting that payload would
    // replace today's grid with yesterday's.
    const merged = mergeSessionWrite(todayPlan, yesterdayPlan);

    expect(merged.date).toBe('2026-12-05');
    expect(merged.blocks).toEqual(todayPlan.blocks);
    expect(merged.sessions).toEqual([]);
    expect(merged.stats).toEqual(todayPlan.stats);
    // The one fact that crosses days is the open session.
    expect(merged.openSession).toBeNull();
  });

  it('carries a running session on another day into today’s strip', () => {
    const running: DayPayload = {
      ...yesterdayPlan,
      openSession: {
        id: 'session-2',
        blockId: 'late-block',
        day: '2026-12-04',
        startedAt: '2026-12-05T04:30:00.000Z',
        title: 'Late',
      },
    };

    const merged = mergeSessionWrite(todayPlan, running);
    expect(merged.date).toBe('2026-12-05');
    expect(merged.openSession).toMatchObject({ blockId: 'late-block', day: '2026-12-04' });
    // And the strip reads CURRENT rather than NOTHING SCHEDULED.
    expect(resolveCurrentState(merged.blocks, merged.openSession, 0).state).toBe('current');
  });
});
