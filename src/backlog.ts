import {
  MAX_BACKLOG_NOTE_LENGTH,
  MAX_DROP_REASON_LENGTH,
  ageDays,
  firstFreeSlot,
} from '../service/backlog.mjs';
import { minutesSinceDayStart } from '../service/day.mjs';
import type { BacklogItem, BacklogPayload } from './api';
import { DAY_MINUTES, SNAP_MINUTES, minutesAtOffset, snapMinutes } from './blocks';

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

/**
 * What dropping a block on the backlog answers. `ok` means the item is in the
 * queue; `cleared` says whether the block also left the day. They are two
 * facts because the second write can fail after the first landed, and the
 * surface must say which one happened instead of claiming a clean move.
 */
export type BacklogDropResult =
  | { ok: true; item: BacklogItem; cleared: boolean; detail: string }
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


/** The block window the default-slot rule reads: active rows only. */
export interface BacklogSlotBlock {
  startMin: number;
  endMin: number;
  interrupted?: boolean;
}

export interface DefaultBacklogStartInput {
  item: Pick<BacklogItem, 'cause' | 'startMin' | 'endMin'>;
  /** The day the form will schedule onto. */
  targetDay: string;
  /** The day the panel treats as today. */
  today: string;
  now: Date;
  /** Blocks on `targetDay`; interrupted rows are ignored. */
  blocks: readonly BacklogSlotBlock[];
}

/**
 * The start time the Schedule form opens on. A missed item keeps its original
 * start when that is still ahead on today and free. An interrupted item, a
 * start already past on today, or a slot that overlaps an active block moves
 * to the first free grid slot at or after now on today (from the start of the
 * day on another date), using the service's own `firstFreeSlot` rule. If the
 * day has no room, the original start stays so the person can pick another day.
 */
export function defaultBacklogStart(input: DefaultBacklogStartInput): number {
  const { item, targetDay, today, now, blocks } = input;
  const duration = item.endMin - item.startMin;
  if (!Number.isFinite(duration) || duration <= 0) return item.startMin;

  const active = blocks.filter((block) => !block.interrupted);
  const isToday = targetDay === today;
  const nowMin = isToday ? minutesSinceDayStart(now) : 0;
  const candidateEnd = item.startMin + duration;
  const overlapsActive = active.some(
    (block) => item.startMin < block.endMin && block.startMin < candidateEnd,
  );
  const staleOnToday =
    isToday && (item.cause === 'interrupted' || item.startMin < nowMin);
  if (!staleOnToday && !overlapsActive) return item.startMin;

  const slot = firstFreeSlot(active, duration, isToday ? nowMin : 0);
  return slot ?? item.startMin;
}

/**
 * The timeline slot a dragged backlog row would land on. The pointer's offset
 * is snapped to the grid and clamped so the item's whole duration fits the
 * day; the day key comes from the grid the pointer is over, never from here.
 */
export function backlogDropSlot(args: {
  day: string;
  offsetPx: number;
  hourHeight: number;
  durationMinutes: number;
}): { day: string; startMin: number; endMin: number } {
  const duration = Math.min(
    DAY_MINUTES,
    Math.max(SNAP_MINUTES, Math.round(args.durationMinutes)),
  );
  const raw = minutesAtOffset(args.offsetPx, args.hourHeight);
  const startMin = Math.min(Math.max(snapMinutes(raw), 0), DAY_MINUTES - duration);
  return { day: args.day, startMin, endMin: startMin + duration };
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
