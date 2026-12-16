/**
 * Geometry for the Day timeline's current-time positioning and scroll rail.
 *
 * The scroll helper and the custom scrollbar read the same layout numbers the
 * browser gives the `.shell-day-scroll` port. Keeping the arithmetic here makes
 * the clamping rules testable without a DOM.
 */

/** One hour slot on the Day grid (DayGrid exports 54px per hour). */
export const HOUR_SLOT_HEIGHT = 54;

/** When the now line is this close to the viewport edge, treat it as out of view. */
export const NOW_OUT_OF_VIEW_MARGIN = 24;

export interface NowScrollGeometry {
  gridTop: number;
  lineTop: number;
  clientHeight: number;
  scrollHeight: number;
}

/**
 * Target scrollTop that puts the now line about a third of the way down the
 * timeline, snapped to an hour slot and clamped to the scrollable range.
 */
export function computeNowScrollTop({
  gridTop,
  lineTop,
  clientHeight,
  scrollHeight,
}: NowScrollGeometry): number {
  const rawTarget = lineTop - clientHeight / 3;
  const snapped =
    Math.floor((rawTarget - gridTop) / HOUR_SLOT_HEIGHT) * HOUR_SLOT_HEIGHT + gridTop;
  const maxScroll = Math.max(0, scrollHeight - clientHeight);
  return Math.min(maxScroll, Math.max(0, snapped));
}

export interface NowVisibilityGeometry {
  lineTop: number;
  scrollTop: number;
  clientHeight: number;
}

/**
 * True when the now line has left the scroll port (or sits within the small
 * edge margin where a jump back is still useful). A hidden port (height 0) is
 * never treated as out of view.
 */
export function isNowOutOfView({
  lineTop,
  scrollTop,
  clientHeight,
}: NowVisibilityGeometry): boolean {
  if (clientHeight <= 0) return false;
  return (
    lineTop < scrollTop + NOW_OUT_OF_VIEW_MARGIN ||
    lineTop > scrollTop + clientHeight - NOW_OUT_OF_VIEW_MARGIN
  );
}

export interface ScrollThumbGeometry {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export interface ScrollThumbState {
  visible: boolean;
  top: number;
  ratio: number;
}

/**
 * Thumb transform for the custom rail: the thumb spans the full rail height and
 * is scaled vertically by `ratio` from its top origin, then translated down by
 * `top` pixels into the remaining track.
 */
export function computeScrollThumb({
  scrollTop,
  scrollHeight,
  clientHeight,
}: ScrollThumbGeometry): ScrollThumbState {
  const maxScroll = scrollHeight - clientHeight;
  if (clientHeight <= 0 || maxScroll <= 0) return { visible: false, top: 0, ratio: 1 };
  const ratio = Math.max(0.08, Math.min(1, clientHeight / scrollHeight));
  const travel = clientHeight * (1 - ratio);
  const top = (Math.min(Math.max(0, scrollTop), maxScroll) / maxScroll) * travel;
  return { visible: true, top, ratio };
}
