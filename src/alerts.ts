import { formatDayMinutes } from './time';
import type { BlockWindow } from './sessions';
import type { PermissionState } from './notification';

export type { PermissionState };

/**
 * Alerts are a local rule, not a service feature. The page looks at the plan it
 * already has, the clock, and a small ledger on disk, and decides what to say.
 * Nothing here touches the network, a browser API or a dependency, so the
 * once-per-block rules can be tested without a browser.
 *
 * The rules, in one place:
 *
 * - A block of 30 minutes or more gets a pre-alert 15 minutes before it starts,
 *   and a block shorter than that gets none: warning someone 15 minutes before
 *   a 20-minute block is most of the block.
 * - Every block gets a start alert at its boundary, including a block that
 *   begins exactly when another ends. The alert's identity carries the block
 *   and its start minute, so back-to-back blocks are two alerts, not one.
 * - Nothing fires on a sealed day, for a block with a session on it, or for a
 *   block whose window has already begun (it is not about to start; it has).
 * - A block that is moved or dropped is simply not at that start minute any
 *   more, and its old alert key cannot match. Nothing fires for time that is no
 *   longer planned.
 * - Once an alert has fired it is written to the ledger and never fires again,
 *   even after a reload.
 */

/** The warning lead. Fifteen minutes, per the ticket. */
export const PRE_ALERT_MINUTES = 15;
/** Blocks shorter than half an hour skip the early warning. */
export const SHORT_BLOCK_MINUTES = 30;
/**
 * A start alert is only useful at the boundary. Two minutes of slack lets a
 * page opened a few seconds late still announce the block; a page opened at
 * 10:40 must not announce a 10:00 block as starting now.
 */
export const START_ALERT_GRACE_MINUTES = 2;
/** The focus countdown offers three planned lengths. */
export const FOCUS_CHOICES = [25, 45, 60] as const;
export type FocusMinutes = (typeof FOCUS_CHOICES)[number];
/**
 * A finished countdown fires once, promptly. A page opened long after the
 * planned end must not chime for a stretch that ended an hour ago.
 */
export const FOCUS_GRACE_SECONDS = 90;

export type AlertKind = 'pre' | 'start';

/** The part of a block an alert needs. Minutes are since midnight. */
export interface AlertBlock extends BlockWindow {
  title: string;
}

export interface DueAlert {
  kind: AlertKind;
  /** One identity per block, per kind, per start minute. */
  key: string;
  blockId: string;
  title: string;
  startMin: number;
  endMin: number;
  /** The minute this alert became due, since midnight. */
  dueMin: number;
  /** 15 for a pre-alert, 0 at the boundary. Nominal, not a countdown. */
  leadMinutes: number;
  /**
   * How far the block still was when this alert fired, in whole minutes
   * rounded up. Normally 15 for a warning; less when the page opened late and
   * still caught the block in time.
   */
  minutesAway: number;
}

/** The running session's planned end has arrived. Not a pomodoro. */
export interface FocusDone {
  kind: 'focus';
  key: string;
  sessionId: string;
  title: string;
  endsAt: string;
}

export type Announcement = DueAlert | FocusDone;

export function isFocusDone(value: Announcement): value is FocusDone {
  return value.kind === 'focus';
}

/**
 * The start minute is part of the identity on purpose. Moving a block to a new
 * time makes a new alert identity, so the new time can still warn; a block
 * moved away leaves its old identity behind and nothing fires for it.
 */
export function alertKey(blockId: string, kind: AlertKind, startMin: number): string {
  return `${blockId}:${kind}:${startMin}`;
}

export function blockMinutes(block: BlockWindow): number {
  return block.endMin - block.startMin;
}

/** A block shorter than half an hour alerts at its start instead of early. */
export function isShortBlock(block: BlockWindow): boolean {
  return blockMinutes(block) < SHORT_BLOCK_MINUTES;
}

/**
 * When the early warning is due, or null when there is none: a short block, or
 * a block that starts within the first fifteen minutes of the day, where the
 * warning would fall before midnight.
 */
export function preAlertMinute(block: BlockWindow): number | null {
  if (isShortBlock(block)) return null;
  const due = block.startMin - PRE_ALERT_MINUTES;
  return due >= 0 ? due : null;
}

export interface AlertRulesInput {
  blocks: readonly AlertBlock[];
  /** Minutes since midnight, fractional: the clock ticks in seconds. */
  nowMinutes: number;
  /**
   * Every block a session has been started on, open or closed. A block that has
   * already been started is not announced again.
   */
  startedBlockIds?: ReadonlySet<string>;
  /** A sealed day is over: no alerts of any kind. */
  sealed?: boolean;
  /**
   * The open session could not be read, so the page cannot tell which block is
   * running. It says so and stays quiet rather than announcing a block that may
   * already be under way.
   */
  unknown?: boolean;
  /** Muted for the day by the person. */
  muted?: boolean;
  /** Alert keys already written to the ledger. */
  fired?: ReadonlySet<string>;
}

function makeAlert(
  block: AlertBlock,
  kind: AlertKind,
  leadMinutes: number,
  dueMin: number,
  minutesAway: number,
): DueAlert {
  return {
    kind,
    key: alertKey(block.id, kind, block.startMin),
    blockId: block.id,
    title: block.title,
    startMin: block.startMin,
    endMin: block.endMin,
    dueMin,
    leadMinutes,
    minutesAway,
  };
}

function compareAlerts(a: DueAlert, b: DueAlert): number {
  return (
    a.dueMin - b.dueMin ||
    a.startMin - b.startMin ||
    a.blockId.localeCompare(b.blockId) ||
    a.kind.localeCompare(b.kind)
  );
}

/**
 * Every alert that is due at this minute and has not fired. In practice this is
 * at most one or two: the boundary of the block that just started, and the
 * warning of the block that starts next.
 */
export function dueAlerts(input: AlertRulesInput): DueAlert[] {
  if (input.sealed === true || input.muted === true || input.unknown === true) return [];

  const started = input.startedBlockIds ?? new Set<string>();
  const fired = input.fired ?? new Set<string>();
  const now = input.nowMinutes;
  const due: DueAlert[] = [];

  for (const block of input.blocks) {
    // A block with a session on it was announced by the start; a block whose
    // window is already under way is not about to start. Neither is warned.
    if (started.has(block.id)) continue;

    const startKey = alertKey(block.id, 'start', block.startMin);
    if (
      now >= block.startMin &&
      now < block.startMin + START_ALERT_GRACE_MINUTES &&
      now < block.endMin &&
      !fired.has(startKey)
    ) {
      due.push(makeAlert(block, 'start', 0, block.startMin, 0));
      continue;
    }

    const preMin = preAlertMinute(block);
    if (preMin === null) continue;
    const preKey = alertKey(block.id, 'pre', block.startMin);
    if (now >= preMin && now < block.startMin && !fired.has(preKey)) {
      // The warning is only useful if it tells the truth about the time left:
      // a page opened three minutes before the block says three, not fifteen.
      const minutesAway = Math.max(1, Math.ceil(block.startMin - now));
      due.push(makeAlert(block, 'pre', PRE_ALERT_MINUTES, preMin, minutesAway));
    }
  }

  return due.sort(compareAlerts);
}

/** An alert that has not fired yet; the countdown to it is what the panel shows. */
export type UpcomingAlert = DueAlert;

/** The next alert this day has not fired yet, or null when there is none. */
export function nextAlert(input: AlertRulesInput): UpcomingAlert | null {
  if (input.sealed === true || input.muted === true || input.unknown === true) return null;

  const started = input.startedBlockIds ?? new Set<string>();
  const fired = input.fired ?? new Set<string>();
  const now = input.nowMinutes;
  let next: DueAlert | null = null;

  for (const block of input.blocks) {
    if (started.has(block.id)) continue;

    const startKey = alertKey(block.id, 'start', block.startMin);
    const preMin = preAlertMinute(block);
    const preKey = preMin === null ? null : alertKey(block.id, 'pre', block.startMin);

    const candidates: DueAlert[] = [];
    if (preMin !== null && preKey !== null && now < preMin && !fired.has(preKey)) {
      candidates.push(makeAlert(block, 'pre', PRE_ALERT_MINUTES, preMin, PRE_ALERT_MINUTES));
    }
    if (now < block.startMin && !fired.has(startKey)) {
      candidates.push(makeAlert(block, 'start', 0, block.startMin, 0));
    }

    for (const candidate of candidates) {
      if (next === null || compareAlerts(candidate, next) < 0) next = candidate;
    }
  }

  return next;
}

/**
 * Every alert still ahead on this day, in order. This is the list handed to the
 * extension's worker, which fires each one even when no tab is open. Alerts
 * already due belong to the page (its ledger marks them); only the future is
 * scheduled.
 */
export function pendingAlerts(input: AlertRulesInput): DueAlert[] {
  if (input.sealed === true || input.muted === true || input.unknown === true) return [];

  const started = input.startedBlockIds ?? new Set<string>();
  const fired = input.fired ?? new Set<string>();
  const now = input.nowMinutes;
  const pending: DueAlert[] = [];

  for (const block of input.blocks) {
    if (started.has(block.id)) continue;

    const preMin = preAlertMinute(block);
    if (preMin !== null) {
      const preKey = alertKey(block.id, 'pre', block.startMin);
      if (now < preMin && !fired.has(preKey)) {
        pending.push(makeAlert(block, 'pre', PRE_ALERT_MINUTES, preMin, PRE_ALERT_MINUTES));
      }
    }

    const startKey = alertKey(block.id, 'start', block.startMin);
    if (now < block.startMin && !fired.has(startKey)) {
      pending.push(makeAlert(block, 'start', 0, block.startMin, 0));
    }
  }

  return pending.sort(compareAlerts);
}

// ---------- the ledger and the settings ----------

/**
 * The ledger is the once-per-block memory. It is scoped to a day: the keys are
 * already unique per block, but a day scope lets the file stay small and gives
 * a stale entry no way to suppress tomorrow.
 */
export interface AlertLedger {
  day: string;
  fired: string[];
}

export function emptyLedger(day: string): AlertLedger {
  return { day, fired: [] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Untrusted input: a malformed or other-day ledger reads as empty. */
export function parseAlertLedger(value: unknown, day: string): AlertLedger {
  if (!isRecord(value) || value.day !== day || !Array.isArray(value.fired)) {
    return emptyLedger(day);
  }

  const fired: string[] = [];
  for (const key of value.fired) {
    if (typeof key === 'string' && key.length > 0 && !fired.includes(key)) fired.push(key);
  }
  return { day, fired };
}

export function markAlertFired(ledger: AlertLedger, key: string): AlertLedger {
  if (ledger.fired.includes(key)) return ledger;
  return { day: ledger.day, fired: [...ledger.fired, key] };
}

export function firedSet(ledger: AlertLedger): ReadonlySet<string> {
  return new Set(ledger.fired);
}

/**
 * Two settings, both local: the tone (off by default, because a new tab must
 * not make noise unasked) and the day the person muted. A mute is for one day
 * only, so tomorrow is audible again without anyone remembering to undo it.
 */
export interface AlertSettings {
  tone: boolean;
  mutedDay: string | null;
}

export const DEFAULT_ALERT_SETTINGS: AlertSettings = { tone: false, mutedDay: null };

export function parseAlertSettings(value: unknown): AlertSettings {
  if (!isRecord(value)) return DEFAULT_ALERT_SETTINGS;
  return {
    tone: value.tone === true,
    mutedDay: typeof value.mutedDay === 'string' && value.mutedDay.length > 0 ? value.mutedDay : null,
  };
}

export function isMutedOn(settings: AlertSettings, day: string): boolean {
  return settings.mutedDay === day;
}

export function withTone(settings: AlertSettings, tone: boolean): AlertSettings {
  return { ...settings, tone };
}

export function muteDay(settings: AlertSettings, day: string): AlertSettings {
  return { ...settings, mutedDay: day };
}

export function unmuteDay(settings: AlertSettings): AlertSettings {
  return { ...settings, mutedDay: null };
}

// ---------- the focus countdown ----------

/** The part of an open session the countdown needs. Times are absolute. */
export interface SessionHead {
  id: string;
  startedAt: string;
  title: string | null;
  blockId: string;
}

export interface FocusPlan {
  sessionId: string;
  startedAt: string;
  /** Absolute instant the planned stretch ends. */
  endsAt: string;
  /** The chosen 25/45/60, or null when the block's own end is the target. */
  minutes: number | null;
  title: string;
  /** True when the target is the block's planned end, not a chosen length. */
  fromBlock: boolean;
}

function instant(value: string | null): number | null {
  if (value === null) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * The countdown's target, derived from the open session's own `startedAt`, so
 * a reload lands on the same instant without storing a deadline: `startedAt`
 * plus the chosen length, or the running block's planned end when no length
 * was chosen. It is not a pomodoro: it is the end of this one stretch of work.
 */
export function resolveFocusPlan(input: {
  session: SessionHead | null;
  block: { startMin: number; endMin: number } | null;
  /** The displayed day's start as an absolute timestamp. */
  dayStart: string | null;
  minutes: number | null;
}): FocusPlan | null {
  const { session } = input;
  if (!session) return null;

  const started = instant(session.startedAt);
  if (started === null) return null;

  const title = session.title ?? 'This block';

  if (input.minutes !== null && input.minutes > 0) {
    return {
      sessionId: session.id,
      startedAt: session.startedAt,
      endsAt: new Date(started + input.minutes * 60_000).toISOString(),
      minutes: input.minutes,
      title,
      fromBlock: false,
    };
  }

  const dayStart = instant(input.dayStart);
  if (input.block === null || dayStart === null) return null;

  return {
    sessionId: session.id,
    startedAt: session.startedAt,
    endsAt: new Date(dayStart + input.block.endMin * 60_000).toISOString(),
    minutes: null,
    title,
    fromBlock: true,
  };
}

/** Whole seconds until the target. Negative once it has passed. */
export function focusRemainingSeconds(endsAt: string, now: Date): number {
  const end = instant(endsAt);
  const at = now.getTime();
  if (end === null || !Number.isFinite(at)) return 0;
  return Math.round((end - at) / 1000);
}

export function focusDoneKey(plan: FocusPlan): string {
  return `focus:${plan.sessionId}:${plan.endsAt}`;
}

/**
 * The countdown has arrived: at the target, or within the short grace after
 * it. Later than that and the moment is gone; a page opened at night must not
 * chime for a stretch that ended at lunchtime.
 */
export function focusDone(plan: FocusPlan, now: Date, fired: ReadonlySet<string>): boolean {
  if (fired.has(focusDoneKey(plan))) return false;
  const remaining = focusRemainingSeconds(plan.endsAt, now);
  return remaining <= 0 && remaining >= -FOCUS_GRACE_SECONDS;
}

/** mm:ss under an hour, h:mm:ss above it. A passed target reads 00:00. */
export function formatCountdown(seconds: number): string {
  const whole = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const rest = whole % 60;
  const pad = (value: number) => String(value).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(rest)}` : `${pad(minutes)}:${pad(rest)}`;
}

// ---------- saying it, and delivering it ----------

export function alertText(alert: Announcement): { title: string; body: string } {
  if (isFocusDone(alert)) {
    return {
      title: `Focus done · ${alert.title}`,
      body: 'The planned stretch has ended. Stop the block when you are ready.',
    };
  }

  const window = `${formatDayMinutes(alert.startMin)}–${formatDayMinutes(alert.endMin)}`;
  if (alert.kind === 'pre') {
    return {
      title: `${alert.title} starts in ${alert.minutesAway} ${alert.minutesAway === 1 ? 'minute' : 'minutes'}`,
      body: `Planned for ${window}.`,
    };
  }
  return {
    title: `${alert.title} starts now`,
    body: `Planned until ${formatDayMinutes(alert.endMin)}.`,
  };
}

export interface NotifyDeps {
  /** The permission as it is now. Never asked for here. */
  permission: PermissionState;
  /** Raise a local browser notification. Only called when granted. */
  show: (title: string, body: string) => void;
}

export type Delivery = 'notification' | 'inline';

/**
 * A notification is a local browser Notification, and only when the person has
 * already granted permission. Otherwise the alert is inline: the page never
 * asks on its own, never waits for an answer, and never fails because of one.
 */
export function deliverAlert(deps: NotifyDeps, alert: Announcement): Delivery {
  if (deps.permission !== 'granted') return 'inline';

  const { title, body } = alertText(alert);
  try {
    deps.show(title, body);
    return 'notification';
  } catch {
    // A refused or broken Notification still leaves the inline alert.
    return 'inline';
  }
}
