import type { Idea, IdeaPatch, IdeaStatus } from './api';

/**
 * Pure list rules for the ideas surface. The service already sorts, but the
 * page also sorts optimistically written ideas before the next read answers,
 * so the same order has to live here, without a DOM.
 */

export const STATUS_LABEL: Record<IdeaStatus, string> = {
  open: 'Open',
  done: 'Done',
  dropped: 'Dropped',
};

const STATUS_RANK: Record<IdeaStatus, number> = { open: 0, done: 1, dropped: 2 };

/** A write result the panel can render: the idea, or the detail to show. */
export type IdeaWriteResult = { ok: true; value: Idea } | { ok: false; detail: string };

/** Open first, then done, then dropped; newest first inside each status. */
export function compareIdeas(a: Idea, b: Idea): number {
  const byStatus = STATUS_RANK[a.status] - STATUS_RANK[b.status];
  if (byStatus !== 0) return byStatus;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
  return a.id.localeCompare(b.id);
}

export function sortIdeas(ideas: readonly Idea[]): Idea[] {
  return [...ideas].sort(compareIdeas);
}

export function countOpen(ideas: readonly Idea[]): number {
  return ideas.filter((idea) => idea.status === 'open').length;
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
  return { ...idea, ...patch, updatedAt: new Date().toISOString() };
}
