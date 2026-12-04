import type {
  BacklogCause,
  BacklogItem,
  BacklogPayload,
  BacklogStatus,
} from './api';

/**
 * The words and arithmetic for the backlog surface. The rules about what may
 * enter, and what a verb writes, live in the service; this module only sorts,
 * counts and labels what the service already recorded.
 */

/** Mirrors the service cap; the field is short by design. */
export const MAX_BACKLOG_NOTE_LENGTH = 200;
export const MAX_DROP_REASON_LENGTH = 200;

export const CAUSE_LABEL: Record<BacklogCause, string> = {
  missed: 'missed',
  interrupted: 'interrupted',
};

export const BACKLOG_STATUS_LABEL: Record<BacklogStatus, string> = {
  open: 'Open',
  rescheduled: 'Rescheduled',
  done: 'Done late',
  dropped: 'Dropped',
};

/** A write result the panel can render: the item, or the detail to show. */
export type BacklogWriteResult =
  | { ok: true; value: BacklogItem }
  | { ok: false; detail: string };

/** Open first, oldest first; tie by id so the order is stable. */
export function compareBacklog(a: BacklogItem, b: BacklogItem): number {
  const aOpen = a.status === 'open';
  const bOpen = b.status === 'open';
  if (aOpen !== bOpen) return aOpen ? -1 : 1;
  if (a.enteredAt !== b.enteredAt) return a.enteredAt < b.enteredAt ? -1 : 1;
  return a.id.localeCompare(b.id);
}

export function sortBacklog(items: readonly BacklogItem[]): BacklogItem[] {
  return [...items].sort(compareBacklog);
}

export function countOpenBacklog(items: readonly BacklogItem[]): number {
  return items.filter((item) => item.status === 'open').length;
}

/** The open item that has waited longest, or null for an empty queue. */
export function oldestOpenItem(items: readonly BacklogItem[]): BacklogItem | null {
  let oldest: BacklogItem | null = null;
  for (const item of items) {
    if (item.status !== 'open') continue;
    if (!oldest || item.enteredAt < oldest.enteredAt) oldest = item;
    else if (oldest && item.enteredAt === oldest.enteredAt && item.id < oldest.id) {
      oldest = item;
    }
  }
  return oldest;
}

/**
 * Whole days an item has waited. A clock that jumps back reads 0 rather than a
 * negative age.
 */
export function ageDays(enteredAt: string, now: Date = new Date()): number {
  const started = Date.parse(enteredAt);
  if (!Number.isFinite(started)) return 0;
  return Math.max(0, Math.floor((now.getTime() - started) / 86_400_000));
}

/** `today`, `1d`, `5d`. Whole days only; the panel is glanced at. */
export function formatAge(days: number): string {
  const whole = Number.isFinite(days) ? Math.max(0, Math.floor(days)) : 0;
  return whole === 0 ? 'today' : `${whole}d`;
}

/** The count and the oldest age, derived from the items the page holds. */
export function summarizeBacklog(
  items: readonly BacklogItem[],
  now: Date = new Date(),
): { openCount: number; oldestOpenAgeDays: number | null } {
  const oldest = oldestOpenItem(items);
  return {
    openCount: countOpenBacklog(items),
    oldestOpenAgeDays: oldest ? ageDays(oldest.enteredAt, now) : null,
  };
}

/**
 * The collapsed panel's one line: a count and the oldest age. An empty queue
 * says so; it does not claim an age it does not have.
 */
export function backlogSummaryLabel(
  items: readonly BacklogItem[],
  now: Date = new Date(),
): string {
  const oldest = oldestOpenItem(items);
  if (!oldest) return 'empty';
  return `${countOpenBacklog(items)} · oldest ${formatAge(ageDays(oldest.enteredAt, now))}`;
}

/** Replace one item and keep the list in order; append it if it is new. */
export function replaceBacklogItem(
  items: readonly BacklogItem[],
  updated: BacklogItem,
): BacklogItem[] {
  const found = items.some((item) => item.id === updated.id);
  const next = found
    ? items.map((item) => (item.id === updated.id ? updated : item))
    : [...items, updated];
  return sortBacklog(next);
}

/** The payload the snapshot stores, from the items the page holds. */
export function backlogPayload(
  items: readonly BacklogItem[],
  now: Date = new Date(),
): BacklogPayload {
  const summary = summarizeBacklog(items, now);
  return {
    items: sortBacklog(items),
    openCount: summary.openCount,
    oldestOpenAgeDays: summary.oldestOpenAgeDays,
    generatedAt: now.toISOString(),
  };
}
