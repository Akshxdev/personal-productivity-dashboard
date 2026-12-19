import { useCallback, useEffect, useMemo, useState } from 'react';
import type { OpenSession } from '../api';
import {
  askPermission,
  playChime,
  readPermission,
  showNotification,
  type PermissionState,
} from '../notification';
import { formatDayMinutes } from '../time';
import {
  alertKey,
  browserStorage,
  createTicker,
  readSettings,
  SESSION_CHECKIN_MINUTES,
  writeSettings,
  type AlertBlock,
  type AlertSettings,
  type AlertStorage,
  type AlertTicker,
  type InPageAlert,
} from './schedule';

/**
 * The in-page alert engine, as one hook.
 *
 * The rules are in `schedule.ts`; this file owns the two things a rule cannot:
 * the clock and the delivery. It holds no time of its own — the page already
 * knows the plan and the running session — and it asks for nothing the person
 * did not ask for. Alerts run only while this page is open; nothing here
 * claims to wake a closed browser.
 *
 * The tick is 15 seconds and it is re-run on `visibilitychange` and on focus,
 * because a hidden tab's timers are throttled to about once a minute. Both
 * paths go through the same absolute-time check, so a throttled tab catches up
 * on the next visible moment without announcing anything twice.
 */

/** A hidden tab's timers are throttled; this is the period it gets when awake. */
export const TICK_MS = 15_000;

export interface PageAlertInput {
  /** The day's blocks, in the shape the day view already loads. */
  blocks: readonly AlertBlock[] | null | undefined;
  /** The day's own 00:00, from the payload the day view draws. */
  dayStart: string | null;
  /** The one open session, or null when nothing runs. */
  session: OpenSession | null;
  /** A sealed day is over; nothing is announced. */
  sealed: boolean;
}

export interface PageAlerts {
  /** The line the banner shows, or null when there is nothing to say. */
  alert: InPageAlert | null;
  /** How many lines are waiting, including the one shown. */
  pending: number;
  enabled: boolean;
  sound: boolean;
  permission: PermissionState;
  setEnabled: (on: boolean) => void;
  setSound: (on: boolean) => void;
  /** Ask the browser once, from a click. Never asked on the page's own. */
  requestNotifications: () => void;
  /** Preview active alert channels on demand from settings. */
  sendTestAlert: () => void;
  dismiss: () => void;
  /** Clear every waiting alert at once. */
  dismissAll: () => void;
}

function titleOf(alert: InPageAlert): { title: string; body: string } {
  const planned = `${formatDayMinutes(alert.startMin)}–${formatDayMinutes(alert.endMin)}`;

  if (alert.type === 'block-start') {
    return { title: `${alert.title} starts now`, body: `Planned for ${planned}.` };
  }
  if (alert.type === 'block-end') {
    return {
      title: `${alert.title} ends now`,
      body: `Planned until ${formatDayMinutes(alert.endMin)}.`,
    };
  }
  return {
    title: `${alert.title} · ${SESSION_CHECKIN_MINUTES} minutes in`,
    body: `The session is still running. ${planned}.`,
  };
}

export function usePageAlerts(input: PageAlertInput): PageAlerts {
  const store = useMemo<AlertStorage | null>(() => browserStorage(), []);
  const [ticker] = useState<AlertTicker>(() => createTicker(store));

  const [settings, setSettings] = useState<AlertSettings>(() => readSettings(store));
  const [queue, setQueue] = useState<InPageAlert[]>([]);
  const [permission, setPermission] = useState<PermissionState>(() => readPermission());

  const blocks = input.blocks;
  const dayStart = input.dayStart;
  const session = input.session;
  const sealed = input.sealed;

  // Drop waiting alerts for blocks that were removed or interrupted so a
  // stale "Starts now" banner never outlives the block it named.
  useEffect(() => {
    if (!blocks) return;
    const liveIds = new Set(
      blocks.filter((block) => !block.interrupted).map((block) => block.id),
    );
    setQueue((previous) => {
      const next = previous.filter(
        (alert) =>
          alert.test === true ||
          alert.catchUp === true ||
          alert.type === 'session-checkin' ||
          liveIds.has(alert.blockId),
      );
      return next.length === previous.length ? previous : next;
    });
  }, [blocks]);

  const push = useCallback((fresh: InPageAlert[]) => {
    if (fresh.length === 0) return;
    setQueue((previous) => {
      // The same instant can arrive twice if a tick and a visibility change
      // land together; the banner says it once.
      const seen = new Set(
        previous.map((alert) => alertKey(alert.type, alert.blockId, alert.triggerTs)),
      );
      const add = fresh.filter(
        (alert) => !seen.has(alertKey(alert.type, alert.blockId, alert.triggerTs)),
      );
      return add.length === 0 ? previous : [...previous, ...add];
    });
  }, []);

  const tick = useCallback(() => {
    const result = ticker.tick({
      blocks: blocks ?? [],
      dayStart,
      session,
      sealed,
      now: Date.now(),
    });

    const fresh = [...(result.catchUp ? [result.catchUp] : []), ...result.fired];
    if (fresh.length === 0) return;
    push(fresh);

    // The chime belongs to the moments that were planned, not to the catch-up
    // line: the page has just opened, and nothing is happening now.
    if (settings.sound && result.fired.length > 0) playChime();

    if (permission === 'granted') {
      for (const alert of result.fired) {
        const text = titleOf(alert);
        showNotification(text.title, text.body);
      }
    }
  }, [ticker, blocks, dayStart, session, sealed, push, settings.sound, permission]);

  // One timer, plus the two moments a throttled tab becomes able to look again.
  useEffect(() => {
    if (!settings.enabled) return;
    tick();
    const timer = globalThis.setInterval(tick, TICK_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') tick();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', tick);
    return () => {
      globalThis.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', tick);
    };
  }, [settings.enabled, tick]);

  // Permission can change in the browser's own settings while the page is
  // open. Reading it again keeps the control honest without prompting.
  useEffect(() => {
    const refresh = () => setPermission(readPermission());
    const onVisible = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  const update = useCallback(
    (next: AlertSettings) => {
      setSettings(next);
      writeSettings(store, next);
    },
    [store],
  );

  const setEnabled = useCallback(
    (on: boolean) => update({ ...settings, enabled: on }),
    [settings, update],
  );

  const setSound = useCallback(
    (on: boolean) => {
      update({ ...settings, sound: on });
      if (on && settings.enabled) playChime();
    },
    [settings, update],
  );

  const requestNotifications = useCallback(() => {
    void askPermission().then(setPermission);
  }, []);

  const sendTestAlert = useCallback(() => {
    if (!settings.enabled) return;
    const now = Date.now();
    push([
      {
        type: 'block-start',
        blockId: 'test-alert',
        sessionId: null,
        title: 'Alerts are working',
        startMin: 0,
        endMin: 0,
        triggerTs: now,
        test: true,
      },
    ]);
    if (settings.sound) playChime();
    if (permission === 'granted') {
      showNotification('Test alert', 'Your desktop notifications are working.');
    }
  }, [permission, push, settings.enabled, settings.sound]);

  const dismiss = useCallback(() => {
    setQueue((previous) => previous.slice(1));
  }, []);

  const dismissAll = useCallback(() => {
    setQueue([]);
  }, []);

  return {
    alert: queue[0] ?? null,
    pending: queue.length,
    enabled: settings.enabled,
    sound: settings.sound,
    permission,
    setEnabled,
    setSound,
    requestNotifications,
    sendTestAlert,
    dismiss,
    dismissAll,
  };
}
