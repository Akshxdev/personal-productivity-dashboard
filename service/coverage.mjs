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
 * Minutes per task, accumulated across that task's blocks. Coverage itself
 * stays per block (GLOSSARY: Task, Coverage): a task may hold one done block
 * and one missed block without the two hiding each other.
 *
 * A task has no table yet, so its identity is its taskId when one is set and
 * its title in words otherwise. The key keeps the two apart, so a task id that
 * happens to equal a title cannot merge two tasks.
 *
 * @template {{ taskId: string | null, title: string, plannedMinutes: number, workedMinutes: number }} Block
 * @param {readonly Block[]} blocks
 * @returns {Array<{ taskId: string | null, title: string, plannedMinutes: number, workedMinutes: number }>}
 */
export function taskTotals(blocks) {
  /** @type {Map<string, { taskId: string | null, title: string, plannedMinutes: number, workedMinutes: number }>} */
  const totals = new Map();

  for (const block of blocks) {
    const key =
      block.taskId === null ? `title:${block.title}` : `id:${block.taskId}`;
    const total = totals.get(key);
    if (total) {
      total.plannedMinutes += block.plannedMinutes;
      total.workedMinutes += block.workedMinutes;
      continue;
    }
    totals.set(key, {
      taskId: block.taskId,
      title: block.title,
      plannedMinutes: block.plannedMinutes,
      workedMinutes: block.workedMinutes,
    });
  }

  return [...totals.values()].sort(
    (a, b) => b.plannedMinutes - a.plannedMinutes || a.title.localeCompare(b.title),
  );
}
