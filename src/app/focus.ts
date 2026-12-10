/**
 * Where focus goes when the node that had it is about to unmount.
 *
 * Switching view or closing a panel removes the element the person was using.
 * Left alone, focus falls to `document.body` and the next Tab starts again at
 * the top of the page. These three functions are the whole rule, kept out of
 * the components so it can be read and tested without a browser:
 *
 *   - a view change lands on the new view: the week board, the month grid,
 *     the archive, or the Day tab; a view that is not mounted falls back to
 *     the tab, so focus always lands on something real;
 *   - a closed drawer returns focus to the control that opened it;
 *   - a finished edit returns focus to the block it renamed.
 *
 * They take and return the small part of a node they use — `focus()` — so a
 * test can hold the rule with plain objects.
 */

/** The only thing a focus target has to be able to do. */
export interface Focusable {
  focus(): void;
}

/** The four views the shell switches between. */
export type ViewName = 'day' | 'week' | 'month' | 'cadence';

export interface ViewFocusTargets {
  /** A control in the view tab list: the way back to the Day. */
  day: Focusable | null | undefined;
  /** The week board's own element. */
  week?: Focusable | null | undefined;
  /** The month grid's own element. */
  month?: Focusable | null | undefined;
  /** The archive's own section. */
  cadence?: Focusable | null | undefined;
}

/** Focus the element if it is there. False when it is not. */
export function focusIfPresent(target: Focusable | null | undefined): boolean {
  if (!target) return false;
  target.focus();
  return true;
}

/**
 * Put focus where the view that just opened is. The board owns the view, so the
 * board takes focus; when the board is not mounted (the day's own view never
 * unmounts, and a slow view may not be there yet) the tab that stands for the
 * view does, so the keyboard is never stranded on the document.
 */
export function focusForView(view: ViewName, targets: ViewFocusTargets): boolean {
  if (view === 'week') {
    return focusIfPresent(targets.week) || focusIfPresent(targets.day);
  }
  if (view === 'month') {
    return focusIfPresent(targets.month) || focusIfPresent(targets.day);
  }
  if (view === 'cadence') {
    return focusIfPresent(targets.cadence) || focusIfPresent(targets.day);
  }
  return focusIfPresent(targets.day);
}

/**
 * Put focus back on the block an edit began on. The block may be gone — a
 * refused create leaves no block, a reload may have replaced the day — and then
 * nothing is focused here, which the caller answers for with the grid.
 */
export function focusBlock(
  blocks: { get(id: string): Focusable | undefined } | null | undefined,
  id: string | null | undefined,
): boolean {
  if (!blocks || !id) return false;
  return focusIfPresent(blocks.get(id));
}
