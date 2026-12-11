/**
 * Coverage and outcome are DERIVED, never authored (ADR 0001). The facts are
 * the session events; the sessions projection is their span; coverage is the
 * minutes worked inside a block over the minutes that block planned. Nothing
 * here writes. Reading a day through these functions cannot change it.
 *
 * The bands are the GLOSSARY's, exactly:
 *
 *   coverage >= 0.9  done
 *   coverage >= 0.5  partial
 *   coverage  > 0    slip
 *   coverage == 0    missed
 *
 * `interrupted` and `dropped` are causes carried beside an outcome, not bands
 * of coverage, so they cannot appear here.
 */

export const DONE_COVERAGE = 0.9;
export const PARTIAL_COVERAGE = 0.5;

/** @typedef {'done' | 'partial' | 'slip' | 'missed'} Outcome */

/**
 * Minutes a block planned. A block is validated to be at least fifteen minutes
 * long, so this is positive for every block the write path accepts; clamping
 * keeps a corrupted projection from dividing by zero.
 *
 * @param {{ startMin: number, endMin: number }} block
 * @returns {number}
 */
export function plannedMinutesOf(block) {
  return Math.max(0, block.endMin - block.startMin);
}

/**
 * Minutes worked over minutes planned, from 0 to 1 (GLOSSARY: Coverage).
 * More work than planned is still one block's worth of coverage: the day's
 * worked minutes stay honest, the block cannot be more than fully covered.
 *
 * @param {number} workedMinutes
 * @param {number} plannedMinutes
 * @returns {number}
 */
export function coverageOf(workedMinutes, plannedMinutes) {
  if (
    !Number.isFinite(workedMinutes) ||
    !Number.isFinite(plannedMinutes) ||
    plannedMinutes <= 0
  ) {
    return 0;
  }
  const ratio = workedMinutes / plannedMinutes;
  return Math.min(1, Math.max(0, ratio));
}

/**
 * The band a coverage figure falls in. Exactly 0.9 is done and exactly 0.5 is
 * partial: the thresholds are inclusive, and the tests pin both edges.
 *
 * @param {number} coverage
 * @returns {Outcome}
 */
export function outcomeOf(coverage) {
  if (!Number.isFinite(coverage) || coverage <= 0) return 'missed';
  if (coverage >= DONE_COVERAGE) return 'done';
  if (coverage >= PARTIAL_COVERAGE) return 'partial';
  return 'slip';
}

/**
 * The outcome a block reports at this moment. One rule, in one place, so the
 * day read and every write answer cannot disagree.
 *
 * `null` means the outcome is not knowable yet, and it is not `missed`:
 *
 * - the block has an open session: it is in progress;
 * - it is on a future day: it has not happened yet;
 * - it is today and the block has not ended: it is not due yet.
 *
 * A sealed day is over, so nothing on it can still be ahead of us: every block
 * gets a band, even one whose session is still open. Sealing is the one fact
 * that turns "not knowable yet" into "knowable now". A past block with no work
 * is still `missed`, and a block on another past day is judged by its coverage.
 *
 * @param {{ coverage: number, endMin: number, hasOpenSession: boolean, isToday: boolean, isFuture?: boolean, nowMinutes: number, sealed: boolean }} input
 * @returns {Outcome | null}
 */
export function outcomeForBlock({
  coverage,
  endMin,
  hasOpenSession,
  isToday,
  isFuture = false,
  nowMinutes,
  sealed,
}) {
  if (sealed) return outcomeOf(coverage);
  if (hasOpenSession) return null;
  if (isFuture) return null;
  if (isToday && endMin > nowMinutes) return null;
  return outcomeOf(coverage);
}
