import type { ReactNode } from 'react';
import { Icon, type IconName } from '../ui/Icon';

/**
 * One slot in the shell: a labelled box that says what it holds, or says that
 * it holds nothing yet.
 *
 * This ticket builds the frame, not the surfaces, so every slot renders its
 * empty state today. The state is a prop rather than a guess so a surface can
 * hand the same slot a read in flight (`loading`) and then its content
 * (`ready`) without changing the frame. A slot always has a name: the heading
 * is the accessible name, and the empty and loading lines are about that name,
 * never a spinner with no subject.
 */

export type PanelSlotState = 'empty' | 'loading' | 'ready';

export interface PanelSlotProps {
  /**
   * Stable slot name. It is the heading's id stem and the `data-slot` hook the
   * tests and later surfaces use, so keep it unique on the page.
   */
  id: string;
  title: string;
  /** A small word or number beside the title, like a backlog count. */
  meta?: string;
  /** What the slot says when it holds nothing yet. Always written. */
  empty: string;
  /** What the slot says while a read is in flight. */
  loading?: string;
  state?: PanelSlotState;
  className?: string;
  /** Optional icon, decorative beside the title. */
  icon?: IconName | undefined;
  children?: ReactNode;
}

export function PanelSlot({
  id,
  title,
  meta,
  empty,
  loading = 'Reading…',
  state = 'empty',
  className,
  icon,
  children,
}: PanelSlotProps) {
  const headingId = `${id}-title`;

  return (
    <section
      className={className ? `shell-slot ${className}` : 'shell-slot'}
      data-slot={id}
      data-state={state}
      aria-labelledby={headingId}
    >
      <header className="shell-slot-head">
        <h2 className="shell-slot-title" id={headingId}>
          {icon ? <Icon name={icon} size={16} /> : null}
          <span>{title}</span>
        </h2>
        {meta === undefined ? null : (
          <span className="shell-slot-meta">{meta}</span>
        )}
      </header>

      {state === 'ready' ? (
        <div className="shell-slot-body">{children}</div>
      ) : (
        <p
          className="shell-slot-note"
          role={state === 'loading' ? 'status' : undefined}
        >
          {state === 'loading' ? loading : empty}
        </p>
      )}
    </section>
  );
}
