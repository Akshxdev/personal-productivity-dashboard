/**
 * Pure geometry for the day grid. Everything here works in minutes since
 * 05:00, which is the unit the service stores and the grid draws. No DOM, so
 * the snapping and conflict rules can be tested without a browser.
 */

export const SNAP_MINUTES = 15;
export const DAY_MINUTES = 1440;
export const MIN_DURATION_MINUTES = 15;
export const DEFAULT_DURATION_MINUTES = 30;
export const RESIZE_HANDLE_PX = 10;

export interface MinuteRange {
  startMin: number;
  endMin: number;
}

export interface RangeLike {
  id: string;
  startMin: number;
  endMin: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** The nearest fifteen-minute mark. */
export function snapMinutes(minutes: number): number {
  return Math.round(minutes / SNAP_MINUTES) * SNAP_MINUTES;
}

/** Clamp a minute offset to the displayed day, 05:00 to 05:00. */
export function clampMinutes(minutes: number): number {
  return clamp(minutes, 0, DAY_MINUTES);
}

/**
 * Clamp a range to the day and to the minimum duration. A block may never be
 * shorter than fifteen minutes, so a collapsed range becomes one quarter.
 */
export function clampRange(range: MinuteRange): MinuteRange {
  const rawStart = Number.isFinite(range.startMin) ? Math.trunc(range.startMin) : 0;
  const rawEnd = Number.isFinite(range.endMin)
    ? Math.trunc(range.endMin)
    : rawStart + MIN_DURATION_MINUTES;

  const startMin = clamp(rawStart, 0, DAY_MINUTES - MIN_DURATION_MINUTES);
  const endMin = clamp(rawEnd, startMin + MIN_DURATION_MINUTES, DAY_MINUTES);
  return { startMin, endMin };
}

/** A new block for the spot someone clicked, thirty minutes long by default. */
export function createRange(
  clickedMinute: number,
  durationMinutes: number = DEFAULT_DURATION_MINUTES,
): MinuteRange {
  const startMin = clamp(
    snapMinutes(clickedMinute),
    0,
    DAY_MINUTES - MIN_DURATION_MINUTES,
  );
  return clampRange({ startMin, endMin: startMin + durationMinutes });
}

/**
 * Move a block by a minute offset, keeping its duration. Used by pointer drag
 * and by ArrowUp/ArrowDown.
 */
export function moveRange(range: MinuteRange, deltaMinutes: number): MinuteRange {
  const base = clampRange(range);
  const duration = base.endMin - base.startMin;
  const startMin = clamp(
    snapMinutes(base.startMin + deltaMinutes),
    0,
    DAY_MINUTES - duration,
  );
  return { startMin, endMin: startMin + duration };
}

/**
 * Drag the bottom edge by a minute offset. Used by the pointer resize handle
 * and by Shift+ArrowUp/Shift+ArrowDown.
 */
export function resizeRange(range: MinuteRange, deltaMinutes: number): MinuteRange {
  const base = clampRange(range);
  const endMin = clamp(
    snapMinutes(base.endMin + deltaMinutes),
    base.startMin + MIN_DURATION_MINUTES,
    DAY_MINUTES,
  );
  return { startMin: base.startMin, endMin };
}

/** Minutes at a vertical offset from the top of the grid, snapped to 15. */
export function snappedMinutesAtOffset(offsetPx: number, hourHeight: number): number {
  if (!Number.isFinite(offsetPx) || !Number.isFinite(hourHeight) || hourHeight <= 0) {
    return 0;
  }
  return snapMinutes((offsetPx / hourHeight) * 60);
}

/** The top edge of a block, in pixels from the top of the grid. */
export function blockTop(startMin: number, hourHeight: number): number {
  return (startMin / 60) * hourHeight;
}

/** The drawn height of a block. Keep it tall enough for a title and a grip. */
export function blockHeight(range: MinuteRange, hourHeight: number): number {
  const span = clampRange(range);
  return Math.max(18, ((span.endMin - span.startMin) / 60) * hourHeight - 4);
}

/** Half-open overlap: a block ending at 10:00 and one starting at 10:00 are adjacent, not conflicting. */
export function rangesOverlap(
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
): boolean {
  return aStart < bEnd && bStart < aEnd;
}

/** Every id that overlaps at least one other block on the same day. */
export function conflictIds(blocks: readonly RangeLike[]): Set<string> {
  const conflicting = new Set<string>();
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (!block) continue;
    for (let other = index + 1; other < blocks.length; other += 1) {
      const candidate = blocks[other];
      if (!candidate) continue;
      if (
        rangesOverlap(block.startMin, block.endMin, candidate.startMin, candidate.endMin)
      ) {
        conflicting.add(block.id);
        conflicting.add(candidate.id);
      }
    }
  }
  return conflicting;
}

/** The block whose window contains a minute, if any. */
export function blockAtMinute<T extends RangeLike>(
  blocks: readonly T[],
  minute: number,
): T | null {
  return blocks.find((block) => block.startMin <= minute && minute < block.endMin) ?? null;
}
