import type { Outcome } from './api';

/**
 * The words and numbers for coverage. The arithmetic lives in the service,
 * derived from sessions; this module only renders what the service said, so a
 * cached read and a live read read the same on screen.
 */

export const OUTCOME_LABEL: Record<Outcome, string> = {
  done: 'done',
  partial: 'partial',
  slip: 'slip',
  missed: 'missed',
};

/**
 * A duration a person can scan: `0m`, `45m`, `2h`, `2h 15m`. Whole minutes,
 * never a decimal. A day with no blocks reads `0m`, not an empty space.
 */
export function formatDuration(totalMinutes: number): string {
  const whole = Number.isFinite(totalMinutes) ? Math.max(0, Math.round(totalMinutes)) : 0;
  const hours = Math.floor(whole / 60);
  const minutes = whole % 60;

  if (hours === 0) return `${minutes}m`;
  if (minutes === 0) return `${hours}h`;
  return `${hours}h ${minutes}m`;
}

/**
 * A coverage figure as a whole percentage. Null stays null: a cached block
 * written before coverage existed has no number, and showing `0%` would claim
 * it was missed.
 */
export function formatCoverage(coverage: number | null): string | null {
  if (coverage === null || !Number.isFinite(coverage)) return null;
  const clamped = Math.min(1, Math.max(0, coverage));
  return `${Math.round(clamped * 100)}%`;
}

/** `62% · partial`, or null when the block has no coverage to state. */
export function coverageLabel(
  coverage: number | null,
  outcome: Outcome | null,
): string | null {
  const percentage = formatCoverage(coverage);
  if (percentage === null || outcome === null) return null;
  return `${percentage} · ${OUTCOME_LABEL[outcome]}`;
}
