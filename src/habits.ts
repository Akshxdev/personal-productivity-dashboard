import type { Habit, HabitDay, HabitsPayload } from './api';

/**
 * The pure rules of the habit grid. The service derives the streak; this module
 * only reads what it was told, and optimistically applies a tick the moment the
 * cell is pressed so the cell answers at once.
 *
 * The streak rule itself is NOT here. It lives once, in `service/habits.mjs`,
 * because a second implementation is a second answer to the same question. The
 * page prints the number the service derived, and the tests that pin the rule
 * are the service's.
 */

/** A write result the panel can render: the habit, or the detail to show. */
export type HabitWriteResult = { ok: true; value: Habit } | { ok: false; detail: string };

/** Habits that are still standing, in the order the service gave them. */
export function activeHabits(habits: readonly Habit[]): Habit[] {
  return habits.filter((habit) => habit.retiredAt === null);
}

/** The day a grid cell stands for: the window's days, oldest first. */
export function gridDays(payload: HabitsPayload): HabitDay[] {
  return payload.days;
}

/**
 * Flip one cell on screen before the service answers. A tick is a day in the
 * habit's list; an untick removes it. The confirmed surface replaces this a
 * moment later, so the two can never drift.
 */
export function applyTick(
  payload: HabitsPayload,
  habitId: string,
  day: string,
  ticked: boolean,
): HabitsPayload {
  return {
    ...payload,
    habits: payload.habits.map((habit) => {
      if (habit.id !== habitId) return habit;
      const days = new Set(habit.ticks);
      if (ticked) days.add(day);
      else days.delete(day);
      return { ...habit, ticks: [...days].sort() };
    }),
    days: payload.days.map((entry) => {
      if (entry.day !== day) return entry;
      const ticks = { ...entry.ticks };
      if (ticked) ticks[habitId] = true;
      else delete ticks[habitId];
      return { ...entry, ticks };
    }),
  };
}

/** Replace one habit and keep the order; append it if it is new. */
export function replaceHabit(habits: readonly Habit[], updated: Habit): Habit[] {
  const found = habits.some((habit) => habit.id === updated.id);
  const next = found
    ? habits.map((habit) => (habit.id === updated.id ? updated : habit))
    : [...habits, updated];
  return [...next].sort((a, b) => {
    const byOrder = a.order - b.order;
    return byOrder !== 0 ? byOrder : a.id.localeCompare(b.id);
  });
}

/**
 * What one day says about the streak, in words a person can read. The three
 * states the owner's rule names, plus the one it needs for a day that has not
 * ended yet:
 *
 * - `off` — no blocks; neutral, it neither extends nor breaks;
 * - `clean` — scheduled and met;
 * - `failed` — scheduled and not met;
 * - `pending` — today, not sealed, still ahead of itself.
 */
export type DayVerdict = 'off' | 'clean' | 'failed' | 'pending';

export function verdictOf(day: HabitDay): DayVerdict {
  if (!day.scheduled || day.markedOff) return 'off';
  if (!day.judged) return 'pending';
  return day.clean ? 'clean' : 'failed';
}

export const VERDICT_LABEL: Record<DayVerdict, string> = {
  off: 'off',
  clean: 'clean',
  failed: 'failed',
  pending: 'in progress',
};

/**
 * A mark for the same four states. Colour alone is not a state: the legend and
 * the day heading carry this glyph too, so a person who cannot separate the
 * palette still sees which kind of day it was.
 */
export const VERDICT_MARK: Record<DayVerdict, string> = {
  off: '–',
  clean: '✓',
  failed: '×',
  pending: '…',
};

/** The words after the number: `clean day` for one, `clean days` for the rest. */
export function streakUnit(current: number): string {
  return current === 1 ? 'clean day in a row' : 'clean days in a row';
}

/** The whole streak sentence, with the rule stated rather than implied. */
export function streakRun(current: number): string {
  return `${current} ${streakUnit(current)}`;
}

/**
 * Why a zero streak is zero. It is not "never" by default: the service names
 * the last day it could judge, and only when there is none does the page say
 * that no day has been judged. Off days are not judged, so they never become
 * this date.
 */
export function streakZeroReason(lastJudgedDay: string | null): string {
  return lastJudgedDay === null ? 'no judged day yet' : `last judged ${lastJudgedDay}`;
}

/**
 * The line under the streak number. The best run is always stated beside the
 * current one, so a current zero is not mistaken for "never had a run": the
 * streak can be broken and still have a best.
 */
export function streakNote(best: number): string {
  return best === 0 ? 'no clean day yet' : `best ${best}`;
}
