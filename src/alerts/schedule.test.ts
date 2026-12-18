import { describe, expect, it } from 'vitest';
import type { OpenSession } from '../api';
import {
  ALERT_LEDGER_KEY,
  DEFAULT_ALERT_SETTINGS,
  alertKey,
  claimAlert,
  createTicker,
  dueInstants,
  readLedger,
  readSettings,
  scheduleDay,
  writeSettings,
  type AlertBlock,
  type AlertStorage,
} from './schedule';

/**
 * The rules tests. No browser, no clock: the plan, the running session and the
 * instant are handed in, and the ticker answers with what it fired. Two tickers
 * over one backing object are two tabs over one `localStorage`.
 */

const DAY_START = '2026-12-07T00:00:00.000Z';

/** An instant on the day, in the UTC day the fixtures use. */
function at(hour: number, minute = 0, second = 0): number {
  return Date.UTC(2026, 11, 7, hour, minute, second);
}

const block: AlertBlock = {
  id: 'block-1',
  title: 'Write the report',
  startMin: 10 * 60,
  endMin: 11 * 60,
};

function memoryStore(backing: Record<string, string> = {}): AlertStorage {
  return {
    getItem: (key) => backing[key] ?? null,
    setItem: (key, value) => {
      backing[key] = value;
    },
  };
}

function session(startedAt: string): OpenSession {
  return {
    id: 'session-1',
    blockId: 'block-1',
    day: '2026-12-07',
    startedAt,
    title: null,
  };
}

describe('scheduleDay', () => {
  it('owes a start and an end per block, and one check-in per running session', () => {
    const scheduled = scheduleDay({
      blocks: [block],
      dayStart: DAY_START,
      session: session(new Date(at(10, 0)).toISOString()),
    });

    expect(scheduled.map((alert) => alert.type)).toEqual([
      'block-start',
      'session-checkin',
      'block-end',
    ]);
    expect(scheduled[0]?.triggerTs).toBe(at(10, 0));
    expect(scheduled[1]?.triggerTs).toBe(at(10, 25));
    expect(scheduled[2]?.triggerTs).toBe(at(11, 0));
  });

  it('has no check-in when the session began before the block', () => {
    const scheduled = scheduleDay({
      blocks: [block],
      dayStart: DAY_START,
      session: session(new Date(at(9, 0)).toISOString()),
    });
    // 09:25 is before the block, and clamping it to 10:00 would double the
    // start alert rather than add a check-in.
    expect(scheduled.some((alert) => alert.type === 'session-checkin')).toBe(false);
  });

  it('has no check-in when the block ends before the check-in would', () => {
    const short: AlertBlock = { ...block, endMin: 10 * 60 + 20 };
    const scheduled = scheduleDay({
      blocks: [short],
      dayStart: DAY_START,
      session: session(new Date(at(10, 0)).toISOString()),
    });

    expect(scheduled.some((alert) => alert.type === 'session-checkin')).toBe(false);
  });

  it('has nothing to schedule before the day is known', () => {
    expect(scheduleDay({ blocks: [block], dayStart: null, session: null })).toEqual([]);
  });

  it('moves the identity with the block', () => {
    const start = alertKey('block-start', block.id, at(10, 0));
    const later = alertKey('block-start', block.id, at(10, 15));
    expect(later).not.toBe(start);
  });

  it('treats a trigger older than the window as not due', () => {
    const scheduled = scheduleDay({ blocks: [block], dayStart: DAY_START, session: null });
    expect(dueInstants(scheduled, at(9, 59))).toEqual([]);
    expect(dueInstants(scheduled, at(10, 0, 30))).toHaveLength(1);
    expect(dueInstants(scheduled, at(10, 2))).toEqual([]);
  });

  it('does not read a malformed day start as midnight', () => {
    expect(scheduleDay({ blocks: [block], dayStart: 'not-a-day', session: null })).toEqual([]);
  });

  it('omits a block that interruption sent to the backlog', () => {
    const displaced: AlertBlock = { ...block, id: 'displaced', interrupted: true };
    const scheduled = scheduleDay({
      blocks: [block, displaced],
      dayStart: DAY_START,
      session: null,
    });

    expect(scheduled.map((alert) => alert.blockId)).toEqual([block.id, block.id]);
  });
});

describe('the ticker', () => {
  it('fires a block that starts in one minute, once', () => {
    const ticker = createTicker(memoryStore());

    expect(
      ticker.tick({ blocks: [block], dayStart: DAY_START, session: null, now: at(9, 59) }).fired,
    ).toEqual([]);

    const fired = ticker.tick({
      blocks: [block],
      dayStart: DAY_START,
      session: null,
      now: at(10, 0, 20),
    }).fired;

    expect(fired).toHaveLength(1);
    expect(fired[0]?.type).toBe('block-start');
    expect(fired[0]?.blockId).toBe(block.id);
    expect(fired[0]?.title).toBe(block.title);

    // The same tick again, and a later one inside the window, say nothing.
    expect(
      ticker.tick({ blocks: [block], dayStart: DAY_START, session: null, now: at(10, 0, 20) })
        .fired,
    ).toEqual([]);
    expect(
      ticker.tick({ blocks: [block], dayStart: DAY_START, session: null, now: at(10, 1) }).fired,
    ).toEqual([]);
  });

  it('fires once across two tabs that share localStorage', () => {
    const backing: Record<string, string> = {};
    const tabOne = createTicker(memoryStore(backing));
    const tabTwo = createTicker(memoryStore(backing));

    // Both pages are open before the block starts.
    tabOne.tick({ blocks: [block], dayStart: DAY_START, session: null, now: at(9, 59) });
    tabTwo.tick({ blocks: [block], dayStart: DAY_START, session: null, now: at(9, 59) });

    const first = tabOne.tick({
      blocks: [block],
      dayStart: DAY_START,
      session: null,
      now: at(10, 0, 5),
    });
    const second = tabTwo.tick({
      blocks: [block],
      dayStart: DAY_START,
      session: null,
      now: at(10, 0, 5),
    });

    expect(first.fired.length + second.fired.length).toBe(1);
    expect(readLedger(memoryStore(backing))).toHaveProperty(
      alertKey('block-start', block.id, at(10, 0)),
    );
  });

  it('does not fire a late start for a block that opened under way', () => {
    const ticker = createTicker(memoryStore());
    const result = ticker.tick({
      blocks: [block],
      dayStart: DAY_START,
      session: null,
      now: at(10, 10),
    });

    expect(result.fired).toEqual([]);
    expect(result.catchUp?.blockId).toBe(block.id);
    expect(result.catchUp?.catchUp).toBe(true);
    expect(result.catchUp?.triggerTs).toBe(at(10, 0));

    // The catch-up is about opening the page: one line, once.
    expect(
      ticker.tick({ blocks: [block], dayStart: DAY_START, session: null, now: at(10, 10, 15) })
        .catchUp,
    ).toBeNull();
    // And the start it stood in for is never announced late.
    expect(
      ticker.tick({ blocks: [block], dayStart: DAY_START, session: null, now: at(10, 10, 30) })
        .fired,
    ).toEqual([]);
  });

  it('announces the end and the session check-in at their own instants', () => {
    const running = session(new Date(at(10, 0)).toISOString());
    const ticker = createTicker(memoryStore());

    ticker.tick({ blocks: [block], dayStart: DAY_START, session: running, now: at(9, 59) });

    const checkin = ticker.tick({
      blocks: [block],
      dayStart: DAY_START,
      session: running,
      now: at(10, 25, 10),
    }).fired;
    expect(checkin).toHaveLength(1);
    expect(checkin[0]?.type).toBe('session-checkin');
    expect(checkin[0]?.sessionId).toBe('session-1');

    const ended = ticker.tick({
      blocks: [block],
      dayStart: DAY_START,
      session: running,
      now: at(11, 0, 10),
    }).fired;
    expect(ended).toHaveLength(1);
    expect(ended[0]?.type).toBe('block-end');
  });

  it('fires at a moved block’s new time, not the old one', () => {
    const ticker = createTicker(memoryStore());
    ticker.tick({ blocks: [block], dayStart: DAY_START, session: null, now: at(10, 0, 10) });

    const moved: AlertBlock = { ...block, startMin: 11 * 60, endMin: 12 * 60 };
    const fired = ticker.tick({
      blocks: [moved],
      dayStart: DAY_START,
      session: null,
      now: at(11, 0, 10),
    }).fired;

    expect(fired).toHaveLength(1);
    expect(fired[0]?.triggerTs).toBe(at(11, 0));
  });

  it('says nothing on a sealed day', () => {
    const ticker = createTicker(memoryStore());
    expect(
      ticker.tick({
        blocks: [block],
        dayStart: DAY_START,
        session: null,
        now: at(10, 0, 5),
        sealed: true,
      }),
    ).toEqual({ fired: [], catchUp: null });
  });

  it('does not announce an interrupted block as under way on the first tick', () => {
    const displaced: AlertBlock = {
      ...block,
      id: 'displaced',
      startMin: 9 * 60,
      endMin: 10 * 60,
      interrupted: true,
    };
    const ticker = createTicker(memoryStore());
    const result = ticker.tick({
      blocks: [displaced],
      dayStart: DAY_START,
      session: null,
      now: at(9, 30),
    });

    expect(result.fired).toEqual([]);
    expect(result.catchUp).toBeNull();
  });

  it('waits for the day to be known before spending the catch-up', () => {
    const ticker = createTicker(memoryStore());
    expect(
      ticker.tick({ blocks: [block], dayStart: null, session: null, now: at(10, 10) }),
    ).toEqual({ fired: [], catchUp: null });

    const known = ticker.tick({
      blocks: [block],
      dayStart: DAY_START,
      session: null,
      now: at(10, 10, 15),
    });
    expect(known.catchUp?.blockId).toBe(block.id);
  });
});

describe('the ledger and the switches', () => {
  it('prunes entries older than its window', () => {
    const store = memoryStore();
    claimAlert(store, 'block-start:old:1', 0);

    expect(claimAlert(store, 'block-start:new:2', 3 * 24 * 60 * 60 * 1000)).toBe(true);
    const ledger = readLedger(store);
    expect(ledger).not.toHaveProperty('block-start:old:1');
    expect(ledger).toHaveProperty('block-start:new:2');
  });

  it('claims once and then reports the key as taken', () => {
    const store = memoryStore();
    expect(claimAlert(store, 'block-end:block-1:1', 1)).toBe(true);
    expect(claimAlert(store, 'block-end:block-1:1', 2)).toBe(false);
    expect(Object.keys(readLedger(store))).toEqual(['block-end:block-1:1']);
  });

  it('falls back to the defaults on a malformed settings file', () => {
    const store = memoryStore({ [ALERT_LEDGER_KEY]: '{not json' });
    expect(readSettings(store)).toEqual(DEFAULT_ALERT_SETTINGS);
    expect(readLedger(store)).toEqual({});
  });

  it('round-trips the two switches', () => {
    const store = memoryStore();
    writeSettings(store, { enabled: false, sound: true });
    expect(readSettings(store)).toEqual({ enabled: false, sound: true });
  });
});
