import { useEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent } from 'react';
import { addDays } from '../service/day.mjs';
import type { BacklogItem } from './api';
import {
  MAX_BACKLOG_NOTE_LENGTH,
  MAX_DROP_REASON_LENGTH,
  ageDays,
  backlogSummaryLabel,
  formatAge,
  type BacklogWriteResult,
} from './backlog';
import { formatDayMinutes, isGridMinute, minutesFromClock } from './time';

/**
 * The backlog is one queue, pinned bottom-left. Collapsed it is one compact
 * line: the word Backlog, the open count and the age of the oldest item.
 * Expanded it lists what is waiting, the cause that put it there, its planned
 * window, one line of note, and the three ways out: Schedule, Defer and
 * Dismiss. Every state is written: reading, empty (an achievement, not an
 * error), offline with and without a cache, an unreadable answer, a refused
 * change and full.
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

/** A dismissed item needs a reason; the service checks this again. */
export function dismissReasonError(reason: string): string | null {
  return reason.trim().length === 0 ? 'Dismissing an item needs a reason.' : null;
}

/** A scheduled block starts on the quarter hour the grid can draw. */
export function scheduleStartError(value: string): string | null {
  const startMin = minutesFromClock(value);
  if (startMin === null) return 'Pick a start time.';
  if (!isGridMinute(startMin)) return 'Pick a start on the quarter hour.';
  return null;
}

/**
 * Defer moves an item out of today and onto the next day. The service records
 * that as a reschedule today; a dedicated defer event is not in the module.
 */
export function deferTargetDay(today: string): string {
  return addDays(today, 1);
}

/** Arrow navigation wraps at both ends, so the queue is a loop. */
export function nextRowIndex(index: number, count: number, step: 1 | -1): number {
  if (count <= 0) return -1;
  return (index + step + count) % count;
}

export interface BacklogPanelProps {
  /** `null` means nothing has been read and nothing was cached. */
  items: readonly BacklogItem[] | null;
  status: BacklogFeedStatus;
  /** Ticks with the clock, so the ages stay honest. */
  now: Date;
  /** The day the schedule form starts on. */
  today: string;
  open: boolean;
  onToggle: () => void;
  onNote: (id: string, note: string) => Promise<BacklogWriteResult>;
  /**
   * Schedule an item onto a day and a start. Without `startMin` the service
   * picks the first free slot; the panel always sends one.
   */
  onReschedule: (
    id: string,
    day: string,
    startMin?: number,
  ) => Promise<BacklogWriteResult>;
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
  onDrop,
  onRetry,
  focusNoteId = null,
  onNoteFocused,
}: BacklogPanelProps) {
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const hideRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  const wasOpen = useRef(open);

  // Opening and closing are keyboard actions too: the focus follows the
  // disclosure instead of being lost when the collapsed button unmounts. An
  // interruption's note takes focus itself when it is the reason the panel
  // opened, so the first row does not steal it.
  useEffect(() => {
    if (wasOpen.current === open) return;
    wasOpen.current = open;
    if (!open) {
      toggleRef.current?.focus();
      return;
    }
    if (focusNoteId) return;
    const firstRow = panelRef.current?.querySelector<HTMLElement>('[data-backlog-row]');
    (firstRow ?? hideRef.current)?.focus();
  }, [focusNoteId, open]);

  const summary = items ? backlogSummaryLabel(items, now) : null;
  // With nothing read and nothing cached the pill must not claim it is still
  // reading forever; it says what it knows. An empty queue is a clear queue,
  // not a missing age.
  const figure =
    summary === null
      ? status === 'loading'
        ? 'reading…'
        : 'not read'
      : summary === 'empty'
        ? '0 · clear'
        : summary;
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

  const onListKeyDown = (event: ReactKeyboardEvent<HTMLUListElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;

    const row = target.closest<HTMLElement>('[data-backlog-row]');
    // A note or a verb input keeps its own arrow keys.
    if (!row || row !== target) return;

    const rows = Array.from(
      listRef.current?.querySelectorAll<HTMLElement>('[data-backlog-row]') ?? [],
    );
    const index = rows.indexOf(row);
    if (index === -1) return;

    const direction = event.key === 'ArrowDown' ? 1 : -1;
    const next = rows[nextRowIndex(index, rows.length, direction)];
    if (!next) return;
    event.preventDefault();
    next.focus();
  };

  const onSectionKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    // The note and the reason call preventDefault while they are being
    // edited, so Escape there cancels the edit; everywhere else it closes.
    event.preventDefault();
    onToggle();
  };

  return (
    <section
      className="backlog"
      ref={panelRef}
      tabIndex={-1}
      aria-label={open ? undefined : 'Backlog'}
      aria-labelledby={open ? 'backlog-heading' : undefined}
      data-open={open ? 'true' : 'false'}
      onKeyDown={onSectionKeyDown}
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
            <p className="backlog-empty backlog-empty-clear" role="status">
              <span className="backlog-empty-title">Queue clear.</span>{' '}
              Nothing is waiting — everything that slipped has been scheduled,
              deferred or dismissed.
            </p>
          ) : (
            <ul className="backlog-list" ref={listRef} onKeyDown={onListKeyDown}>
              {(openItems ?? []).map((item) => (
                <li key={item.id}>
                  <BacklogRow
                    item={item}
                    now={now}
                    today={today}
                    onNote={onNote}
                    onReschedule={onReschedule}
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
          aria-controls="backlog-panel"
          aria-keyshortcuts="b"
          title="Backlog (b)"
          onClick={onToggle}
        >
          <span className="backlog-toggle-word">Backlog</span>{' '}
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
  onDrop,
  onSettled,
  focusNote,
  onNoteFocused,
}: {
  item: BacklogItem;
  now: Date;
  today: string;
  onNote: (id: string, note: string) => Promise<BacklogWriteResult>;
  onReschedule: (
    id: string,
    day: string,
    startMin?: number,
  ) => Promise<BacklogWriteResult>;
  onDrop: (id: string, reason: string) => Promise<BacklogWriteResult>;
  onSettled: () => void;
  focusNote: boolean;
  onNoteFocused: (() => void) | undefined;
}) {
  const [noteDraft, setNoteDraft] = useState(item.note);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [day, setDay] = useState(today);
  const [start, setStart] = useState(formatDayMinutes(item.startMin));
  const [dropOpen, setDropOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<
    'note' | 'schedule' | 'defer' | 'dismiss' | null
  >(null);
  const canceledNote = useRef(false);
  const noteRef = useRef<HTMLInputElement | null>(null);
  const firstVerbRef = useRef<HTMLButtonElement | null>(null);
  const noteTakenFocus = useRef(false);
  const noteId = `backlog-note-${item.id}`;
  const reasonId = `backlog-reason-${item.id}`;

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
      event.stopPropagation();
      canceledNote.current = true;
      setNoteDraft(item.note);
      event.currentTarget.blur();
    }
  };

  const schedule = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending !== null) return;

    const startError = scheduleStartError(start);
    if (startError) {
      setError(startError);
      return;
    }
    const startMin = minutesFromClock(start);
    if (startMin === null) return;

    setError(null);
    setPending('schedule');
    const result = await onReschedule(item.id, day, startMin);
    setPending(null);

    if (!result.ok) {
      setError(result.detail);
      return;
    }
    onSettled();
  };

  const defer = async () => {
    if (pending !== null) return;

    setError(null);
    setPending('defer');
    const result = await onReschedule(
      item.id,
      deferTargetDay(today),
      item.startMin,
    );
    setPending(null);

    if (!result.ok) {
      setError(result.detail);
      return;
    }
    onSettled();
  };

  const dismiss = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending !== null) return;

    const reasonError = dismissReasonError(reason);
    if (reasonError) {
      setError(reasonError);
      return;
    }

    setError(null);
    setPending('dismiss');
    const result = await onDrop(item.id, reason);
    setPending(null);

    if (!result.ok) {
      setError(result.detail);
      return;
    }
    onSettled();
  };

  const onRowKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key !== 'Enter') return;
    event.preventDefault();
    firstVerbRef.current?.focus();
  };

  const headingId = `backlog-title-${item.id}`;

  return (
    <article
      className="backlog-item"
      aria-labelledby={headingId}
      data-cause={item.cause}
      data-backlog-row={item.id}
      tabIndex={0}
      title="Enter opens the verbs"
      onKeyDown={onRowKeyDown}
    >
      <div className="backlog-item-head">
        <h3 className="backlog-title" id={headingId}>
          {item.title}
        </h3>
        <span className="backlog-cause mono">{item.cause}</span>
      </div>

      <p className="backlog-when mono">
        <span className="backlog-when-label">planned</span>{' '}
        {item.day === today ? 'today' : item.day}{' '}
        {formatDayMinutes(item.startMin)}–{formatDayMinutes(item.endMin)}
        {' · '}
        waiting {formatAge(ageDays(item.enteredAt, now))}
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
        <form className="backlog-reschedule" onSubmit={schedule}>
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
          <label
            className="backlog-verb-label"
            htmlFor={`backlog-start-${item.id}`}
          >
            Start
          </label>
          <input
            id={`backlog-start-${item.id}`}
            className="backlog-start-input mono"
            type="time"
            step={900}
            value={start}
            required
            onChange={(event) => {
              setStart(event.target.value);
              if (error) setError(null);
            }}
          />
          <button
            type="submit"
            ref={firstVerbRef}
            className="panel-button"
            disabled={pending !== null}
            title="Create a block on that day at that start."
          >
            {pending === 'schedule' ? 'Scheduling…' : 'Schedule'}
          </button>
        </form>

        <button
          type="button"
          className="panel-button"
          disabled={pending !== null}
          title="Move it out of today and onto tomorrow, keeping its note."
          onClick={() => void defer()}
        >
          {pending === 'defer' ? 'Deferring…' : 'Defer'}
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
          Dismiss
        </button>
      </div>

      {dropOpen ? (
        <form
          className="backlog-drop"
          id={`backlog-drop-${item.id}`}
          onSubmit={dismiss}
        >
          <label className="backlog-verb-label" htmlFor={reasonId}>
            Reason
          </label>
          <input
            id={reasonId}
            className="idea-input backlog-reason-input"
            value={reason}
            maxLength={MAX_DROP_REASON_LENGTH}
            placeholder="Why is it being dismissed?"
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
                event.stopPropagation();
                setDropOpen(false);
                setReason('');
                setError(null);
              }
            }}
          />
          <button type="submit" className="panel-button" disabled={pending !== null}>
            {pending === 'dismiss' ? 'Dismissing…' : 'Dismiss'}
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
