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
  interrupted?: boolean;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * The nearest mark on a step. The grid is fifteen minutes; a drag that holds
 * Shift asks for one-minute precision, and the commit rounds back to the grid
 * the record accepts.
 */
export function snapMinutes(minutes: number, step: number = SNAP_MINUTES): number {
  if (!Number.isFinite(minutes)) return 0;
  const size = Number.isFinite(step) && step > 0 ? step : SNAP_MINUTES;
  return Math.round(minutes / size) * size;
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
 * Clamp a newly clicked draft or hover slot to the free gap before the next
 * scheduled block, keeping at least MIN_DURATION_MINUTES.
 */
export function fitCreateRange(
  clickedMinute: number,
  blocks: readonly RangeLike[],
  durationMinutes: number = DEFAULT_DURATION_MINUTES,
): MinuteRange {
  const startMin = clamp(
    snapMinutes(clickedMinute),
    0,
    DAY_MINUTES - MIN_DURATION_MINUTES,
  );
  let maxEnd = Math.min(DAY_MINUTES, startMin + durationMinutes);
  for (const block of blocks) {
    if (block.interrupted) continue;
    if (block.startMin > startMin && block.startMin < maxEnd) {
      maxEnd = block.startMin;
    }
  }
  return clampRange({
    startMin,
    endMin: Math.max(startMin + MIN_DURATION_MINUTES, maxEnd),
  });
}

/**
 * Move a block by a minute offset, keeping its duration. Used by pointer drag
 * and by ArrowUp/ArrowDown.
 */
export function moveRange(
  range: MinuteRange,
  deltaMinutes: number,
  step: number = SNAP_MINUTES,
): MinuteRange {
  const base = clampRange(range);
  const duration = base.endMin - base.startMin;
  const startMin = clamp(
    snapMinutes(base.startMin + deltaMinutes, step),
    0,
    DAY_MINUTES - duration,
  );
  return { startMin, endMin: startMin + duration };
}

/**
 * Drag the bottom edge by a minute offset. Used by the pointer resize handle
 * and by Alt+ArrowUp/Alt+ArrowDown.
 */
export function resizeRange(
  range: MinuteRange,
  deltaMinutes: number,
  step: number = SNAP_MINUTES,
): MinuteRange {
  const base = clampRange(range);
  const endMin = clamp(
    snapMinutes(base.endMin + deltaMinutes, step),
    base.startMin + MIN_DURATION_MINUTES,
    DAY_MINUTES,
  );
  return { startMin: base.startMin, endMin };
}

/**
 * Drag the top edge by a minute offset, keeping the end fixed. The block keeps
 * its fifteen-minute minimum, so the top can never pass the bottom.
 */
export function resizeRangeTop(
  range: MinuteRange,
  deltaMinutes: number,
  step: number = SNAP_MINUTES,
): MinuteRange {
  const base = clampRange(range);
  const startMin = clamp(
    snapMinutes(base.startMin + deltaMinutes, step),
    0,
    base.endMin - MIN_DURATION_MINUTES,
  );
  return { startMin, endMin: base.endMin };
}

/**
 * Round a preview to the quarter-hour grid the record accepts. A Shift drag
 * previews exact minutes; this is what is actually written.
 */
export function roundRangeToGrid(range: MinuteRange): MinuteRange {
  const base = clampRange(range);
  return clampRange({
    startMin: snapMinutes(base.startMin),
    endMin: snapMinutes(base.endMin),
  });
}

/** Minutes at a vertical offset from the top of the grid, unsnapped. */
export function minutesAtOffset(offsetPx: number, hourHeight: number): number {
  if (!Number.isFinite(offsetPx) || !Number.isFinite(hourHeight) || hourHeight <= 0) {
    return 0;
  }
  return clamp((offsetPx / hourHeight) * 60, 0, DAY_MINUTES);
}

/** Minutes at a vertical offset from the top of the grid, snapped to a step. */
export function snappedMinutesAtOffset(
  offsetPx: number,
  hourHeight: number,
  step: number = SNAP_MINUTES,
): number {
  return snapMinutes(minutesAtOffset(offsetPx, hourHeight), step);
}

/** Signed delta in minutes for a vertical drag distance, preserving negative (upward) drags. */
export function snappedDeltaMinutes(
  deltaPx: number,
  hourHeight: number,
  step: number = SNAP_MINUTES,
): number {
  if (!Number.isFinite(deltaPx) || !Number.isFinite(hourHeight) || hourHeight <= 0) {
    return 0;
  }
  return snapMinutes((deltaPx / hourHeight) * 60, step);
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

/**
 * Minimum time span in minutes needed so consecutive minimum-height blocks
 * stay visually clear of each other at a given hourHeight.
 */
export function minVisualSpanMinutes(hourHeight: number): number {
  if (!Number.isFinite(hourHeight) || hourHeight <= 0) {
    return MIN_DURATION_MINUTES;
  }
  return Math.max(MIN_DURATION_MINUTES, Math.ceil(((MIN_BLOCK_HEIGHT_PX + 2) / hourHeight) * 60));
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

/** Every id that overlaps at least one other active block on the same day. */
export function conflictIds(blocks: readonly RangeLike[]): Set<string> {
  const conflicting = new Set<string>();
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (!block || block.interrupted) continue;
    for (let other = index + 1; other < blocks.length; other += 1) {
      const candidate = blocks[other];
      if (!candidate || candidate.interrupted) continue;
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
export function layoutDay(
  blocks: readonly RangeLike[],
  minSpanMinutes: number = 0,
): Map<string, BlockColumn> {
  const ordered = [...blocks].sort(
    (a, b) =>
      a.startMin - b.startMin ||
      a.endMin - b.endMin ||
      a.id.localeCompare(b.id),
  );

  const effectiveMinSpan =
    Number.isFinite(minSpanMinutes) && minSpanMinutes > 0 ? minSpanMinutes : 0;
  const visualEnd = (block: RangeLike) =>
    Math.max(block.endMin, block.startMin + effectiveMinSpan);

  const layout = new Map<string, BlockColumn>();
  let cluster: RangeLike[] = [];
  let clusterEnd = Number.NEGATIVE_INFINITY;

  const flush = () => {
    if (cluster.length === 0) return;

    const columnEnds: number[] = [];
    const assigned = new Map<string, number>();
    for (const block of cluster) {
      const end = visualEnd(block);
      let column = columnEnds.findIndex((colEnd) => colEnd <= block.startMin);
      if (column === -1) {
        column = columnEnds.length;
        columnEnds.push(end);
      } else {
        columnEnds[column] = end;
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
    clusterEnd = Math.max(clusterEnd, visualEnd(block));
  }
  flush();

  return layout;
}

/** Every block a range would overlap, ignoring the block being edited. */
export function overlapsOf<T extends RangeLike>(
  range: MinuteRange,
  blocks: readonly T[],
  ignoreId?: string,
): T[] {
  const span = clampRange(range);
  return blocks.filter(
    (block) =>
      block.id !== ignoreId &&
      rangesOverlap(span.startMin, span.endMin, block.startMin, block.endMin),
  );
}

/** One block's before and after, for a push plan and its undo. */
export interface RangeShift {
  id: string;
  from: MinuteRange;
  to: MinuteRange;
}

/**
 * What a move onto other blocks would do: nothing, push them out of the way,
 * or refuse because the day has no room. The preview reads this before the
 * pointer is released, so the result is known before it is committed.
 */
export type PushPlan =
  | { kind: 'clear'; range: MinuteRange; shifts: RangeShift[] }
  | { kind: 'push'; range: MinuteRange; shifts: RangeShift[] }
  | { kind: 'refused'; range: MinuteRange; reason: string; withIds: string[] };

/**
 * Resolve a moved range against the day by pushing overlapping blocks away,
 * down when they start at or after the moved block and up when they start
 * before it. A push cascades: the block it lands on is pushed too. When any
 * block would leave the day, the whole move is refused with the reason and the
 * blocks that caused it.
 *
 * Only the moved block's landing is guaranteed clear. Existing overlaps
 * elsewhere are left alone: they are already marked, and a move is not the
 * place to silently rearrange unrelated blocks.
 */
export function planPush<T extends RangeLike & { title?: string }>(
  range: MinuteRange,
  blocks: readonly T[],
  ignoreId?: string,
): PushPlan {
  const moved = clampRange(range);
  const titleOf = new Map(blocks.map((block) => [block.id, block.title ?? block.id]));

  interface Work { id: string; startMin: number; endMin: number }
  const working: Work[] = blocks
    .filter((block) => block.id !== ignoreId)
    .map((block) => ({ id: block.id, startMin: block.startMin, endMin: block.endMin }));
  const origin = new Map(working.map((block) => [block.id, { startMin: block.startMin, endMin: block.endMin }]));

  const hits = (block: Work) =>
    rangesOverlap(moved.startMin, moved.endMin, block.startMin, block.endMin);

  const first = working.filter(hits);
  if (first.length === 0) return { kind: 'clear', range: moved, shifts: [] };

  const queue: { id: string; direction: 1 | -1; awayFrom: MinuteRange }[] = first.map(
    (block) => ({
      id: block.id,
      direction: block.startMin >= moved.startMin ? 1 : -1,
      awayFrom: moved,
    }),
  );
  const seen = new Set<string>();

  for (let step = 0; step < working.length * 6 && queue.length > 0; step += 1) {
    const job = queue.shift();
    if (!job) break;
    const block = working.find((candidate) => candidate.id === job.id);
    if (!block) continue;
    const key = `${job.id}:${job.direction}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const duration = block.endMin - block.startMin;
    const startMin = job.direction === 1 ? job.awayFrom.endMin : job.awayFrom.startMin - duration;
    if (startMin < 0 || startMin + duration > DAY_MINUTES) {
      return {
        kind: 'refused',
        range: moved,
        reason:
          job.direction === 1
            ? `“${titleOf.get(block.id) ?? block.id}” has no room left after it; the day ends at 24:00.`
            : `“${titleOf.get(block.id) ?? block.id}” has no room before it; the day starts at 00:00.`,
        withIds: [block.id],
      };
    }
    block.startMin = startMin;
    block.endMin = startMin + duration;

    for (const other of working) {
      if (other.id === block.id) continue;
      if (!rangesOverlap(block.startMin, block.endMin, other.startMin, other.endMin)) continue;
      queue.push({
        id: other.id,
        direction: job.direction,
        awayFrom: { startMin: block.startMin, endMin: block.endMin },
      });
    }
  }

  const still = working.filter(hits);
  const stuck = still[0];
  if (stuck) {
    return {
      kind: 'refused',
      range: moved,
      reason: `The day is too full to move this without overlapping “${titleOf.get(stuck.id) ?? stuck.id}”.`,
      withIds: still.map((block) => block.id),
    };
  }

  const shifts: RangeShift[] = [];
  for (const block of working) {
    const before = origin.get(block.id);
    if (!before) continue;
    if (before.startMin === block.startMin && before.endMin === block.endMin) continue;
    shifts.push({
      id: block.id,
      from: { startMin: before.startMin, endMin: before.endMin },
      to: { startMin: block.startMin, endMin: block.endMin },
    });
  }
  return { kind: 'push', range: moved, shifts };
}

/**
 * The first free slot of `duration` minutes at or after `fromMin`, wrapping
 * once to the start of the day. Null when the day has no room at all. This is
 * the keyboard's reschedule: the same move a drag makes, without a pointer.
 */
export function nextFreeRange<T extends RangeLike>(
  blocks: readonly T[],
  durationMinutes: number,
  fromMin: number,
  ignoreId?: string,
): MinuteRange | null {
  const duration = clamp(durationMinutes, MIN_DURATION_MINUTES, DAY_MINUTES);
  const latest = DAY_MINUTES - duration;
  const start = clamp(snapMinutes(fromMin), 0, latest);
  const others = blocks.filter((block) => block.id !== ignoreId);

  for (let minute = start; minute <= latest; minute += SNAP_MINUTES) {
    const candidate = { startMin: minute, endMin: minute + duration };
    if (overlapsOf(candidate, others).length === 0) return candidate;
  }
  for (let minute = 0; minute < start; minute += SNAP_MINUTES) {
    const candidate = { startMin: minute, endMin: minute + duration };
    if (overlapsOf(candidate, others).length === 0) return candidate;
  }
  return null;
}
