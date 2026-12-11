import type { DayPayload, OpenSession } from './api';

/**
 * The strip's rule, as one pure function (GLOSSARY: Current, Scheduled).
 *
 * - current: a session is open, so one item has been explicitly started.
 * - scheduled: nothing is running and a block's window contains this moment.
 * - nothing: neither is true.
 * - unknown: the page has nothing trustworthy to resolve against — no plan and
 *   no cache, or an open session the service sent that failed validation.
 *
 * A pointer click and the ticking clock both go through here, so the strip
 * cannot disagree with itself.
 */

export type CurrentState = 'current' | 'scheduled' | 'nothing' | 'unknown';

export interface CurrentResolution {
  state: CurrentState;
  /** The block the state names, or null for `nothing`. */
  blockId: string | null;
}

/** The part of a block the rule needs. Minutes are since midnight. */
export interface BlockWindow {
  id: string;
  startMin: number;
  endMin: number;
  /** True when displaced via interruption and sent to the backlog. */
  interrupted?: boolean;
}

/**
 * A block's window contains the moment when it starts at or before it and ends
 * after it: half-open, so back-to-back blocks never both cover the same minute.
 * When windows overlap, the earliest start wins, so the answer is stable.
 * Interrupted blocks are excluded: they were displaced into the backlog and
 * must not be recommended again as active scheduled work.
 */
export function blockCovering(
  blocks: readonly BlockWindow[],
  nowMinutes: number,
): BlockWindow | null {
  let covering: BlockWindow | null = null;
  for (const block of blocks) {
    if (block.interrupted) continue;
    if (block.startMin <= nowMinutes && nowMinutes < block.endMin) {
      if (!covering || block.startMin < covering.startMin) covering = block;
    }
  }
  return covering;
}

export function resolveCurrentState(
  blocks: readonly BlockWindow[],
  openSession: Pick<OpenSession, 'blockId'> | null,
  nowMinutes: number,
  known = true,
): CurrentResolution {
  // Nothing trustworthy to answer from: no plan and no cache, or an open
  // session that failed validation. "Nothing scheduled" here would be a claim
  // the page cannot support.
  if (!known) return { state: 'unknown', blockId: null };

  // An open session is a fact, even when its block belongs to another day: the
  // strip says CURRENT rather than pretending nothing is happening.
  if (openSession) return { state: 'current', blockId: openSession.blockId };

  const covering = blockCovering(blocks, nowMinutes);
  if (covering) return { state: 'scheduled', blockId: covering.id };

  return { state: 'nothing', blockId: null };
}

/**
 * Apply a start or stop answer to the plan the page is showing.
 *
 * A stop answers with the day the *session* belongs to, which is the day the
 * session began — not the day on screen. A session started at 04:30 and stopped
 * at 05:10 answers for yesterday while the page shows today, and adopting that
 * payload as the page's plan would empty the grid or leave CURRENT on screen
 * with nothing behind it. Only the open session crosses days, so only the open
 * session is taken from a payload for another day.
 */
export function mergeSessionWrite(plan: DayPayload, payload: DayPayload): DayPayload {
  if (payload.date === plan.date) return payload;

  return {
    ...plan,
    openSession: payload.openSession,
    generatedAt: payload.generatedAt,
  };
}

/** Whole seconds since a session started. A clock that jumps back reads zero. */
export function elapsedSeconds(startedAt: string, now: Date): number {
  const started = Date.parse(startedAt);
  if (!Number.isFinite(started)) return 0;
  return Math.max(0, Math.floor((now.getTime() - started) / 1000));
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * A running timer reads hours:minutes:seconds. Hours grow past 24 rather than
 * wrapping, because a session that has run all day should not read 00:00:05.
 */
export function formatElapsed(seconds: number): string {
  const whole = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  return `${pad2(hours)}:${pad2(minutes)}:${pad2(whole % 60)}`;
}
