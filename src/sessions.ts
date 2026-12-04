import type { OpenSession } from './api';

/**
 * The strip's rule, as one pure function (GLOSSARY: Current, Scheduled).
 *
 * - current: a session is open, so one item has been explicitly started.
 * - scheduled: nothing is running and a block's window contains this moment.
 * - nothing: neither is true.
 *
 * A pointer click and the ticking clock both go through here, so the strip
 * cannot disagree with itself.
 */

export type CurrentState = 'current' | 'scheduled' | 'nothing';

export interface CurrentResolution {
  state: CurrentState;
  /** The block the state names, or null for `nothing`. */
  blockId: string | null;
}

/** The part of a block the rule needs. Minutes are since 05:00. */
export interface BlockWindow {
  id: string;
  startMin: number;
  endMin: number;
}

/**
 * A block's window contains the moment when it starts at or before it and ends
 * after it: half-open, so back-to-back blocks never both cover the same minute.
 * When windows overlap, the earliest start wins, so the answer is stable.
 */
export function blockCovering(
  blocks: readonly BlockWindow[],
  nowMinutes: number,
): BlockWindow | null {
  let covering: BlockWindow | null = null;
  for (const block of blocks) {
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
): CurrentResolution {
  // An open session is a fact, even when its block belongs to another day: the
  // strip says CURRENT rather than pretending nothing is happening.
  if (openSession) return { state: 'current', blockId: openSession.blockId };

  const covering = blockCovering(blocks, nowMinutes);
  if (covering) return { state: 'scheduled', blockId: covering.id };

  return { state: 'nothing', blockId: null };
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
