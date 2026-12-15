import type { CurrentState } from './sessions';
import { Icon } from './ui/Icon';

/**
 * The pinned strip: one sentence about the present, always the same sentence
 * shape, so a glance is enough. It says CURRENT when a session runs,
 * SCHEDULED when a block covers this moment, NOTHING SCHEDULED when neither is
 * true, and STATE UNKNOWN when it has nothing to answer from. It never guesses.
 */

const STATE_LABEL: Record<CurrentState, string> = {
  current: 'Current',
  scheduled: 'Scheduled',
  nothing: 'Nothing scheduled',
  unknown: 'state unknown · service unreachable',
};

export type SessionBusy = 'start' | 'stop' | null;

export interface CurrentStripProps {
  /** The rule's answer, already resolved against the live clock. */
  state: CurrentState;
  /** The first read has not answered and there is nothing cached to show. */
  loading: boolean;
  /** The block the state names; null when nothing is scheduled. */
  title: string | null;
  /** The block's window, or null when the block is not on this day. */
  windowLabel: string | null;
  /** "on 2026-12-05" when the running block belongs to another day. */
  note: string | null;
  /** True when the current or scheduled block came from the Urgent flow. */
  urgent?: boolean;
  /** Urgent work waiting behind the running session, if any. */
  queued: { title: string } | null;
  /** hh:mm:ss while running, null otherwise. */
  elapsed: string | null;
  /** The write in flight, if any. The state above stays as it was. */
  busy: SessionBusy;
  /** The last write failed; the strip says which one, once. */
  error: string | null;
  canStart: boolean;
  onStart: () => void;
  onStop: () => void;
}

export function CurrentStrip({
  state,
  loading,
  title,
  windowLabel,
  note,
  urgent,
  queued,
  elapsed,
  busy,
  error,
  canStart,
  onStart,
  onStop,
}: CurrentStripProps) {
  // The loading state is its own sentence: "nothing scheduled" would be a
  // claim this page cannot make before the first read answers.
  if (loading) {
    return (
      <section
        className="current-strip"
        data-state="loading"
        aria-busy="true"
        aria-label="Current block"
      >
        <span className="strip-state" role="status">
          Reading the day
        </span>
      </section>
    );
  }

  const running = state === 'current';
  // A block's window may be known while the session state is not; only a
  // certain "nothing is running" can offer Start.
  const actionable = running || (state !== 'unknown' && canStart);
  const busyNow = busy !== null;
  // The write in flight ignores a second press without being `disabled`:
  // disabling a focused button drops focus to the body, which is the bug this
  // button exists to avoid.
  const act = () => {
    if (busyNow) return;
    if (running) onStop();
    else onStart();
  };

  return (
    <section
      className="current-strip"
      data-state={state}
      data-urgent={urgent ? 'true' : undefined}
      aria-label="Current block"
    >
      <span className="strip-state" role="status">
        {STATE_LABEL[state]}
      </span>

      {urgent ? (
        <span className="strip-urgent-badge">
          <Icon name="flame" size={16} />
          <span>Urgent</span>
        </span>
      ) : null}

      {title ? (
        <span className="strip-title" title={title}>
          {title}
        </span>
      ) : null}
      {windowLabel ? <span className="strip-window mono">{windowLabel}</span> : null}
      {note ? <span className="strip-note">{note}</span> : null}

      {queued ? (
        <span className="strip-queued mono" title={queued.title}>
          queued · starts when this session ends
        </span>
      ) : null}

      {elapsed ? <span className="strip-elapsed mono">{elapsed}</span> : null}

      {error ? <span className="strip-error">{error}</span> : null}

      <span className="strip-actions">
        {/* One button for both directions: Start becomes Stop in place, so the
            focus that landed on it stays on the same control after the swap. */}
        {actionable ? (
          <button
            type="button"
            className="strip-button"
            onClick={act}
            aria-disabled={busyNow ? true : undefined}
            aria-busy={busyNow ? true : undefined}
            aria-keyshortcuts="S"
          >
            {busy === 'stop'
              ? 'Stopping…'
              : busy === 'start'
                ? 'Starting…'
                : running
                  ? 'Stop'
                  : 'Start'}
          </button>
        ) : null}
      </span>
    </section>
  );
}
