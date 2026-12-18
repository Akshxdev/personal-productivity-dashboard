import type {
  BacklogItem,
  DayBlock,
  DayStats,
  WeekDay,
  WeekPayload,
} from './api';
import { formatDuration } from './coverage';
import { formatDayMinutes } from './time';
import { addDays, weekStart } from '../service/day.mjs';
import { conflictIds, rangesOverlap } from './blocks';

/**
 * The week board's arithmetic. It never decides what a day is: `weekStart`,
 * `addDays` and `weekDays` come from the day module (midnight boundary),
 * and every minute figure comes from the service's derived day projection.
 * This file only turns those facts into labels and bar ratios.
 */

export const WEEK_LENGTH = 7;

/** What the board's two write handlers answer: a fact, or the sentence to show. */
export type WeekWriteResult =
  | { ok: true; copied?: number; value?: DayBlock }
  | { ok: false; detail: string };

const WEEKDAY_SHORT = new Intl.DateTimeFormat('en-GB', { weekday: 'short' });
const DAY_MONTH_SHORT = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
});
const DAY_MONTH_LONG = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'long',
});

/** A day key as a local noon date. Label text only; never used as a day key. */
function labelDate(dayKey: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayKey);
  if (!match) return null;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12);
  if (Number.isNaN(date.getTime())) return null;
  return date;
}

/** `Mon`, or the key itself when it is not a date. */
export function weekdayLabel(dayKey: string): string {
  const date = labelDate(dayKey);
  return date ? WEEKDAY_SHORT.format(date) : dayKey;
}

/** `30 Nov`, or the key itself when it is not a date. */
export function dayMonthLabel(dayKey: string, long = false): string {
  const date = labelDate(dayKey);
  if (!date) return dayKey;
  return (long ? DAY_MONTH_LONG : DAY_MONTH_SHORT).format(date);
}

/** `Mon 30 Nov` for a column heading. */
export function columnLabel(dayKey: string): string {
  return `${weekdayLabel(dayKey)} ${dayMonthLabel(dayKey)}`;
}

/**
 * `30 Nov – 6 Dec 2026` for the selected week. The year appears once at the
 * end, except when the week straddles a new year and needs both years.
 */
export function weekRangeLabel(start: string, end: string): string {
  const startDate = labelDate(start);
  const endDate = labelDate(end);
  if (!startDate || !endDate) return `${start} – ${end}`;

  const startYear = startDate.getFullYear();
  const endYear = endDate.getFullYear();
  const startText = dayMonthLabel(start, true);
  const endText = dayMonthLabel(end, true);
  return startYear === endYear
    ? `${startText} – ${endText} ${endYear}`
    : `${startText} ${startYear} – ${endText} ${endYear}`;
}

/** The Monday of the week containing a day key. */
export function mondayOf(dayKey: string): string {
  return weekStart(dayKey);
}

/**
 * The anchor for the previous or next week. The anchor moves by whole weeks
 * from its own Monday, so it can never drift into a different weekday.
 */
export function shiftWeek(dayKey: string, weeks: number): string {
  return addDays(weekStart(dayKey), weeks * WEEK_LENGTH);
}

/** The largest planned or worked figure in the week; zero bars need a scale. */
export function weekBarScale(days: readonly WeekDay[]): number {
  let scale = 0;
  for (const day of days) {
    scale = Math.max(scale, day.stats.plannedMinutes, day.stats.workedMinutes);
  }
  return Math.max(1, scale);
}

export interface BarRatio {
  /** Planned bar width, 0..100. */
  plannedPct: number;
  /** Worked bar width, 0..100. */
  workedPct: number;
  /** Worked over planned, 0..1; null when nothing was planned. */
  ratio: number | null;
}

/**
 * The twin bar's geometry. Both bars share one scale so a day that worked more
 * than it planned reads longer, not capped at full. A day with no plan and no
 * work is two empty bars, not a division by zero.
 */
export function barRatio(stats: DayStats, scale: number): BarRatio {
  const safeScale = Math.max(1, scale);
  const plannedPct = Math.min(100, Math.max(0, (stats.plannedMinutes / safeScale) * 100));
  const workedPct = Math.min(100, Math.max(0, (stats.workedMinutes / safeScale) * 100));
  const ratio =
    stats.plannedMinutes > 0
      ? Math.min(1, Math.max(0, stats.workedMinutes / stats.plannedMinutes))
      : null;
  return { plannedPct, workedPct, ratio };
}

/** The seven days a board should draw when the read has not answered yet. */
export function emptyWeek(dayKey: string): WeekPayload {
  const start = mondayOf(dayKey);
  const days: WeekDay[] = Array.from({ length: WEEK_LENGTH }, (_, index) => ({
    day: addDays(start, index),
    sealed: false,
    markedOff: false,
    blocks: [],
    stats: { plannedMinutes: 0, workedMinutes: 0 },
  }));
  return {
    start,
    end: days[days.length - 1]?.day ?? start,
    days,
    stats: { plannedMinutes: 0, workedMinutes: 0 },
    generatedAt: new Date().toISOString(),
  };
}

/** Active blocks on a day: exclude interrupted history rows parked in backlog. */
export function activeWeekBlocks(blocks: readonly DayBlock[]): DayBlock[] {
  return blocks.filter((block) => !block.interrupted);
}

/** True when no column has an active block. A planned-but-unworked day is not empty. */
export function isWeekEmpty(week: WeekPayload): boolean {
  return week.days.every((day) => activeWeekBlocks(day.blocks).length === 0);
}

/**
 * The week total for a column set. Kept as a separate function because the
 * board recomputes after a local move before any read answers.
 */
export function weekTotal(days: readonly WeekDay[]): DayStats {
  return days.reduce(
    (total, day) => ({
      plannedMinutes: total.plannedMinutes + day.stats.plannedMinutes,
      workedMinutes: total.workedMinutes + day.stats.workedMinutes,
    }),
    { plannedMinutes: 0, workedMinutes: 0 },
  );
}

/** Recompute the week's totals from its columns. Never stored, never authored. */
export function withRecalculatedTotal(week: WeekPayload): WeekPayload {
  return { ...week, stats: weekTotal(week.days) };
}

/**
 * The bar a day gets after a block moves away or arrives, before a read lands.
 * Planned minutes follow the block's window; worked minutes stay with the day
 * the work happened, exactly as the service derives them.
 */
export function statsWithBlockDelta(stats: DayStats, block: DayBlock, direction: -1 | 1): DayStats {
  const planned = Math.max(0, block.endMin - block.startMin);
  return {
    plannedMinutes: Math.max(0, stats.plannedMinutes + direction * planned),
    workedMinutes: stats.workedMinutes,
  };
}

/**
 * Apply a confirmed cross-day move to the board before the next read lands.
 * The moved block leaves its old column and joins the new one; the source day's
 * worked minutes stay put, because sessions belong to the day they ran.
 */
export function applyBlockMove(
  week: WeekPayload,
  blockId: string,
  toDay: string,
  moved: DayBlock,
): WeekPayload {
  let fromDay: string | null = null;
  let original: DayBlock | null = null;
  for (const day of week.days) {
    const found = day.blocks.find((block) => block.id === blockId);
    if (found) {
      fromDay = day.day;
      original = found;
      break;
    }
  }
  if (!fromDay || !original) return week;

  const days = week.days.map((day) => {
    if (day.day === fromDay) {
      return {
        ...day,
        blocks: withConflicts(day.blocks.filter((block) => block.id !== blockId)),
        stats: statsWithBlockDelta(day.stats, original as DayBlock, -1),
      };
    }
    if (day.day === toDay) {
      return {
        ...day,
        blocks: withConflicts([...day.blocks, moved]),
        stats: statsWithBlockDelta(day.stats, moved, 1),
      };
    }
    return day;
  });

  return withRecalculatedTotal({ ...week, days });
}

/** Mark every block that overlaps another on its day, with the one rule in `blocks.ts`. */
function withConflicts(blocks: readonly DayBlock[]): DayBlock[] {
  const conflicting = conflictIds(blocks);
  return blocks.map((block) => ({ ...block, conflict: conflicting.has(block.id) }));
}

/** Apply the confirmed copies to the target column before the next read. */
export function applyCopiedBlocks(
  week: WeekPayload,
  toDay: string,
  blocks: readonly DayBlock[],
): WeekPayload {
  const days = week.days.map((day) => {
    if (day.day !== toDay) return day;
    return {
      ...day,
      blocks: withConflicts([...day.blocks, ...blocks]),
      stats: blocks.reduce(
        (stats, block) => statsWithBlockDelta(stats, block, 1),
        day.stats,
      ),
    };
  });
  return withRecalculatedTotal({ ...week, days });
}

/**
 * The backlog strip's order: open items only, oldest first, ties broken by id so
 * the list never reorders between two reads that carry the same timestamps. The
 * wait is the point of the strip, so age is the sort, not the title.
 */
export function openBacklogItems(items: readonly BacklogItem[]): BacklogItem[] {
  return items
    .filter((item) => item.status === 'open')
    .sort((a, b) => {
      if (a.enteredAt !== b.enteredAt) return a.enteredAt < b.enteredAt ? -1 : 1;
      return a.id.localeCompare(b.id);
    });
}

/**
 * The sentence a copy is refused with, or null when it can go ahead. The two
 * refusals are the same two the service makes: copying a day onto itself is a
 * duplicate, and a sealed day cannot change. Answering them here keeps the
 * sentence instant; the service still refuses both if the board is ever wrong.
 */
export function copyPlanRefusal(
  from: string,
  to: string,
  days: readonly WeekDay[],
): string | null {
  if (from === to) {
    return `${columnLabel(from)} is the same day. Pick a different day to copy the plan to.`;
  }
  const target = days.find((day) => day.day === to) ?? null;
  if (target?.sealed) {
    return `${columnLabel(to)} is sealed. A sealed day cannot be changed.`;
  }
  if (target?.markedOff) {
    return `${columnLabel(to)} is off. Resume the day before scheduling blocks on it.`;
  }
  return null;
}

/**
 * One minute range that would land on top of one already planned. A copy never
 * overwrites: it adds a block beside what is there, so the overlap is a fact the
 * person is shown before they confirm, not a block the page quietly replaces.
 */
export interface CopyCollision {
  /** The block already planned on the target day. */
  existing: DayBlock;
  /** The source block whose window would overlap it. */
  incoming: DayBlock;
  /** Whole minutes the two windows share; always greater than zero. */
  overlapMinutes: number;
}

/**
 * What a copy would do, before it does it: the source's blocks, one per
 * `block.created` event the service will write, and every minute range on the
 * target day that they would land on. Nothing is filtered out: a collision is
 * reported, never resolved by the page.
 */
export interface CopyPlanPreview {
  from: string;
  to: string;
  /** The source plan, in the order the column draws it. */
  blocks: DayBlock[];
  collisions: CopyCollision[];
}

/** Shared minutes in two half-open windows `[startMin, endMin)`, or zero. */
export function windowOverlap(
  a: { startMin: number; endMin: number },
  b: { startMin: number; endMin: number },
): number {
  if (!rangesOverlap(a.startMin, a.endMin, b.startMin, b.endMin)) return 0;
  return Math.min(a.endMin, b.endMin) - Math.max(a.startMin, b.startMin);
}

/**
 * The plan a copy would write, with every collision it would create. An empty
 * source is an empty copy, not an error: there is simply nothing to emit. A
 * source or target that is not one of the week's days answers an empty preview,
 * because the board cannot promise a day it cannot see.
 */
export function copyPlanPreview(
  days: readonly WeekDay[],
  from: string,
  to: string,
): CopyPlanPreview {
  const source = days.find((day) => day.day === from) ?? null;
  const target = days.find((day) => day.day === to) ?? null;
  if (!source || !target) return { from, to, blocks: [], collisions: [] };

  const blocks = activeWeekBlocks(source.blocks);
  const existingBlocks = activeWeekBlocks(target.blocks);
  const collisions: CopyCollision[] = [];
  for (const incoming of blocks) {
    for (const existing of existingBlocks) {
      const overlapMinutes = windowOverlap(incoming, existing);
      if (overlapMinutes > 0) collisions.push({ existing, incoming, overlapMinutes });
    }
  }

  // Stable order: by the copy's own start, then the block already there, so the
  // confirm lists the same collisions in the same order on every render.
  collisions.sort(
    (a, b) =>
      a.incoming.startMin - b.incoming.startMin ||
      a.existing.startMin - b.existing.startMin ||
      a.incoming.title.localeCompare(b.incoming.title) ||
      a.existing.title.localeCompare(b.existing.title),
  );

  return { from, to, blocks, collisions };
}

/** One collision as the sentence the confirm shows. */
export function collisionLabel(collision: CopyCollision): string {
  const { incoming, existing, overlapMinutes } = collision;
  return `${incoming.title} ${formatDayMinutes(incoming.startMin)}–${formatDayMinutes(incoming.endMin)} would overlap ${existing.title} ${formatDayMinutes(existing.startMin)}–${formatDayMinutes(existing.endMin)} (${formatDuration(overlapMinutes)}).`;
}
