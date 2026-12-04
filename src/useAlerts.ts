import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DayPayload } from './api';
import {
  FOCUS_CHOICES,
  alertText,
  deliverAlert,
  dueAlerts,
  firedSet,
  focusDone,
  focusDoneKey,
  focusRemainingSeconds,
  formatCountdown,
  isMutedOn,
  markAlertFired,
  muteDay,
  nextAlert,
  pendingAlerts,
  resolveFocusPlan,
  unmuteDay,
  withTone,
  type AlertBlock,
  type AlertLedger,
  type AlertSettings,
  type Announcement,
  type FocusPlan,
  type PermissionState,
  type UpcomingAlert,
} from './alerts';
import {
  clearFocusMinutes,
  readAlertLedger,
  readAlertSettings,
  readFocusMinutes,
  writeAlertLedger,
  writeAlertSettings,
  writeFocusMinutes,
} from './alertStore';
import { extensionWorker, type ExtensionWorker } from './extension';
import { askPermission, playChime, readPermission, showNotification } from './notification';
import { minutesSinceDayStart } from '../service/day.mjs';

/**
 * The alert engine, as one hook. It owns no time of its own: the page already
 * ticks, the plan already arrives from the service (or its cache), and the
 * rules live in `alerts.ts`. This file only connects them, remembers what has
 * fired, and delivers.
 *
 * The page is open or it is not. Alerts therefore fire while a page is open;
 * nothing here claims to wake a closed browser.
 */

/** One session's chosen length in this page life. A null length means "block end". */
interface FocusChoice {
  sessionId: string;
  startedAt: string;
  minutes: number | null;
}

/** A chosen focus length is only offered for a running session. */
export interface FocusView {
  plan: FocusPlan;
  /** 24:31, or 1:04:12 past an hour. */
  label: string;
  /** The clock time the stretch is planned to end, in local time. */
  untilLabel: string;
  remainingSeconds: number;
  minutes: number | null;
  over: boolean;
  fromBlock: boolean;
}

export interface AlertsEngine {
  day: string;
  sealed: boolean;
  /** No plan read and no cache: the day is not known yet. */
  loading: boolean;
  /** The open session could not be read; the countdown cannot be trusted. */
  unknown: boolean;
  /** The alert to show now; the rest wait their turn behind it. */
  announcement: Announcement | null;
  /** How many alerts are waiting, including the one shown. */
  pending: number;
  next: UpcomingAlert | null;
  /** Whole minutes until the next alert's due minute, or null when none. */
  minutesToNext: number | null;
  settings: AlertSettings;
  muted: boolean;
  permission: PermissionState;
  /**
   * Who raises the notification. `worker` means the extension's background
   * service worker owns it and the page only shows the banner.
   */
  delivery: 'worker' | 'page';
  focus: FocusView | null;
  runningBlockId: string | null;
  dismiss: () => void;
  muteToday: () => void;
  unmuteToday: () => void;
  toggleTone: () => void;
  requestPermission: () => void;
  chooseFocus: (minutes: number) => void;
  clearFocus: () => void;
  startBlock: (blockId: string) => void;
}

export interface AlertsInput {
  day: string;
  plan: DayPayload | null;
  sealed: boolean;
  now: Date;
  /** Start (never stop) the block an alert names. */
  onStart: (blockId: string) => void;
}

function clockOf(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
}

export function useAlerts({ day, plan, sealed, now, onStart }: AlertsInput): AlertsEngine {
  const [ledger, setLedger] = useState<AlertLedger>(() => readAlertLedger(day));
  const [settings, setSettings] = useState<AlertSettings>(() => readAlertSettings());
  // A queue, not one slot: two alerts can fall on the same minute, and the
  // second must still be shown inline when notifications were refused.
  const [announcements, setAnnouncements] = useState<Announcement[]>([]);
  const [permission, setPermission] = useState<PermissionState>(() => readPermission());
  // Present only inside the extension. Detected once: the extension context
  // does not appear or vanish under a live page.
  const worker = useMemo<ExtensionWorker | null>(() => extensionWorker(), []);
  // A chosen length for the session on screen, if the person chose one in this
  // page life. It overrides the stored one and is written through to disk.
  const [focusOverride, setFocusOverride] = useState<FocusChoice | null>(null);
  // A key is delivered once per page life as well as once per ledger entry:
  // StrictMode runs an effect twice, and two notification banners are worse
  // than one.
  const delivered = useRef(new Set<string>());

  const openSession = plan?.openSession ?? null;
  const sessionHead = useMemo(
    () =>
      openSession
        ? {
            id: openSession.id,
            startedAt: openSession.startedAt,
            title: openSession.title,
            blockId: openSession.blockId,
          }
        : null,
    [openSession],
  );

  // The ledger belongs to one day. A new day starts with nothing fired.
  useEffect(() => {
    setLedger(readAlertLedger(day));
    setAnnouncements([]);
  }, [day]);

  // The chosen length belongs to one session, and it is read from disk during
  // the render that first knows the session. That is what makes the countdown
  // survive a reload: same id, same start, same target, no deadline stored.
  const storedMinutes = useMemo(() => readFocusMinutes(sessionHead), [sessionHead]);
  const focusMinutes =
    focusOverride !== null &&
    sessionHead !== null &&
    focusOverride.sessionId === sessionHead.id &&
    focusOverride.startedAt === sessionHead.startedAt
      ? focusOverride.minutes
      : storedMinutes;

  const blocks = useMemo<AlertBlock[]>(() => {
    if (!plan) return [];
    return plan.blocks.map((block) => ({
      id: block.id,
      title: block.title,
      startMin: block.startMin,
      endMin: block.endMin,
    }));
  }, [plan]);

  // Every block with a session, open or closed. A block that has been started
  // once is announced no more; starting early is also how a pre-alert is
  // silenced on purpose.
  const startedBlockIds = useMemo<ReadonlySet<string>>(() => {
    const started = new Set<string>();
    for (const session of plan?.sessions ?? []) started.add(session.blockId);
    if (openSession) started.add(openSession.blockId);
    return started;
  }, [plan, openSession]);

  const fired = useMemo(() => firedSet(ledger), [ledger]);
  const muted = isMutedOn(settings, day);
  const nowMinutes = minutesSinceDayStart(now);

  const unknown = plan?.openSessionInvalid === true;
  const rulesInput = useMemo(
    () => ({ blocks, nowMinutes, startedBlockIds, sealed, unknown, muted, fired }),
    [blocks, nowMinutes, startedBlockIds, sealed, unknown, muted, fired],
  );

  // Permission can change in browser settings while the page is open. Reading
  // it again on focus keeps the panel honest without ever prompting.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const refresh = () => setPermission(readPermission());
    const onVisibility = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  const dueNow = useMemo(() => dueAlerts(rulesInput), [rulesInput]);
  const next = useMemo(() => nextAlert(rulesInput), [rulesInput]);
  const pending = useMemo(() => pendingAlerts(rulesInput), [rulesInput]);

  // The countdown: the running session's planned end, never a repeating cycle.
  const runningBlock = useMemo(() => {
    if (!openSession) return null;
    return plan?.blocks.find((block) => block.id === openSession.blockId) ?? null;
  }, [plan, openSession]);

  const focusPlan = useMemo(
    () =>
      resolveFocusPlan({
        session: sessionHead,
        block: runningBlock,
        dayStart: plan?.dayStart ?? null,
        minutes: focusMinutes,
      }),
    [sessionHead, runningBlock, plan, focusMinutes],
  );

  const remaining = focusPlan ? focusRemainingSeconds(focusPlan.endsAt, now) : null;
  const focusEndsAtMs = focusPlan ? Date.parse(focusPlan.endsAt) : null;

  // The worker's list of future alerts, as absolute instants. `null` means the
  // page does not know the day (no plan yet, or a session it could not read):
  // then it says nothing, and the worker keeps whatever it already holds. A
  // cached plan is knowledge, so it does schedule.
  const scheduledAlerts = useMemo(() => {
    if (!worker || !plan || unknown) return null;
    const dayStartMs = Date.parse(plan.dayStart);
    if (!Number.isFinite(dayStartMs)) return null;
    return pending.map((alert) => {
      const text = alertText(alert);
      return {
        key: alert.key,
        atMs: dayStartMs + alert.dueMin * 60_000,
        title: text.title,
        body: text.body,
        kind: alert.kind,
      };
    });
  }, [worker, plan, unknown, pending]);
  const scheduleSignature = scheduledAlerts === null ? '' : JSON.stringify(scheduledAlerts);

  // Giving the day to the worker is one message, and it replaces the whole
  // list: a block that moved or was dropped is simply absent next time.
  useEffect(() => {
    if (!worker || scheduledAlerts === null) return;
    worker.schedule(scheduledAlerts);
    // The signature is the message; `scheduledAlerts` is its parsed form.
  }, [worker, scheduleSignature]);

  // The countdown's end goes to the worker as one instant. A stopped session
  // cancels it; a rerun of the same target is ignored by the worker. When the
  // page knows nothing (no plan at all) it leaves the worker's target alone:
  // opening a new tab offline must not cancel a countdown it cannot see.
  useEffect(() => {
    if (!worker || plan === null) return;
    if (focusPlan === null || focusEndsAtMs === null || !Number.isFinite(focusEndsAtMs)) {
      worker.focusCancel();
      return;
    }
    worker.focus(
      focusEndsAtMs,
      `Focus done · ${focusPlan.title}`,
      'The planned stretch has ended. Stop the block when you are ready.',
    );
  }, [worker, plan, focusEndsAtMs, focusPlan]);

  // One effect delivers everything that is due in this tick, and writes the
  // ledger once, so two alerts arriving together cannot overwrite each other's
  // mark.
  useEffect(() => {
    // The day just changed and the ledger for it is being read; marking keys on
    // yesterday's ledger would lose them.
    if (ledger.day !== day) return;

    const fresh: Announcement[] = [];
    for (const alert of dueNow) {
      if (!delivered.current.has(alert.key)) fresh.push(alert);
    }

    if (focusPlan) {
      const key = focusDoneKey(focusPlan);
      if (!delivered.current.has(key) && focusDone(focusPlan, now, fired)) {
        fresh.push({
          kind: 'focus',
          key,
          sessionId: focusPlan.sessionId,
          title: focusPlan.title,
          endsAt: focusPlan.endsAt,
        });
      }
    }

    if (fresh.length === 0) return;

    for (const alert of fresh) delivered.current.add(alert.key);

    let nextLedger = ledger;
    for (const alert of fresh) nextLedger = markAlertFired(nextLedger, alert.key);
    writeAlertLedger(nextLedger);
    setLedger(nextLedger);

    setAnnouncements((previous) => [...previous, ...fresh]);

    for (const alert of fresh) {
      // The worker owns notification delivery inside the extension; the page
      // must not raise a second one. Without the worker, with permission
      // granted, this is a local browser Notification; without permission the
      // banner above is the whole delivery. Either way the page works.
      if (!worker) deliverAlert({ permission, show: showNotification }, alert);
      // The tone stays page-side: a service worker cannot make a sound, and a
      // notification does not replace the soft one the person switched on.
      if (alert.kind === 'focus' && settings.tone) playChime();
    }
  }, [day, dueNow, focusPlan, now, fired, ledger, permission, settings.tone, worker]);

  // One dismissal at a time: the next alert steps forward instead of the whole
  // queue vanishing unread.
  const dismiss = useCallback(() => setAnnouncements((previous) => previous.slice(1)), []);

  // Settings are written through as they are chosen, once, outside the state
  // updater: the updater may run twice under StrictMode.
  const muteToday = useCallback(() => {
    const nextSettings = muteDay(settings, day);
    setSettings(nextSettings);
    writeAlertSettings(nextSettings);
    setAnnouncements([]);
  }, [day, settings]);

  const unmuteToday = useCallback(() => {
    const nextSettings = unmuteDay(settings);
    setSettings(nextSettings);
    writeAlertSettings(nextSettings);
  }, [settings]);

  const toggleTone = useCallback(() => {
    const nextSettings = withTone(settings, !settings.tone);
    setSettings(nextSettings);
    writeAlertSettings(nextSettings);
  }, [settings]);

  const requestPermission = useCallback(() => {
    void askPermission().then(setPermission);
  }, []);

  const chooseFocus = useCallback(
    (minutes: number) => {
      if (!sessionHead) return;
      if (!(FOCUS_CHOICES as readonly number[]).includes(minutes)) return;
      setFocusOverride({
        sessionId: sessionHead.id,
        startedAt: sessionHead.startedAt,
        minutes,
      });
      writeFocusMinutes(sessionHead, minutes);
    },
    [sessionHead],
  );

  const clearFocus = useCallback(() => {
    if (!sessionHead) return;
    setFocusOverride({
      sessionId: sessionHead.id,
      startedAt: sessionHead.startedAt,
      minutes: null,
    });
    clearFocusMinutes();
  }, [sessionHead]);

  const startBlock = useCallback(
    (blockId: string) => {
      if (sealed) return;
      if (openSession?.blockId === blockId) return;
      onStart(blockId);
    },
    [onStart, openSession, sealed],
  );

  const focus = useMemo<FocusView | null>(() => {
    if (!focusPlan || remaining === null) return null;
    return {
      plan: focusPlan,
      label: formatCountdown(remaining),
      untilLabel: clockOf(focusPlan.endsAt),
      remainingSeconds: remaining,
      minutes: focusPlan.minutes,
      over: remaining <= 0,
      fromBlock: focusPlan.fromBlock,
    };
  }, [focusPlan, remaining]);

  return {
    day,
    sealed,
    loading: plan === null,
    unknown,
    announcement: announcements[0] ?? null,
    pending: announcements.length,
    next,
    minutesToNext: next === null ? null : Math.max(0, Math.ceil(next.dueMin - nowMinutes)),
    settings,
    muted,
    permission,
    delivery: worker ? 'worker' : 'page',
    focus,
    runningBlockId: openSession?.blockId ?? null,
    dismiss,
    muteToday,
    unmuteToday,
    toggleTone,
    requestPermission,
    chooseFocus,
    clearFocus,
    startBlock,
  };
}
