import { useEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { BacklogItem } from './api';
import {
  MAX_BACKLOG_NOTE_LENGTH,
  MAX_DROP_REASON_LENGTH,
  ageDays,
  backlogSummaryLabel,
  formatAge,
  type BacklogWriteResult,
} from './backlog';
import { formatDayMinutes } from './DayGrid';

/**
 * The backlog is one queue, pinned bottom-left. Collapsed it is a count and
 * the age of the oldest item; expanded it lists what is waiting, the note that
 * says why, and the three verbs. Every state is written: reading, empty,
 * offline with and without a cache, an unreadable answer, a refused change and
 * full.
 *
 * The panel never names a cause and never writes an optimistic row: it shows
 * what the service recorded, so a refused verb leaves the item where it was.
 */

export type BacklogFeedStatus =
  | 'loading'
  | 'ok'
  | 'offline'
  | 'bad-answer'
  | 'rejected'
  | 'not-cached';

const STATUS_MARK: Record<Exclude<BacklogFeedStatus, 'ok'>, string> = {
  loading: 'reading the backlog…',
  offline: 'offline · showing the last read',
  'bad-answer': 'bad answer · showing the last read',
  rejected: 'change refused',
  'not-cached': 'not cached · storage full',
};

export interface BacklogPanelProps {
  /** `null` means nothing has been read and nothing was cached. */
  items: readonly BacklogItem[] | null;
  status: BacklogFeedStatus;
  /** Ticks with the clock, so the ages stay honest. */
  now: Date;
  /** The day the reschedule form starts on. */
  today: string;
  open: boolean;
  onToggle: () => void;
  onNote: (id: string, note: string) => Promise<BacklogWriteResult>;
  onReschedule: (id: string, day: string) => Promise<BacklogWriteResult>;
  onDoneLate: (id: string) => Promise<BacklogWriteResult>;
  onDrop: (id: string, reason: string) => Promise<BacklogWriteResult>;
  onRetry: () => void;
  /** The item whose note an interruption just opened, if any. */
  focusNoteId?: string | null;
  /** Called once the note has taken focus, so the request is not replayed. */
  onNoteFocused?: () => void;
}

export function BacklogPanel({
  items,
  status,
  now,
  today,
  open,
  onToggle,
  onNote,
  onReschedule,
  onDoneLate,
  onDrop,
  onRetry,
  focusNoteId = null,
  onNoteFocused,
}: BacklogPanelProps) {
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const hideRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(open);

  // Opening and closing are keyboard actions too: the focus follows the
  // disclosure instead of being lost when the collapsed button unmounts.
  useEffect(() => {
    if (wasOpen.current === open) return;
    wasOpen.current = open;
    if (open) hideRef.current?.focus();
    else toggleRef.current?.focus();
  }, [open]);

  const summary = items ? backlogSummaryLabel(items, now) : null;
  // With nothing read and nothing cached the pill must not claim it is still
  // reading forever; it says what it knows.
  const figure = summary ?? (status === 'loading' ? 'reading…' : 'no read');
  const openItems = items ? items.filter((item) => item.status === 'open') : null;

  const mark =
    status === 'ok' || (status === 'loading' && items === null)
      ? null
      : items === null && (status === 'offline' || status === 'bad-answer')
        ? status === 'offline'
          ? 'offline · nothing cached'
          : 'bad answer · nothing cached'
        : STATUS_MARK[status];

  const settled = () => {
    // The row that held focus has left the open queue; put focus back on the
    // panel so the next Tab starts somewhere real.
    panelRef.current?.focus();
  };

  return (
    <section
      className="backlog"
      ref={panelRef}
      tabIndex={-1}
      aria-label={open ? undefined : 'Backlog'}
      aria-labelledby={open ? 'backlog-heading' : undefined}
      data-open={open ? 'true' : 'false'}
    >
      {open ? (
        <div className="backlog-panel" id="backlog-panel">
          <header className="backlog-head">
            <h2 id="backlog-heading" className="backlog-heading">
              Backlog
            </h2>
            <span className="backlog-count mono">{figure}</span>
            <button
              type="button"
              ref={hideRef}
              className="backlog-hide"
              aria-expanded="true"
              aria-controls="backlog-panel"
              aria-keyshortcuts="b"
              title="Hide backlog (b)"
              onClick={onToggle}
            >
              Hide
            </button>
          </header>

          {mark ? (
            <p className="panel-mark" role="status">
              <span className="status-dot" aria-hidden="true" />
              {mark}
            </p>
          ) : null}

          {status === 'offline' || status === 'bad-answer' ? (
            <button type="button" className="panel-button" onClick={onRetry}>
              Try again
            </button>
          ) : null}

          {items === null ? (
            <p className="backlog-empty">
              {status === 'offline'
                ? 'The service is not answering and nothing is cached. The queue will appear when it does.'
                : status === 'bad-answer'
                  ? 'The service answered with something unreadable. The queue will appear after a good read.'
                  : 'Reading the backlog…'}
            </p>
          ) : openItems && openItems.length === 0 ? (
            <p className="backlog-empty">
              Nothing waiting. A block whose window ends unstarted lands here, and
              so does one that is interrupted.
            </p>
          ) : (
            <ul className="backlog-list">
              {(openItems ?? []).map((item) => (
                <li key={item.id}>
                  <BacklogRow
                    item={item}
                    now={now}
                    today={today}
                    onNote={onNote}
                    onReschedule={onReschedule}
                    onDoneLate={onDoneLate}
                    onDrop={onDrop}
                    onSettled={settled}
                    focusNote={focusNoteId === item.id}
                    onNoteFocused={onNoteFocused}
                  />
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        <button
          type="button"
          ref={toggleRef}
          className="backlog-toggle"
          aria-expanded="false"
          aria-keyshortcuts="b"
          title="Backlog (b)"
          onClick={onToggle}
        >
          <span className="backlog-toggle-word">Backlog</span>
          <span className="backlog-count mono">{figure}</span>
        </button>
      )}
    </section>
  );
}

function BacklogRow({
  item,
  now,
  today,
  onNote,
  onReschedule,
  onDoneLate,
  onDrop,
  onSettled,
  focusNote,
  onNoteFocused,
}: {
  item: BacklogItem;
  now: Date;
  today: string;
  onNote: (id: string, note: string) => Promise<BacklogWriteResult>;
  onReschedule: (id: string, day: string) => Promise<BacklogWriteResult>;
  onDoneLate: (id: string) => Promise<BacklogWriteResult>;
  onDrop: (id: string, reason: string) => Promise<BacklogWriteResult>;
  onSettled: () => void;
  focusNote: boolean;
  onNoteFocused: (() => void) | undefined;
}) {
  const [noteDraft, setNoteDraft] = useState(item.note);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [day, setDay] = useState(today);
  const [dropOpen, setDropOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<'note' | 'reschedule' | 'done' | 'drop' | null>(
    null,
  );
  const canceledNote = useRef(false);
  const noteRef = useRef<HTMLInputElement | null>(null);
  const noteTakenFocus = useRef(false);
  const noteId = `backlog-note-${item.id}`;

  // An interruption that recorded the cause "interrupted" asks why, in place:
  // the item's note takes focus as soon as the panel shows it.
  useEffect(() => {
    if (!focusNote || noteTakenFocus.current) return;
    noteTakenFocus.current = true;
    noteRef.current?.focus();
    onNoteFocused?.();
  }, [focusNote, onNoteFocused]);

  useEffect(() => {
    setNoteDraft(item.note);
  }, [item.note]);

  const commitNote = async () => {
    const next = noteDraft.trim();
    if (next === item.note) {
      setNoteDraft(item.note);
      return;
    }

    setPending('note');
    const result = await onNote(item.id, next);
    setPending(null);

    if (!result.ok) {
      setNoteError(result.detail);
      return;
    }
    setNoteError(null);
    setNoteDraft(result.value.note);
  };

  const onNoteBlur = () => {
    if (canceledNote.current) {
      canceledNote.current = false;
      setNoteDraft(item.note);
      return;
    }
    void commitNote();
  };

  const onNoteKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      event.currentTarget.blur();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      canceledNote.current = true;
      setNoteDraft(item.note);
      event.currentTarget.blur();
    }
  };

  const reschedule = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending !== null) return;

    setError(null);
    setPending('reschedule');
    const result = await onReschedule(item.id, day);
    setPending(null);

    if (!result.ok) {
      setError(result.detail);
      return;
    }
    onSettled();
  };

  const doneLate = async () => {
    if (pending !== null) return;

    setError(null);
    setPending('done');
    const result = await onDoneLate(item.id);
    setPending(null);

    if (!result.ok) {
      setError(result.detail);
      return;
    }
    onSettled();
  };

  const drop = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending !== null) return;
    if (reason.trim().length === 0) {
      setError('Dropping an item needs a reason.');
      return;
    }

    setError(null);
    setPending('drop');
    const result = await onDrop(item.id, reason);
    setPending(null);

    if (!result.ok) {
      setError(result.detail);
      return;
    }
    onSettled();
  };

  const headingId = `backlog-title-${item.id}`;

  return (
    <article className="backlog-item" aria-labelledby={headingId} data-cause={item.cause}>
      <div className="backlog-item-head">
        <h3 className="backlog-title" id={headingId}>
          {item.title}
        </h3>
        <span className="backlog-cause mono">{item.cause}</span>
      </div>

      <p className="backlog-when mono">
        {item.day === today ? 'today' : item.day}{' '}
        {formatDayMinutes(item.startMin)}–{formatDayMinutes(item.endMin)}
        {' · '}
        {formatAge(ageDays(item.enteredAt, now))}
      </p>

      <div className="backlog-note">
        <label className="backlog-note-label" htmlFor={noteId}>
          Why it is here
        </label>
        <input
          id={noteId}
          ref={noteRef}
          className="idea-input backlog-note-input"
          value={noteDraft}
          maxLength={MAX_BACKLOG_NOTE_LENGTH}
          placeholder="Optional note"
          autoComplete="off"
          aria-invalid={noteError ? true : undefined}
          aria-describedby={noteError ? `${noteId}-error` : undefined}
          onChange={(event) => {
            setNoteDraft(event.target.value);
            if (noteError) setNoteError(null);
          }}
          onBlur={onNoteBlur}
          onKeyDown={onNoteKeyDown}
        />
        {noteError ? (
          <p className="idea-error" id={`${noteId}-error`} role="alert">
            {noteError}
          </p>
        ) : null}
      </div>

      <div className="backlog-verbs">
        <form className="backlog-reschedule" onSubmit={reschedule}>
          <label className="backlog-verb-label" htmlFor={`backlog-day-${item.id}`}>
            Day
          </label>
          <input
            id={`backlog-day-${item.id}`}
            className="backlog-day-input mono"
            type="date"
            value={day}
            required
            onChange={(event) => setDay(event.target.value)}
          />
          <button
            type="submit"
            className="panel-button"
            disabled={pending !== null}
            title="Create a block on that day at the first free slot."
          >
            {pending === 'reschedule' ? 'Rescheduling…' : 'Reschedule'}
          </button>
        </form>

        <button
          type="button"
          className="panel-button"
          disabled={pending !== null}
          title="The work is done, even though the block was missed."
          onClick={() => void doneLate()}
        >
          {pending === 'done' ? 'Marking…' : 'Done late'}
        </button>

        <button
          type="button"
          className="panel-link backlog-drop-open"
          aria-expanded={dropOpen}
          aria-controls={`backlog-drop-${item.id}`}
          disabled={pending !== null}
          onClick={() => {
            setDropOpen((value) => !value);
            setError(null);
          }}
        >
          Drop…
        </button>
      </div>

      {dropOpen ? (
        <form
          className="backlog-drop"
          id={`backlog-drop-${item.id}`}
          onSubmit={drop}
        >
          <label className="backlog-verb-label" htmlFor={`backlog-reason-${item.id}`}>
            Reason
          </label>
          <input
            id={`backlog-reason-${item.id}`}
            className="idea-input backlog-reason-input"
            value={reason}
            maxLength={MAX_DROP_REASON_LENGTH}
            placeholder="Why is it being dropped?"
            autoComplete="off"
            required
            autoFocus
            onChange={(event) => {
              setReason(event.target.value);
              if (error) setError(null);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                setDropOpen(false);
                setReason('');
                setError(null);
              }
            }}
          />
          <button type="submit" className="panel-button" disabled={pending !== null}>
            {pending === 'drop' ? 'Dropping…' : 'Drop'}
          </button>
          <button
            type="button"
            className="panel-link"
            onClick={() => {
              setDropOpen(false);
              setReason('');
              setError(null);
            }}
          >
            Cancel
          </button>
        </form>
      ) : null}

      {error ? (
        <p className="idea-error" role="alert">
          {error}
        </p>
      ) : null}
    </article>
  );
}
