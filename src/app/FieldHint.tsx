import type { ReactNode } from 'react';

/**
 * The line a field shows while it has focus, saying which keys it owns:
 * typing, Enter, and Escape's first step out. It is always in the markup
 * (so a screen reader pointed at the field by aria-describedby reads it),
 * and the stylesheet only paints it while an ancestor holds focus — see
 * .keyboard-hint in styles.css. The hint must be a direct child of the
 * element that wraps the field it describes.
 */
export function FieldHint({ id, children }: { id: string; children: ReactNode }) {
  return (
    <p className="keyboard-hint" id={id}>
      {children}
    </p>
  );
}