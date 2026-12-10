/**
 * The one Tab trap for the fixed drawers.
 *
 * The shell fixes the note and log drawers over the page at every width
 * (`position: fixed` in Shell.css), so Tab must never reach the page behind
 * whichever drawer is open. Both drawers call `trapTab`; the wrapping rule
 * itself is `trapTarget`, kept DOM-free so it tests with plain objects.
 */

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'textarea:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

/** The part of a Tab keydown the trap needs. */
export interface TabEventLike {
  shiftKey: boolean;
  preventDefault(): void;
}

/** The part of a drawer element the trap needs. */
export interface FocusableContainer {
  querySelectorAll(selector: string): ArrayLike<HTMLElement>;
}

/**
 * Where Tab should go next: the wrap-around target at either end of the
 * panel, or `null` when Tab may proceed inside it. Focus starting outside
 * the panel wraps to an end, so an opened drawer recaptures it.
 */
export function trapTarget<T>(
  items: readonly T[],
  active: T | null | undefined,
  backwards: boolean,
): T | null {
  if (items.length === 0) return null;
  const first = items[0] ?? null;
  const last = items[items.length - 1] ?? null;
  if (backwards) {
    return active === first || !items.includes(active as T) ? last : null;
  }
  return active === last || !items.includes(active as T) ? first : null;
}

/** Keep Tab inside an overlay, so the page behind it is never reached. */
export function trapTab(
  event: TabEventLike,
  container: FocusableContainer,
  activeElement: Element | null =
    typeof document === 'undefined' ? null : document.activeElement,
): void {
  const items = Array.from(container.querySelectorAll(FOCUSABLE));
  if (items.length === 0) {
    event.preventDefault();
    return;
  }
  const target = trapTarget(items, activeElement as HTMLElement | null, event.shiftKey);
  if (target !== null) {
    event.preventDefault();
    target.focus({ preventScroll: true });
  }
}
