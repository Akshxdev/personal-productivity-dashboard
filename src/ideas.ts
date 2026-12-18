import type { Idea, IdeaPatch, IdeaStatus } from './api';
import { minutesSinceDayStart } from '../service/day.mjs';
import { CANDIDATE_FIRST_START_MIN, firstFreeCandidateStart } from '../service/ideas.mjs';

/**
 * Pure list rules for the ideas surface. The service already sorts, but the
 * page also sorts optimistically written ideas before the next read answers,
 * so the same order has to live here, without a DOM.
 *
 * The queue is explicit: `qOrder` is the position, 0 first (Q1 on screen).
 * Status and tags are filters over that one queue, never a second ordering.
 */

export const STATUS_LABEL: Record<IdeaStatus, string> = {
  open: 'Open',
  done: 'Done',
  dropped: 'Dropped',
};

/** A write result the panel can render: the idea, or the detail to show. */
export type IdeaWriteResult = { ok: true; value: Idea } | { ok: false; detail: string };

/** The reorder answer is the whole list, not one idea. */
export type IdeaListWriteResult =
  | { ok: true; value: Idea[] }
  | { ok: false; detail: string };

/** Which ideas a person asked to see. `all` keeps every status in the queue. */
export interface IdeaFilter {
  status: IdeaStatus | 'all';
  tag: string | null;
}

export const DEFAULT_IDEA_FILTER: IdeaFilter = { status: 'open', tag: null };

/** The fields the queue order reads; an Idea and a Cadence entry both carry them. */
export type QueueIdea = Pick<Idea, 'id' | 'qOrder' | 'createdAt'>;

/** Queue order, Q1 first; ties fall back to newest first, then id. */
export function compareIdeas(a: QueueIdea, b: QueueIdea): number {
  if (a.qOrder !== b.qOrder) return a.qOrder - b.qOrder;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
  return a.id.localeCompare(b.id);
}

export function sortIdeas<T extends QueueIdea>(ideas: readonly T[]): T[] {
  return [...ideas].sort(compareIdeas);
}

export function countOpen(ideas: readonly Idea[]): number {
  return ideas.filter((idea) => idea.status === 'open').length;
}

/** The Q number shown on a card: the queue position, one-based. */
export function queueNumber(index: number): number {
  return index + 1;
}

/**
 * Every idea's Q number by id, from the one sorted queue. The panel and the
 * shell's closed note both read their numbers here, so a card and the note
 * that names it can never disagree about which Q it is.
 */
export function queueNumbers(ideas: readonly Idea[]): Map<string, number> {
  return new Map(sortIdeas(ideas).map((idea, index) => [idea.id, queueNumber(index)]));
}

/** The first open idea in queue order, with its full-queue Q number. */
export function firstOpenInQueue(
  ideas: readonly Idea[],
): { idea: Idea; number: number } | null {
  const sorted = sortIdeas(ideas);
  const index = sorted.findIndex((idea) => idea.status === 'open');
  if (index < 0) return null;
  const idea = sorted[index];
  if (idea === undefined) return null;
  return { idea, number: queueNumber(index) };
}

/** Replace one idea and keep the list in order; append it if it is new. */
export function replaceIdea(ideas: readonly Idea[], updated: Idea): Idea[] {
  const found = ideas.some((idea) => idea.id === updated.id);
  const next = found
    ? ideas.map((idea) => (idea.id === updated.id ? updated : idea))
    : [...ideas, updated];
  return sortIdeas(next);
}

/**
 * Apply a patch to the idea on screen before the service confirms it. The
 * status change carries no drop time here: the service stamps that, and the
 * confirmed idea replaces this one a moment later.
 */
export function applyIdeaPatch(idea: Idea, patch: IdeaPatch): Idea {
  const { reason, ...fields } = patch;
  const next: Idea = { ...idea, ...fields, updatedAt: new Date().toISOString() };
  if (patch.status === 'dropped' && patch.status !== idea.status) {
    next.droppedAt = next.updatedAt;
    next.dropReason = reason?.trim() ? reason.trim() : idea.dropReason;
  }
  if (patch.status === 'open' || patch.status === 'done') {
    next.droppedAt = null;
    next.dropReason = null;
  }
  return next;
}

/** The status `x` asks for: done toggles back to open; anything else is done. */
export function toggleDoneStatus(status: IdeaStatus): IdeaStatus {
  return status === 'done' ? 'open' : 'done';
}

/**
 * The tags that appear on at least one tagged thing, alphabetically. Takes the
 * smallest shape it reads - a tag list - so the ideas panel and the archive
 * share one rule instead of each deriving it.
 */
export function tagsOf(items: readonly { tags: readonly string[] }[]): string[] {
  const seen = new Map<string, string>();
  for (const idea of items) {
    for (const tag of idea.tags) {
      const key = tag.toLowerCase();
      if (!seen.has(key)) seen.set(key, tag);
    }
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

/**
 * The visible list and how many the filter hid. The count is what the panel
 * says out loud, so a filter never looks like data loss.
 */
export function filterIdeas(
  ideas: readonly Idea[],
  filter: IdeaFilter,
): { visible: Idea[]; hidden: number } {
  const sorted = sortIdeas(ideas);
  const tag = filter.tag?.toLowerCase() ?? null;
  const visible = sorted.filter((idea) => {
    if (filter.status !== 'all' && idea.status !== filter.status) return false;
    if (tag === null) return true;
    return idea.tags.some((entry) => entry.toLowerCase() === tag);
  });
  return { visible, hidden: sorted.length - visible.length };
}

/**
 * The full queue order after moving one idea one visible step. `visibleIds`
 * is the filtered list: moving an open idea down past a hidden done idea moves
 * it past the next *visible* idea, so one press is always one visible step.
 * Returns null at either end.
 */
export function moveInQueue(
  ideas: readonly QueueIdea[],
  id: string,
  delta: -1 | 1,
  visibleIds?: readonly string[],
): string[] | null {
  const full = sortIdeas(ideas);
  const visible = visibleIds ?? full.map((idea) => idea.id);
  const from = visible.indexOf(id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= visible.length) return null;

  const a = full.findIndex((idea) => idea.id === visible[from]);
  const b = full.findIndex((idea) => idea.id === visible[to]);
  if (a < 0 || b < 0) return null;

  const next = [...full];
  const held = next[a] as QueueIdea;
  next[a] = next[b] as QueueIdea;
  next[b] = held;
  return next.map((idea) => idea.id);
}

/** The next quarter-hour boundary at or after `now`, in minutes since midnight. */
export function currentQuarterMinute(now: Date): number {
  return Math.ceil(minutesSinceDayStart(now) / 15) * 15;
}

/**
 * The first free 30-minute slot still ahead today, or null when none remains.
 * A day other than today lets the service choose its usual first slot from
 * 09:00; only today needs the current time as its floor.
 */
export function pickSlotForToday(args: {
  day: string;
  today: string;
  now: Date;
  blocks: readonly { startMin: number; endMin: number }[];
}): number | null {
  if (args.day !== args.today) return null;
  const fromMin = Math.max(
    CANDIDATE_FIRST_START_MIN,
    currentQuarterMinute(args.now),
  );
  return firstFreeCandidateStart(args.blocks, fromMin);
}
