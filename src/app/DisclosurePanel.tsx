import type { ReactNode, Ref } from 'react';
import { Icon, type IconName } from '../ui/Icon';

/**
 * A rail surface that can be put away: a heading, one persistent toggle, and
 * the surface itself while it is open.
 *
 * The toggle is the same button in both states and it never unmounts, which is
 * the point: closing the panel returns focus to it (the workspace's close
 * handlers focus this ref), and there is no frame in which the control the
 * person pressed has gone. Its name says which panel it acts on — "Hide habits"
 * is not the same button as "Hide ideas" to someone listening to the page.
 *
 * A key that toggles the panel is advertised on the button's own
 * `aria-keyshortcuts`, so the shortcut is a fact about a real control rather
 * than a line in the manual.
 */

export interface DisclosurePanelProps {
  /** The panel's name, drawn as its heading and used for its own label. */
  title: string;
  /** A short fact beside the heading, such as a count. */
  meta?: string | undefined;
  /** True while the surface inside is on screen. */
  open: boolean;
  /** Opens or closes the panel. The same button does both. */
  onToggle: () => void;
  /** The persistent toggle, so focus can come back to it after a close. */
  toggleRef?: Ref<HTMLButtonElement> | undefined;
  /** The key that toggles the panel, in the UI SDK's shortcut syntax. */
  shortcut?: string | undefined;
  /** The id of the surface inside, for `aria-controls`. */
  controls?: string | undefined;
  /** What the panel says instead of an open surface. Omit it when the
   *  closed panel has nothing to add: the toggle beside the heading
   *  already says how to open it, and restating that is not a fact. */
  closedNote?: string | undefined;
  /** The wrapper's class. Defaults to the shell's own panel. */
  className?: string | undefined;
  /** Optional icon, decorative beside the title. */
  icon?: IconName | undefined;
  /** Compact Stitch rail header: uppercase kicker and short Hide/Show toggle. */
  compact?: boolean | undefined;
  children: ReactNode;
}

export function DisclosurePanel({
  title,
  meta,
  open,
  onToggle,
  toggleRef,
  shortcut,
  controls,
  closedNote,
  className = 'shell-panel',
  icon,
  compact = false,
  children,
}: DisclosurePanelProps) {
  const name = title.toLowerCase();
  const fullLabel = open ? `Hide ${name}` : `Show ${name}`;

  return (
    <section className={className} aria-label={title} data-open={open ? 'true' : 'false'}>
      <div className="shell-panel-head">
        <h2 className="shell-panel-title">
          {!compact && icon ? <Icon name={icon} size={16} /> : null}
          <span>{title}</span>
        </h2>
        {meta ? <span className="shell-panel-meta">{meta}</span> : null}
        <button
          type="button"
          ref={toggleRef}
          className="shell-link shell-panel-toggle"
          aria-expanded={open}
          aria-controls={open ? controls : undefined}
          aria-keyshortcuts={shortcut}
          aria-label={fullLabel}
          onClick={onToggle}
        >
          {compact ? (open ? 'Hide' : 'Show') : fullLabel}
        </button>
      </div>
      {open ? (
        children
      ) : closedNote ? (
        <p className="shell-panel-note" data-slot={`${name}-closed`}>
          {closedNote}
        </p>
      ) : null}
    </section>
  );
}
