import { describe, expect, it } from 'vitest';
import {
  clearFocusMinutes,
  readAlertLedger,
  readAlertSettings,
  readFocusMinutes,
  writeAlertLedger,
  writeAlertSettings,
  writeFocusMinutes,
  type StorageLike,
} from './alertStore';
import { focusRemainingSeconds, markAlertFired, resolveFocusPlan } from './alerts';

/** A stand-in for localStorage, so the file's rules are testable without one. */
function memoryStore(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

const session = {
  id: 'session-1',
  startedAt: '2026-12-05T14:00:00.000Z',
  title: 'Write the report',
  blockId: 'long',
};

describe('the focus file', () => {
  it('gives a reloaded page the same countdown for the same session', () => {
    const store = memoryStore();
    expect(writeFocusMinutes(session, 25, store)).toBe(true);

    // The page closes; a new page reads the same open session from the service
    // and the same length from disk.
    const minutes = readFocusMinutes(session, store);
    expect(minutes).toBe(25);

    const reloaded = resolveFocusPlan({
      session,
      block: { startMin: 540, endMin: 660 },
      dayStart: '2026-12-05T00:00:00.000Z',
      minutes,
    });
    const first = resolveFocusPlan({
      session,
      block: { startMin: 540, endMin: 660 },
      dayStart: '2026-12-05T00:00:00.000Z',
      minutes: 25,
    });
    expect(reloaded?.endsAt).toBe(first?.endsAt);

    // And the remainder is derived from the clock, not stored.
    expect(focusRemainingSeconds(reloaded?.endsAt as string, new Date('2026-12-05T14:05:00.000Z'))).toBe(
      20 * 60,
    );
  });

  it('refuses a length from another session or another start', () => {
    const store = memoryStore();
    writeFocusMinutes(session, 45, store);

    expect(readFocusMinutes({ ...session, id: 'session-2' }, store)).toBeNull();
    // Same id, different start: a new stretch of work, not the old one.
    expect(
      readFocusMinutes({ ...session, startedAt: '2026-12-05T15:00:00.000Z' }, store),
    ).toBeNull();
  });

  it('ignores a malformed file and a length the page does not offer', () => {
    const store = memoryStore();
    store.setItem('ppd.focus', '{not json');
    expect(readFocusMinutes(session, store)).toBeNull();

    store.setItem(
      'ppd.focus',
      JSON.stringify({ sessionId: session.id, startedAt: session.startedAt, minutes: 7 }),
    );
    expect(readFocusMinutes(session, store)).toBeNull();
  });

  it('clears the length so the block end is the target again', () => {
    const store = memoryStore();
    writeFocusMinutes(session, 60, store);
    expect(readFocusMinutes(session, store)).toBe(60);
    clearFocusMinutes(store);
    expect(readFocusMinutes(session, store)).toBeNull();
  });
});

describe('the ledger and settings files', () => {
  it('survives a reload, so an alert does not fire twice', () => {
    const store = memoryStore();
    const ledger = markAlertFired({ day: '2026-12-05', fired: [] }, 'long:pre:600');
    expect(writeAlertLedger(ledger, store)).toBe(true);

    expect(readAlertLedger('2026-12-05', store).fired).toEqual(['long:pre:600']);
    // A new day starts empty even though the old file is still there.
    expect(readAlertLedger('2026-12-06', store).fired).toEqual([]);
  });

  it('round-trips the tone and the day mute, defaulting to quiet', () => {
    const store = memoryStore();
    expect(readAlertSettings(store)).toEqual({ tone: false, mutedDay: null });

    writeAlertSettings({ tone: true, mutedDay: '2026-12-05' }, store);
    expect(readAlertSettings(store)).toEqual({ tone: true, mutedDay: '2026-12-05' });
  });

  it('reads default settings from a broken file and writes nothing without storage', () => {
    const store = memoryStore();
    store.setItem('ppd.alert-settings', '[]');
    expect(readAlertSettings(store).tone).toBe(false);

    expect(readAlertSettings(null)).toEqual({ tone: false, mutedDay: null });
    expect(writeAlertSettings({ tone: true, mutedDay: null }, null)).toBe(false);
    expect(writeFocusMinutes(session, 25, null)).toBe(false);
    expect(writeAlertLedger({ day: '2026-12-05', fired: [] }, null)).toBe(false);
  });
});
