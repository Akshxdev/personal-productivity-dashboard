import type { DayBlock, OpenSession } from '../api';

/**
 * What the page owes while it is open, and nothing more.
 *
 * A **Block** is announced at its start and at its end. A running **Session**
 * checks in once, a working stretch after it started, so a person who loses
 * time to a session is told so before the block is over. There is no clock of
 * this module's own: the page hands it the plan it already draws, the running
 * session it already knows, and `Date.now()`.
 *
 * Everything here is pure or takes its storage as an argument, so the rules can
 * be tested without a browser. The three decisions worth naming:
 *
 * - **Absolute time.** A trigger is an instant (milliseconds since the epoch),
 *   derived from the day's own midnight plus the block's minute offset. A moved
 *   block is a different instant, so the alert at the new time is the only one
 *   that can fire; the old one is simply no longer in the schedule.
 * - **A late start is not a start.** A trigger fires only inside a short window
 *   after it becomes due. A page opened at 10:40 must not announce a 10:00
 *   block as starting now; it may say, once, that the block is already under
 *   way — the catch-up line.
 * - **Once, across tabs.** The ledger is `localStorage`, and the key is
 *   `(alertType, blockId, triggerTs)`. Two tabs or a reload claim the same key
 *   and only the first claim fires. The read and the write happen in one
 *   synchronous task, which is the strongest guarantee `localStorage` offers;
 *   a tab that races inside that window would still be caught by the next tab's
 *   claim.
 */

/** A trigger fires only this soon after it became due. */
export const DUE_WINDOW_MS = 90_000;

/**
 * One check-in per session, this long after it started. Long enough to be a
 * stretch of work rather than a nudge, short enough to land inside a block.
 */
export const SESSION_CHECKIN_MINUTES = 25;

/** Two days of ledger is more than any window this module reads. */
export const LEDGER_KEEP_MS = 2 * 24 * 60 * 60 * 1000;

export const ALERT_LEDGER_KEY = 'ppd.alerts.page-ledger';
export const ALERT_SETTINGS_KEY = 'ppd.alerts.page-settings';

/** The part of a block an alert needs. It is the shape the day view draws. */
export type AlertBlock = Pick<DayBlock, 'id' | 'title' | 'startMin' | 'endMin' | 'interrupted'>;

export type AlertType = 'block-start' | 'block-end' | 'session-checkin';

/** One instant the day owes an announcement at. */
export interface ScheduledAlert {
  type: AlertType;
  blockId: string;
  sessionId: string | null;
  title: string;
  startMin: number;
  endMin: number;
  /** Absolute instant, milliseconds since the epoch. */
  triggerTs: number;
}

/** What the banner shows. It is a `ScheduledAlert` that has been fired. */
export interface InPageAlert extends ScheduledAlert {
  /**
   * True for the one line that says the page opened mid-block. It is not a late
   * start alert: nothing announced the start, and this says so.
   */
  catchUp?: true;
  /** True for an explicit on-demand test alert triggered from alert settings. */
  test?: true;
}

/**
 * The identity of one announcement. The type and the instant are part of it on
 * purpose: a block moved to a new time is a new announcement, and the old key
 * can never match again.
 */
export function alertKey(type: AlertType, blockId: string, triggerTs: number): string {
  return `${type}:${blockId}:${triggerTs}`;
}

function instant(value: string | null | undefined): number | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function minutesAfter(dayStartMs: number, minutes: number): number {
  return dayStartMs + Math.round(minutes * 60_000);
}

export interface ScheduleInput {
  blocks: readonly AlertBlock[];
  /** ISO-8601 instant of the day's 00:00, from the payload the day view draws. */
  dayStart: string | null;
  /** The one open session, or null when nothing runs. */
  session: OpenSession | null;
}

/**
 * Every instant this day owes. Nothing is filtered here: what is due, what is
 * late and what already fired are the caller's questions.
 *
 * The check-in belongs to a session, so a stopped session simply has none: the
 * schedule is rebuilt from what is true now, never from what was true before.
 */
export function scheduleDay(input: ScheduleInput): ScheduledAlert[] {
  const dayStartMs = instant(input.dayStart);
  if (dayStartMs === null) return [];

  const scheduled: ScheduledAlert[] = [];

  for (const block of input.blocks) {
    if (block.interrupted) continue;
    const title = block.title;
    scheduled.push({
      type: 'block-start',
      blockId: block.id,
      sessionId: null,
      title,
      startMin: block.startMin,
      endMin: block.endMin,
      triggerTs: minutesAfter(dayStartMs, block.startMin),
    });
    scheduled.push({
      type: 'block-end',
      blockId: block.id,
      sessionId: null,
      title,
      startMin: block.startMin,
      endMin: block.endMin,
      triggerTs: minutesAfter(dayStartMs, block.endMin),
    });
  }

  const session = input.session;
  if (session) {
    const started = instant(session.startedAt);
    const block = input.blocks.find(
      (candidate) => candidate.id === session.blockId && !candidate.interrupted,
    );
    if (started !== null && block) {
      const blockStart = minutesAfter(dayStartMs, block.startMin);
      const blockEnd = minutesAfter(dayStartMs, block.endMin);
      const checkin = started + SESSION_CHECKIN_MINUTES * 60_000;
      // A check-in at the block's own start is the start alert said twice, and
      // one at its end is the end alert said twice. Only a check-in inside the
      // block is its own announcement.
      if (checkin > blockStart && checkin < blockEnd) {
        scheduled.push({
          type: 'session-checkin',
          blockId: block.id,
          sessionId: session.id,
          title: block.title,
          startMin: block.startMin,
          endMin: block.endMin,
          triggerTs: checkin,
        });
      }
    }
  }

  return scheduled.sort(
    (a, b) =>
      a.triggerTs - b.triggerTs ||
      a.blockId.localeCompare(b.blockId) ||
      a.type.localeCompare(b.type),
  );
}

/** The instants that are due at `now` and no older than the window. */
export function dueInstants(
  scheduled: readonly ScheduledAlert[],
  now: number,
  windowMs: number = DUE_WINDOW_MS,
): ScheduledAlert[] {
  return scheduled.filter(
    (alert) => now >= alert.triggerTs && now - alert.triggerTs <= windowMs,
  );
}

/** The slice of Storage this module uses, so a test can pass a plain object. */
export interface AlertStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** `localStorage`, or null where it is unavailable (`file://`, private mode). */
export function browserStorage(): AlertStorage | null {
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

/** The ledger as `key -> the instant it was claimed`. */
export type AlertLedger = Record<string, number>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Untrusted input: a malformed ledger reads as empty, which can at worst
 * announce an alert twice rather than lose one.
 */
export function readLedger(store: AlertStorage | null): AlertLedger {
  if (!store) return {};
  try {
    const raw = store.getItem(ALERT_LEDGER_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return {};
    const ledger: AlertLedger = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'number' && Number.isFinite(value)) ledger[key] = value;
    }
    return ledger;
  } catch {
    return {};
  }
}

/**
 * Take the key, or learn that another tab already has it. The read and the
 * write are one synchronous task; the ledger is pruned to its window on the
 * way through, so it never grows without bound.
 *
 * With no storage the claim always succeeds: an alert is worth more than the
 * guarantee, and the window still stops it repeating.
 */
export function claimAlert(
  store: AlertStorage | null,
  key: string,
  now: number,
): boolean {
  if (!store) return true;
  try {
    const ledger = readLedger(store);
    if (Object.prototype.hasOwnProperty.call(ledger, key)) return false;

    ledger[key] = now;
    for (const [entry, at] of Object.entries(ledger)) {
      if (now - at > LEDGER_KEEP_MS) delete ledger[entry];
    }
    store.setItem(ALERT_LEDGER_KEY, JSON.stringify(ledger));
    return true;
  } catch {
    // A full disk or a refused write cannot stop the banner.
    return true;
  }
}

export interface TickInput extends ScheduleInput {
  /** `Date.now()`: the page has no clock of its own. */
  now: number;
  /** A sealed day is over; nothing is announced. */
  sealed?: boolean;
}

export interface TickResult {
  /** Alerts this tab won the claim for, in time order. */
  fired: InPageAlert[];
  /** At most one line, on the first tick that knows the day. */
  catchUp: InPageAlert | null;
}

export interface AlertTicker {
  tick(input: TickInput): TickResult;
}

const EMPTY: TickResult = { fired: [], catchUp: null };

/**
 * The block under way that started before the due window: it began while no
 * page was open, and a start alert now would be a lie about the time.
 */
function caughtUpBlock(
  blocks: readonly AlertBlock[],
  dayStartMs: number,
  now: number,
): AlertBlock | null {
  let found: AlertBlock | null = null;
  for (const block of blocks) {
    if (block.interrupted) continue;
    const start = minutesAfter(dayStartMs, block.startMin);
    const end = minutesAfter(dayStartMs, block.endMin);
    if (start <= now - DUE_WINDOW_MS && end > now) {
      // Overlaps resolve to the earliest start, so the answer is stable.
      if (found === null || block.startMin < found.startMin) found = block;
    }
  }
  return found;
}

/**
 * One tab's alert engine. It holds one piece of state — whether it has already
 * looked at the day — because the catch-up line is about opening the page, not
 * about the clock.
 */
export function createTicker(store: AlertStorage | null): AlertTicker {
  let opened = false;

  return {
    tick(input: TickInput): TickResult {
      if (input.sealed === true) return EMPTY;

      const dayStartMs = instant(input.dayStart);
      // Before the plan arrives the page does not know the day. Looking now
      // would spend the catch-up on nothing.
      if (dayStartMs === null) return EMPTY;

      const first = !opened;
      opened = true;

      const fired: InPageAlert[] = [];
      for (const alert of dueInstants(scheduleDay(input), input.now)) {
        const key = alertKey(alert.type, alert.blockId, alert.triggerTs);
        if (!claimAlert(store, key, input.now)) continue;
        fired.push({ ...alert });
      }

      let catchUp: InPageAlert | null = null;
      if (first) {
        const block = caughtUpBlock(input.blocks, dayStartMs, input.now);
        if (block) {
          const triggerTs = minutesAfter(dayStartMs, block.startMin);
          const key = alertKey('block-start', block.id, triggerTs);
          // A block another tab already announced, or one this page announced
          // before a reload, is not news.
          if (claimAlert(store, key, input.now)) {
            catchUp = {
              type: 'block-start',
              blockId: block.id,
              sessionId: null,
              title: block.title,
              startMin: block.startMin,
              endMin: block.endMin,
              triggerTs,
              catchUp: true,
            };
          }
        }
      }

      return { fired, catchUp };
    },
  };
}

// ---------- the two switches ----------

export interface AlertSettings {
  /** In-page alerts on or off. On by default: the banner is the feature. */
  enabled: boolean;
  /** The chime, generated by Web Audio. Off by default. */
  sound: boolean;
}

export const DEFAULT_ALERT_SETTINGS: AlertSettings = { enabled: true, sound: false };

export function parseSettings(value: unknown): AlertSettings {
  if (!isRecord(value)) return DEFAULT_ALERT_SETTINGS;
  return {
    enabled: value.enabled !== false,
    sound: value.sound === true,
  };
}

export function readSettings(store: AlertStorage | null): AlertSettings {
  if (!store) return DEFAULT_ALERT_SETTINGS;
  try {
    const raw = store.getItem(ALERT_SETTINGS_KEY);
    if (!raw) return DEFAULT_ALERT_SETTINGS;
    return parseSettings(JSON.parse(raw) as unknown);
  } catch {
    return DEFAULT_ALERT_SETTINGS;
  }
}

export function writeSettings(store: AlertStorage | null, settings: AlertSettings): void {
  if (!store) return;
  try {
    store.setItem(ALERT_SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // The switch still works for this page life; the disk refused the note.
  }
}
