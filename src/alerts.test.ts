import { describe, expect, it } from 'vitest';
import {
  FOCUS_CHOICES,
  alertKey,
  alertText,
  deliverAlert,
  dueAlerts,
  emptyLedger,
  firedSet,
  focusDone,
  focusDoneKey,
  focusRemainingSeconds,
  formatCountdown,
  isMutedOn,
  markAlertFired,
  muteDay,
  nextAlert,
  parseAlertLedger,
  parseAlertSettings,
  pendingAlerts,
  preAlertMinute,
  resolveFocusPlan,
  unmuteDay,
  withTone,
  DEFAULT_ALERT_SETTINGS,
  FOCUS_GRACE_SECONDS,
  PRE_ALERT_MINUTES,
  START_ALERT_GRACE_MINUTES,
  type AlertBlock,
  type DueAlert,
} from './alerts';

/**
 * The alert rules are the ticket's rules, so these tests are the ticket:
 * fifteen minutes early, a start alert at every boundary including the one
 * between two back-to-back blocks, no early warning for a short block, nothing
 * on a sealed day, for a block already started, or for time that was moved
 * away — and each alert exactly once.
 */

function block(id: string, startMin: number, endMin: number, title = id): AlertBlock {
  return { id, startMin, endMin, title };
}

/** Every day here starts at 00:00, so minute 600 is 10:00. */
const long = block('long', 600, 660, 'Write the report');

function keys(alerts: readonly DueAlert[]): string[] {
  return alerts.map((alert) => alert.key);
}

function must<T>(value: T | null): T {
  if (value === null) throw new Error('expected a value');
  return value;
}

describe('dueAlerts', () => {
  it('warns fifteen minutes before a block starts and names it', () => {
    const due = dueAlerts({ blocks: [long], nowMinutes: 585 });

    expect(due).toHaveLength(1);
    expect(due[0]).toMatchObject({
      kind: 'pre',
      blockId: 'long',
      title: 'Write the report',
      startMin: 600,
      endMin: 660,
      dueMin: 585,
      leadMinutes: PRE_ALERT_MINUTES,
      minutesAway: 15,
    });
  });

  it('does not warn before the fifteen-minute mark, and stops warning once the block starts', () => {
    expect(dueAlerts({ blocks: [long], nowMinutes: 584.9 })).toEqual([]);
    expect(dueAlerts({ blocks: [long], nowMinutes: 585 })).toHaveLength(1);
    expect(dueAlerts({ blocks: [long], nowMinutes: 599.9 })).toHaveLength(1);
    // At the boundary the warning is over and the start alert takes its place.
    const atStart = dueAlerts({ blocks: [long], nowMinutes: 600 });
    expect(atStart.map((alert) => alert.kind)).toEqual(['start']);
  });

  it('fires the warning once per block, even as the clock keeps ticking', () => {
    const first = dueAlerts({ blocks: [long], nowMinutes: 585 });
    expect(first).toHaveLength(1);

    const ledger = markAlertFired(emptyLedger('2026-12-05'), keys(first)[0] as string);
    const fired = firedSet(ledger);

    for (const now of [586, 590, 599, 599.9]) {
      expect(dueAlerts({ blocks: [long], nowMinutes: now, fired })).toEqual([]);
    }
  });

  it('announces the second of two back-to-back blocks at the shared boundary', () => {
    const first = block('first', 540, 600, 'First');
    const second = block('second', 600, 660, 'Second');

    // At 10:00 the first block ends and the second begins. Exactly one alert,
    // for the block that is starting; the one that just ended is not announced.
    const due = dueAlerts({ blocks: [first, second], nowMinutes: 600 });
    expect(due).toHaveLength(1);
    expect(due[0]).toMatchObject({ kind: 'start', blockId: 'second', title: 'Second' });

    // And the first block's own warning was its own key, not the second's.
    expect(alertKey('first', 'pre', 540)).not.toBe(alertKey('second', 'pre', 600));
  });

  it('keeps the second warning of a back-to-back pair when the first already alerted', () => {
    const first = block('first', 540, 600, 'First');
    const second = block('second', 600, 660, 'Second');

    // 09:45 is the second block's warning minute (the first block's was 09:30
    // and is gone), so exactly one alert is due and the start at 10:00 still is.
    const both = dueAlerts({ blocks: [first, second], nowMinutes: 585 });
    expect(both.map((alert) => alert.blockId)).toEqual(['second']);

    const fired = firedSet(markAlertFired(emptyLedger('2026-12-05'), keys(both)[0] as string));
    // At the boundary, the second block still gets its start alert.
    expect(dueAlerts({ blocks: [first, second], nowMinutes: 600, fired })).toMatchObject([
      { kind: 'start', blockId: 'second' },
    ]);
  });

  it('alerts a short block at its start instead of early', () => {
    const short = block('short', 615, 630, 'Standup'); // 15 minutes

    expect(dueAlerts({ blocks: [short], nowMinutes: 600 })).toEqual([]);
    expect(dueAlerts({ blocks: [short], nowMinutes: 614 })).toEqual([]);
    expect(dueAlerts({ blocks: [short], nowMinutes: 615 })).toMatchObject([
      { kind: 'start', blockId: 'short', dueMin: 615, leadMinutes: 0 },
    ]);
  });

  it('treats exactly thirty minutes as long enough to warn, and 29 as short', () => {
    const halfHour = block('half', 600, 630);
    const shorter = block('shorter', 600, 629);

    expect(preAlertMinute(halfHour)).toBe(585);
    expect(preAlertMinute(shorter)).toBeNull();
    expect(dueAlerts({ blocks: [shorter], nowMinutes: 585 })).toEqual([]);
    expect(dueAlerts({ blocks: [shorter], nowMinutes: 600 })).toHaveLength(1);
  });

  it('has no warning for a block at the very top of the day', () => {
    const top = block('top', 5, 65);
    expect(preAlertMinute(top)).toBeNull();
    expect(dueAlerts({ blocks: [top], nowMinutes: 10 })).toEqual([]);
  });

  it('says nothing on a sealed day', () => {
    expect(dueAlerts({ blocks: [long], nowMinutes: 585, sealed: true })).toEqual([]);
    expect(dueAlerts({ blocks: [long], nowMinutes: 600, sealed: true })).toEqual([]);
    expect(nextAlert({ blocks: [long], nowMinutes: 500, sealed: true })).toBeNull();
  });

  it('says nothing when the running session could not be read', () => {
    // The page cannot tell which block is under way, so it announces none.
    expect(dueAlerts({ blocks: [long], nowMinutes: 585, unknown: true })).toEqual([]);
    expect(nextAlert({ blocks: [long], nowMinutes: 500, unknown: true })).toBeNull();
  });

  it('warns with the time actually left when the page opens mid-warning', () => {
    // Opened at 14:57 for a 15:00 block: still in time, three minutes left.
    const due = dueAlerts({ blocks: [long], nowMinutes: 597 });
    expect(due).toMatchObject([{ kind: 'pre', minutesAway: 3, leadMinutes: PRE_ALERT_MINUTES }]);
    expect(alertText(due[0] as DueAlert).title).toBe('Write the report starts in 3 minutes');
  });

  it('still warns in the last minute, and never for a gone block', () => {
    expect(dueAlerts({ blocks: [long], nowMinutes: 599.5 })).toMatchObject([
      { kind: 'pre', minutesAway: 1 },
    ]);
    expect(alertText(dueAlerts({ blocks: [long], nowMinutes: 599.5 })[0] as DueAlert).title).toBe(
      'Write the report starts in 1 minute',
    );
    expect(dueAlerts({ blocks: [long], nowMinutes: 600.5 })).toMatchObject([{ kind: 'start' }]);
  });

  it('says nothing for a day muted by the person', () => {
    expect(dueAlerts({ blocks: [long], nowMinutes: 585, muted: true })).toEqual([]);
    expect(dueAlerts({ blocks: [long], nowMinutes: 600, muted: true })).toEqual([]);
  });

  it('does not alert for a block a session has already been started on', () => {
    const started = new Set(['long']);
    expect(dueAlerts({ blocks: [long], nowMinutes: 585, startedBlockIds: started })).toEqual([]);
    expect(dueAlerts({ blocks: [long], nowMinutes: 600, startedBlockIds: started })).toEqual([]);
  });

  it('does not alert late for a block that already started while the page was closed', () => {
    // Five minutes after the boundary is not "starting now".
    const late = 600 + START_ALERT_GRACE_MINUTES + 3;
    expect(dueAlerts({ blocks: [long], nowMinutes: late })).toEqual([]);
  });

  it('still announces a start a few seconds after the boundary', () => {
    expect(dueAlerts({ blocks: [long], nowMinutes: 600.4 })).toHaveLength(1);
  });

  it('does not alert for a block that was rescheduled away', () => {
    // The block is gone from the plan; its old key cannot make it reappear.
    expect(dueAlerts({ blocks: [], nowMinutes: 585 })).toEqual([]);

    const moved = block('long', 645, 705, 'Write the report');
    const movedKey = alertKey('long', 'pre', 645);
    expect(dueAlerts({ blocks: [moved], nowMinutes: 585 })).toEqual([]);
    // The old warning's ledger entry does not silence the new time.
    expect(
      dueAlerts({
        blocks: [moved],
        nowMinutes: 630,
        fired: new Set([alertKey('long', 'pre', 600)]),
      }),
    ).toMatchObject([{ kind: 'pre', key: movedKey }]);
  });
});

describe('pendingAlerts', () => {
  it('lists every future alert in order, for the extension worker to own', () => {
    const later = block('later', 660, 720, 'Later block');
    const pending = pendingAlerts({ blocks: [long, later], nowMinutes: 500 });

    expect(pending.map((alert) => [alert.blockId, alert.kind, alert.dueMin])).toEqual([
      ['long', 'pre', 585],
      ['long', 'start', 600],
      ['later', 'pre', 645],
      ['later', 'start', 660],
    ]);
  });

  it('schedules only what is still ahead and not already fired', () => {
    // At the warning minute the warning belongs to the page; only the start is
    // still worth an alarm.
    expect(pendingAlerts({ blocks: [long], nowMinutes: 585 }).map((a) => a.kind)).toEqual([
      'start',
    ]);

    expect(
      pendingAlerts({
        blocks: [long],
        nowMinutes: 500,
        fired: new Set([alertKey('long', 'pre', 600)]),
      }).map((a) => a.kind),
    ).toEqual(['start']);
  });

  it('schedules nothing for a block already started, a short block’s warning, or a quiet day', () => {
    expect(
      pendingAlerts({ blocks: [long], nowMinutes: 500, startedBlockIds: new Set(['long']) }),
    ).toEqual([]);

    const short = block('short', 615, 630, 'Standup');
    expect(pendingAlerts({ blocks: [short], nowMinutes: 500 }).map((a) => a.kind)).toEqual([
      'start',
    ]);

    expect(pendingAlerts({ blocks: [long], nowMinutes: 500, sealed: true })).toEqual([]);
    expect(pendingAlerts({ blocks: [long], nowMinutes: 500, muted: true })).toEqual([]);
    expect(pendingAlerts({ blocks: [long], nowMinutes: 500, unknown: true })).toEqual([]);
  });
});

describe('nextAlert', () => {
  it('names the warning first, then the start once the warning is spent', () => {
    const first = nextAlert({ blocks: [long], nowMinutes: 500 });
    expect(first).toMatchObject({ kind: 'pre', dueMin: 585 });

    const afterWarning = nextAlert({
      blocks: [long],
      nowMinutes: 500,
      fired: new Set([alertKey('long', 'pre', 600)]),
    });
    expect(afterWarning).toMatchObject({ kind: 'start', dueMin: 600 });
  });

  it('has nothing left for a block already under way', () => {
    expect(nextAlert({ blocks: [long], nowMinutes: 601 })).toBeNull();
  });
});

describe('the alert ledger', () => {
  it('marks a key once and keeps its order', () => {
    const first = markAlertFired(emptyLedger('2026-12-05'), 'a:pre:600');
    const twice = markAlertFired(first, 'a:pre:600');
    const second = markAlertFired(twice, 'b:start:660');

    expect(first).toBe(twice);
    expect(second.fired).toEqual(['a:pre:600', 'b:start:660']);
  });

  it('reads another day or a malformed file as an empty ledger', () => {
    expect(parseAlertLedger({ day: '2026-12-04', fired: ['x'] }, '2026-12-05')).toEqual({
      day: '2026-12-05',
      fired: [],
    });
    expect(parseAlertLedger(null, '2026-12-05')).toEqual(emptyLedger('2026-12-05'));
    expect(parseAlertLedger({ day: '2026-12-05', fired: [1, 'ok', 'ok'] }, '2026-12-05')).toEqual({
      day: '2026-12-05',
      fired: ['ok'],
    });
  });
});

describe('alert settings', () => {
  it('defaults the tone to off', () => {
    expect(DEFAULT_ALERT_SETTINGS.tone).toBe(false);
    expect(parseAlertSettings(null).tone).toBe(false);
    expect(parseAlertSettings({ tone: 'yes' }).tone).toBe(false);
    expect(parseAlertSettings({ tone: true }).tone).toBe(true);
  });

  it('mutes one day and is audible again the next', () => {
    const muted = muteDay(DEFAULT_ALERT_SETTINGS, '2026-12-05');
    expect(isMutedOn(muted, '2026-12-05')).toBe(true);
    expect(isMutedOn(muted, '2026-12-06')).toBe(false);
    expect(isMutedOn(unmuteDay(muted), '2026-12-05')).toBe(false);
  });

  it('keeps the tone choice when the day is muted', () => {
    const settings = muteDay(withTone(DEFAULT_ALERT_SETTINGS, true), '2026-12-05');
    expect(settings.tone).toBe(true);
  });
});

describe('the focus countdown', () => {
  const session = {
    id: 'session-1',
    startedAt: '2026-12-05T14:00:00.000Z',
    title: 'Write the report',
    blockId: 'long',
  };
  const dayStart = '2026-12-05T00:00:00.000Z';
  const running = { startMin: 840, endMin: 960 }; // 14:00–16:00

  it('counts down to the chosen length from the session start, not from now', () => {
    const plan = resolveFocusPlan({ session, block: running, dayStart, minutes: 25 });
    expect(plan?.endsAt).toBe('2026-12-05T14:25:00.000Z');
    expect(plan?.fromBlock).toBe(false);
  });

  it('uses the running block end when no length was chosen', () => {
    const plan = resolveFocusPlan({ session, block: running, dayStart, minutes: null });
    expect(plan?.endsAt).toBe('2026-12-05T16:00:00.000Z');
    expect(plan?.fromBlock).toBe(true);
  });

  it('derives the same target after a reload, and only a smaller remainder', () => {
    const before = resolveFocusPlan({ session, block: running, dayStart, minutes: 45 });
    // The same open session, read again by a page that has been closed for a
    // while: same id, same startedAt, same stored length.
    const after = resolveFocusPlan({ session, block: running, dayStart, minutes: 45 });
    expect(after?.endsAt).toBe(before?.endsAt);

    const atStart = focusRemainingSeconds(before?.endsAt as string, new Date(session.startedAt));
    const later = focusRemainingSeconds(
      after?.endsAt as string,
      new Date('2026-12-05T14:10:00.000Z'),
    );
    expect(atStart).toBe(45 * 60);
    expect(later).toBe(35 * 60);
  });

  it('has no countdown without a session, a block or a length', () => {
    expect(resolveFocusPlan({ session: null, block: running, dayStart, minutes: 25 })).toBeNull();
    expect(resolveFocusPlan({ session, block: null, dayStart, minutes: null })).toBeNull();
  });

  it('fires once at the target, not again and not long after it', () => {
    const plan = must(resolveFocusPlan({ session, block: running, dayStart, minutes: 25 }));
    const endsAt = plan.endsAt;

    expect(focusDone(plan, new Date('2026-12-05T14:24:59.000Z'), new Set())).toBe(false);
    expect(focusDone(plan, new Date(endsAt), new Set())).toBe(true);
    expect(focusDone(plan, new Date(endsAt), new Set([focusDoneKey(plan)]))).toBe(false);
    const late = new Date(Date.parse(endsAt) + (FOCUS_GRACE_SECONDS + 1) * 1000);
    expect(focusDone(plan, late, new Set())).toBe(false);
  });

  it('reads a past target as zero and a long one with hours', () => {
    expect(formatCountdown(-30)).toBe('00:00');
    expect(formatCountdown(59)).toBe('00:59');
    expect(formatCountdown(25 * 60)).toBe('25:00');
    expect(formatCountdown(3725)).toBe('1:02:05');
    expect(FOCUS_CHOICES).toEqual([25, 45, 60]);
  });
});

describe('deliverAlert', () => {
  it('never asks for permission and stays inline when it is not granted', () => {
    const shown: string[] = [];
    const show = (title: string) => shown.push(title);
    const alert = {
      kind: 'pre' as const,
      key: 'long:pre:600',
      blockId: 'long',
      title: 'Write the report',
      startMin: 600,
      endMin: 660,
      dueMin: 585,
      leadMinutes: 15,
      minutesAway: 15,
    };

    expect(deliverAlert({ permission: 'default', show }, alert)).toBe('inline');
    expect(deliverAlert({ permission: 'denied', show }, alert)).toBe('inline');
    expect(deliverAlert({ permission: 'unsupported', show }, alert)).toBe('inline');
    // Not one notification was raised, and the page was never blocked.
    expect(shown).toEqual([]);
  });

  it('raises a local notification only after permission was granted', () => {
    const shown: string[] = [];
    const alert = {
      kind: 'start' as const,
      key: 'long:start:600',
      blockId: 'long',
      title: 'Write the report',
      startMin: 600,
      endMin: 660,
      dueMin: 600,
      leadMinutes: 0,
      minutesAway: 0,
    };

    const where = deliverAlert(
      { permission: 'granted', show: (title) => shown.push(title) },
      alert,
    );
    expect(where).toBe('notification');
    expect(shown).toEqual(['Write the report starts now']);
  });

  it('falls back to the page when raising the notification throws', () => {
    const alert = {
      kind: 'start' as const,
      key: 'long:start:600',
      blockId: 'long',
      title: 'Write the report',
      startMin: 600,
      endMin: 660,
      dueMin: 600,
      leadMinutes: 0,
      minutesAway: 0,
    };

    expect(
      deliverAlert(
        {
          permission: 'granted',
          show: () => {
            throw new Error('notifications refused');
          },
        },
        alert,
      ),
    ).toBe('inline');
  });

  it('words every alert so it names the block and the time', () => {
    expect(
      alertText({
        kind: 'pre',
        key: 'k',
        blockId: 'b',
        title: 'Write the report',
        startMin: 600,
        endMin: 660,
        dueMin: 585,
        leadMinutes: 15,
        minutesAway: 15,
      }),
    ).toEqual({
      title: 'Write the report starts in 15 minutes',
      body: 'Planned for 10:00–11:00.',
    });

    expect(
      alertText({
        kind: 'focus',
        key: 'focus:s:2026-12-05T14:25:00.000Z',
        sessionId: 's',
        title: 'Write the report',
        endsAt: '2026-12-05T14:25:00.000Z',
      }).title,
    ).toBe('Focus done · Write the report');
  });
});
