import { useEffect, useState } from 'react';

/**
 * The three layouts the shell is built for, read from the viewport:
 *
 * - `wide`    at least 1200 px: three columns, both rails on screen.
 * - `medium`  768 to 1199 px: two content columns; the right rail is a drawer.
 * - `narrow`  below 768 px: one column; both rails are bottom sheets.
 *
 * The breakpoints are the ticket's, and they are measured in CSS pixels, the
 * same units `matchMedia` reports. The hook reads the query before the first
 * paint (the state initializer is synchronous), so a narrow window never
 * renders the wide layout first, and it subscribes so a resize or a rotate is
 * a re-render rather than a wrong frame.
 *
 * Two boundary queries, not three ranges: there is no gap for a fractional
 * width to fall into (1199.5 px is medium, not nothing).
 */

export type Viewport = 'wide' | 'medium' | 'narrow';

/** The boundary between three columns and the drawer. */
export const WIDE_QUERY = '(min-width: 1200px)';
/** The boundary between a rail and a bottom sheet. */
export const MEDIUM_QUERY = '(min-width: 768px)';

/** True when the page has been rendered into a document. */
function hasMediaQueries(): boolean {
  return (
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  );
}

/** The viewport right now, read without waiting for an effect. */
export function readViewport(): Viewport {
  if (!hasMediaQueries()) {
    // Server render and tests without a window: the widest layout cannot
    // overflow, and the first client render corrects it synchronously.
    return 'wide';
  }
  if (window.matchMedia(WIDE_QUERY).matches) return 'wide';
  if (window.matchMedia(MEDIUM_QUERY).matches) return 'medium';
  return 'narrow';
}

export function useViewport(): Viewport {
  const [viewport, setViewport] = useState<Viewport>(readViewport);

  useEffect(() => {
    if (!hasMediaQueries()) return;

    const wide = window.matchMedia(WIDE_QUERY);
    const medium = window.matchMedia(MEDIUM_QUERY);
    const sync = () => setViewport(readViewport());

    // The window may have changed between render and effect.
    sync();
    wide.addEventListener('change', sync);
    medium.addEventListener('change', sync);
    return () => {
      wide.removeEventListener('change', sync);
      medium.removeEventListener('change', sync);
    };
  }, []);

  return viewport;
}
