import {
  MAX_BACKLOG_NOTE_LENGTH,
  MAX_DROP_REASON_LENGTH,
  ageDays,
} from '../service/backlog.mjs';
import type { BacklogItem, BacklogPayload } from './api';

/**
 * The words and arithmetic for the backlog surface. The rules about what may
 * enter, what a verb writes, how long a note may be and how old an item is live
 * in the service; this module only sorts, counts and labels what the service
 * already recorded. The caps and the age arithmetic are re-exported from
 * `service/backlog.mjs` rather than re-declared, so the number on the input and
 * the number the service enforces can never drift apart.
 */

export { MAX_BACKLOG_NOTE_LENGTH, MAX_DROP_REASON_LENGTH, ageDays };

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
  // One derivation, used by the label and the snapshot alike: the service
  // owns the rule, and the client mirrors it in exactly one named function.
  const summary = summarizeBacklog(items, now);
  if (summary.oldestOpenAgeDays === null) return 'empty';
  return `${summary.openCount} · oldest ${formatAge(summary.oldestOpenAgeDays)}`;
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
