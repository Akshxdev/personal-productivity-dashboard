import { useEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  MAX_BACKLOG_NOTE_LENGTH,
  MAX_DROP_REASON_LENGTH,
  ageDays,
  validateDropReason,
} from '../service/backlog.mjs';
import { GRID_MINUTES, validateRange } from '../service/blocks.mjs';
import { addDays } from '../service/day.mjs';
import type { BacklogItem } from './api';
import { backlogSummaryLabel, formatAge, type BacklogWriteResult } from './backlog';
import { formatDayMinutes, minutesFromClock } from './time';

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
 * Every rule it checks is the rule the service checks — imported from the
 * module that owns it — so the field and the record cannot disagree about what
 * "a quarter hour", "a reason" or "how long a note may be" means.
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

/**
 * A dismissed item needs a reason. The service owns the sentence: the panel
 * shows its detail rather than keeping a second copy that could drift.
 */
export function dismissReasonError(reason: string): string | null {
  const checked = validateDropReason(reason);
  return checked.ok ? null : checked.detail;
}

/**
 * A scheduled block starts on the quarter-hour the grid draws and has to end
 * by midnight. `GRID_MINUTES` and `validateRange` are the service's own rule:
 * `23:45` plus an hour is refused here for the same reason the record refuses
 * it.
 */
export function scheduleStartError(
  value: string,
  durationMinutes: number,
): string | null {
  const startMin = minutesFromClock(value);
  if (startMin === null) return 'Pick a start time.';
  if (startMin % GRID_MINUTES !== 0) return 'Pick a start on the quarter hour.';
  const range = validateRange(startMin, startMin + durationMinutes);
  if (!range.ok) return 'That block would end after midnight. Pick an earlier start.';
  return null;
}

/**
 * Defer moves an item out of today and onto the next day, where the service
 * puts it in the first free slot. The record keeps its note.
 */
export function deferTargetDay(today: string): string {
  return addDays(today, 1);
}

/** Arrow navigation wraps at both ends, so the queue is a loop. */
export function nextRowIndex(index: number, count: number, step: 1 | -1): number {
  if (count <= 0) return -1;
  return (index + step + count) % count;
}

/**
 * The one flush that cannot wait for React: a tab that is closing. It
 * writes with `keepalive` so the request outlives the page, and a failure
 * is reported through `onFailure` instead of being swallowed — the note
 * row shows it the way any other failed save is shown.
 */
export async function flushNoteOnPageHide(args: {
  id: string;
  draft: string;
  saved: string;
  save: (
    id: string,
    note: string,
    options: { keepalive: true },
  ) => Promise<BacklogWriteResult>;
  onFailure: (detail: string) => void;
}): Promise<boolean> {
  const next = args.draft.trim();
  if (next === args.saved) return true;
  try {
    const result = await args.save(args.id, next, { keepalive: true });
    if (!result.ok) {
      args.onFailure(result.detail);
      return false;
    }
    return true;
  } catch {
    args.onFailure('The note was not saved. The record did not answer.');
    return false;
  }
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
  onNote: (
    id: string,
    note: string,
    options?: { keepalive?: boolean },
  ) => Promise<BacklogWriteResult>;
  /**
   * Schedule an item onto a day and a start. Without `startMin` the service
   * picks the first free slot on that day.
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
    // A collapsed panel has nothing to cancel: Escape must not open it, and on
    // a narrow screen the key belongs to the drawer that holds the panel.
    if (!open) return;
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
                ? 'The record is not answering and nothing is cached. The queue will appear when it does.'
                : status === 'bad-answer'
                  ? 'The record answered with something unreadable. The queue will appear after a good read.'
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

/** The verb in flight, so the row can say it and refuse a second write. */
type Verb = 'schedule' | 'defer' | 'dismiss';

/** Which field an error belongs to, so `aria-invalid` can point at it. */
interface VerbError {
  readonly field: 'start' | 'reason' | null;
  readonly detail: string;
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
  onNote: (
    id: string,
    note: string,
    options?: { keepalive?: boolean },
  ) => Promise<BacklogWriteResult>;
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
  const [noteBusy, setNoteBusy] = useState(false);
  const [day, setDay] = useState(today);
  const [start, setStart] = useState(formatDayMinutes(item.startMin));
  const [dropOpen, setDropOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<VerbError | null>(null);
  const [verb, setVerb] = useState<Verb | null>(null);
  const canceledNote = useRef(false);
  const noteWrite = useRef<Promise<boolean> | null>(null);
  const verbBusy = useRef(false);
  const noteRef = useRef<HTMLInputElement | null>(null);
  const dayRef = useRef<HTMLInputElement | null>(null);
  const dropTriggerRef = useRef<HTMLButtonElement | null>(null);
  const noteTakenFocus = useRef(false);
  const noteId = `backlog-note-${item.id}`;
  const reasonId = `backlog-reason-${item.id}`;
  const errorId = `backlog-error-${item.id}`;
  const dropId = `backlog-drop-${item.id}`;
  const noteSaved = noteDraft.trim() === item.note;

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

  /**
   * The draft and the item it belongs to, for the one flush that cannot wait
   * for React: a tab that is closing.
   */
  const draftRef = useRef(noteDraft);
  const savedRef = useRef(item.note);
  const onNoteRef = useRef(onNote);
  draftRef.current = noteDraft;
  savedRef.current = item.note;
  onNoteRef.current = onNote;

  useEffect(() => {
    // Closing or reloading the tab must not throw a typed note away. The write
    // is started synchronously and the worker owns it, so a note that was
    // typed is a note the record has been asked to keep.
    const flush = () => {
      void flushNoteOnPageHide({
        id: item.id,
        draft: draftRef.current,
        saved: savedRef.current,
        save: (id, note, options) => onNoteRef.current(id, note, options),
        onFailure: (detail) => setNoteError(detail),
      });
    };
    window.addEventListener('pagehide', flush);
    return () => window.removeEventListener('pagehide', flush);
  }, [item.id]);

  /**
   * Save the note. One save at a time: a blur, a verb and a second edit must
   * not race, so a caller that arrives while a save is in flight waits for its
   * answer instead of starting a second write or clearing `noteBusy` under it.
   */
  const commitNote = (): Promise<boolean> => {
    const inFlight = noteWrite.current;
    if (inFlight) return inFlight;

    const next = noteDraft.trim();
    if (next === item.note) {
      setNoteDraft(item.note);
      return Promise.resolve(true);
    }

    const run = (async (): Promise<boolean> => {
      setNoteBusy(true);
      try {
        const result = await onNote(item.id, next);
        if (!result.ok) {
          setNoteError(result.detail);
          return false;
        }
        setNoteError(null);
        setNoteDraft(result.value.note);
        return true;
      } catch {
        setNoteError('The note was not saved. The record did not answer.');
        return false;
      } finally {
        setNoteBusy(false);
      }
    })();

    noteWrite.current = run;
    void run.then(() => {
      if (noteWrite.current === run) noteWrite.current = null;
    });
    return run;
  };

  /**
   * A verb runs on what is on screen: a dirty note is saved first, and the
   * verb waits for a save that is already in flight rather than returning
   * silently and dropping the edit.
   */
  const flushNote = async (): Promise<boolean> => {
    const inFlight = noteWrite.current;
    if (inFlight) return inFlight;
    if (noteDraft.trim() === item.note) return true;
    return commitNote();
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
    if (verbBusy.current) return;
    verbBusy.current = true;

    try {
      // The rule lives in the service; the panel asks it early so the person
      // reads one sentence instead of a refused round trip.
      const startError = scheduleStartError(
        start,
        Math.max(GRID_MINUTES, item.endMin - item.startMin),
      );
      if (startError) {
        setError({ field: 'start', detail: startError });
        return;
      }
      const startMin = minutesFromClock(start);
      if (startMin === null) {
        setError({ field: 'start', detail: 'Pick a start time.' });
        return;
      }
      if (!(await flushNote())) return;

      setError(null);
      setVerb('schedule');
      const result = await onReschedule(item.id, day, startMin);
      if (!result.ok) {
        setError({ field: 'start', detail: result.detail });
        return;
      }
      onSettled();
    } catch {
      setError({
        field: 'start',
        detail: 'The block was not created. The record did not answer.',
      });
    } finally {
      setVerb(null);
      verbBusy.current = false;
    }
  };

  const defer = async () => {
    if (verbBusy.current) return;
    verbBusy.current = true;

    try {
      if (!(await flushNote())) return;

      setError(null);
      setVerb('defer');
      // No start time: the service picks the first free slot on tomorrow, so a
      // deferral cannot land on top of work that is already planned.
      const result = await onReschedule(item.id, deferTargetDay(today));
      if (!result.ok) {
        setError({ field: null, detail: result.detail });
        return;
      }
      onSettled();
    } catch {
      setError({
        field: null,
        detail: 'The item was not deferred. The record did not answer.',
      });
    } finally {
      setVerb(null);
      verbBusy.current = false;
    }
  };

  const dismiss = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (verbBusy.current) return;
    verbBusy.current = true;

    try {
      const reasonError = dismissReasonError(reason);
      if (reasonError) {
        setError({ field: 'reason', detail: reasonError });
        return;
      }
      if (!(await flushNote())) return;

      setError(null);
      setVerb('dismiss');
      const result = await onDrop(item.id, reason.trim());
      if (!result.ok) {
        setError({ field: 'reason', detail: result.detail });
        return;
      }
      onSettled();
    } catch {
      setError({
        field: 'reason',
        detail: 'The item was not dismissed. The record did not answer.',
      });
    } finally {
      setVerb(null);
      verbBusy.current = false;
    }
  };

  /** Close the reason form and give focus back to the button that opened it. */
  const closeDrop = () => {
    setDropOpen(false);
    setReason('');
    setError(null);
    // The focused input is about to unmount; the trigger takes the focus back
    // rather than letting it fall to the document body.
    dropTriggerRef.current?.focus();
  };

  const onRowKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key !== 'Enter') return;
    event.preventDefault();
    // The first editable control, not the submit button: Enter twice must not
    // create a block before the person has seen the day and the start.
    dayRef.current?.focus();
  };

  const headingId = `backlog-title-${item.id}`;

  return (
    <article
      className="backlog-item"
      role="group"
      aria-labelledby={headingId}
      aria-keyshortcuts="Enter"
      data-cause={item.cause}
      data-backlog-row={item.id}
      tabIndex={0}
      title="Enter moves to the day and start fields. Up and down move between items."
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
          aria-busy={noteBusy ? true : undefined}
          aria-invalid={noteError ? true : undefined}
          aria-describedby={noteError ? `${noteId}-error` : undefined}
          readOnly={noteBusy}
          onChange={(event) => {
            setNoteDraft(event.target.value);
            if (noteError) setNoteError(null);
          }}
          onBlur={onNoteBlur}
          onKeyDown={onNoteKeyDown}
        />
        <span className="backlog-note-state mono" role="status">
          {noteBusy ? 'saving…' : noteSaved ? '' : 'unsaved'}
        </span>
        {noteError ? (
          <p className="idea-error" id={`${noteId}-error`} role="alert">
            {noteError}
          </p>
        ) : null}
      </div>

      <div className="backlog-verbs">
        <form className="backlog-reschedule" noValidate onSubmit={schedule}>
          <label className="backlog-verb-label" htmlFor={`backlog-day-${item.id}`}>
            Day
          </label>
          <input
            id={`backlog-day-${item.id}`}
            ref={dayRef}
            className="backlog-day-input mono"
            type="date"
            value={day}
            required
            onChange={(event) => {
              setDay(event.target.value);
              if (error) setError(null);
            }}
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
            step={GRID_MINUTES * 60}
            value={start}
            required
            aria-invalid={error?.field === 'start' ? true : undefined}
            aria-describedby={error?.field === 'start' ? errorId : undefined}
            onChange={(event) => {
              setStart(event.target.value);
              if (error) setError(null);
            }}
          />
          <button
            type="submit"
            className="panel-button"
            disabled={verb !== null}
            title="Create a block on that day at that start."
          >
            {verb === 'schedule' ? 'Scheduling…' : 'Schedule'}
          </button>
        </form>

        <button
          type="button"
          className="panel-button"
          disabled={verb !== null}
          title="Move it to tomorrow's first free slot. The note stays with the item."
          onClick={() => void defer()}
        >
          {verb === 'defer' ? 'Deferring…' : 'Defer'}
        </button>

        <button
          type="button"
          ref={dropTriggerRef}
          className="panel-link backlog-drop-open"
          aria-expanded={dropOpen}
          // Only a mounted form has an id; a reference to nothing is worse
          // than no reference.
          aria-controls={dropOpen ? dropId : undefined}
          disabled={verb !== null}
          onClick={() => {
            setDropOpen((value) => !value);
            setError(null);
          }}
        >
          Dismiss
        </button>
      </div>

      {dropOpen ? (
        <form className="backlog-drop" id={dropId} noValidate onSubmit={dismiss}>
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
            aria-invalid={error?.field === 'reason' ? true : undefined}
            aria-describedby={error?.field === 'reason' ? errorId : undefined}
            onChange={(event) => {
              setReason(event.target.value);
              if (error) setError(null);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                closeDrop();
              }
            }}
          />
          <button type="submit" className="panel-button" disabled={verb !== null}>
            {verb === 'dismiss' ? 'Dismissing…' : 'Dismiss'}
          </button>
          <button type="button" className="panel-link" onClick={closeDrop}>
            Cancel
          </button>
        </form>
      ) : null}

      {error ? (
        <p className="idea-error" id={errorId} role="alert">
          {error.detail}
        </p>
      ) : null}
    </article>
  );
}
