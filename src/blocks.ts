/**
 * Pure geometry for the day grid. Everything here works in minutes since
 * midnight, which is the unit the service stores and the grid draws. No DOM, so
 * the snapping and conflict rules can be tested without a browser.
 */

export const SNAP_MINUTES = 15;
export const DAY_MINUTES = 1440;
export const MIN_DURATION_MINUTES = 15;
export const DEFAULT_DURATION_MINUTES = 30;
/** The shortest drawn block: a title, a time caption and a grip need the room. */
export const MIN_BLOCK_HEIGHT_PX = 24;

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

/** Clamp a minute offset to the displayed day, 00:00 to 24:00. */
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
  return Math.max(MIN_BLOCK_HEIGHT_PX, ((span.endMin - span.startMin) / 60) * hourHeight - 4);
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

export interface BlockColumn {
  id: string;
  /** Zero-based column within the block's overlap cluster. */
  column: number;
  /** How many columns the cluster needs. */
  columns: number;
  /** Left edge as a percentage of the grid width. */
  left: number;
  /** Width as a percentage of the grid width. */
  width: number;
}

/**
 * Side-by-side geometry for one day. Overlapping blocks form a cluster; each
 * cluster gets as many columns as its busiest minute needs, and every block
 * takes the first column that is free when it starts. A block that ends as the
 * next one begins is adjacent, not overlapping, so it keeps the full width.
 *
 * Percentages, not pixels: the grid width is not known here and the same
 * layout must hold when the window is resized.
 */
export function layoutDay(blocks: readonly RangeLike[]): Map<string, BlockColumn> {
  const ordered = [...blocks].sort(
    (a, b) =>
      a.startMin - b.startMin ||
      a.endMin - b.endMin ||
      a.id.localeCompare(b.id),
  );

  const layout = new Map<string, BlockColumn>();
  let cluster: RangeLike[] = [];
  let clusterEnd = Number.NEGATIVE_INFINITY;

  const flush = () => {
    if (cluster.length === 0) return;

    const columnEnds: number[] = [];
    const assigned = new Map<string, number>();
    for (const block of cluster) {
      let column = columnEnds.findIndex((end) => end <= block.startMin);
      if (column === -1) {
        column = columnEnds.length;
        columnEnds.push(block.endMin);
      } else {
        columnEnds[column] = block.endMin;
      }
      assigned.set(block.id, column);
    }

    const columns = columnEnds.length;
    for (const block of cluster) {
      const column = assigned.get(block.id) ?? 0;
      layout.set(block.id, {
        id: block.id,
        column,
        columns,
        left: (column / columns) * 100,
        width: (1 / columns) * 100,
      });
    }

    cluster = [];
    clusterEnd = Number.NEGATIVE_INFINITY;
  };

  for (const block of ordered) {
    if (cluster.length > 0 && block.startMin >= clusterEnd) flush();
    cluster.push(block);
    clusterEnd = Math.max(clusterEnd, block.endMin);
  }
  flush();

  return layout;
}
