import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  DayRequestError,
  annotateEvent,
  fetchDayLog,
  type DayLogPayload,
  type LogEntry,
} from './api';
import { readLogSnapshot, writeLogSnapshot } from './cache';
import { formatNoteDay } from './NoteDrawer';
import {
  LOG_FILTERS,
  MAX_ANNOTATION_LENGTH,
  filterLog,
  hourGroups,
  type LogFilter,
} from './log';

/**
 * The Log drawer: the day's events grouped by the hour they happened in, newest
 * hour first, each as a sentence naming the Block or Habit it belongs to.
 *
 * The drawer reads; it never edits an event, and it offers no edit or delete
 * control. A one-line annotation is a new `event_annotated` event, and the
 * drawer adopts the whole log the service answers with, so the row the note is
 * about is exactly the row the service recorded and still holds.
 *
 * Every state is written: reading, a day with no events, a filter that hides
 * every row, offline with and without a cached read, an unreadable answer, a
 * refused annotation, and the full list. It opens with the service down: the
 * last read renders from localStorage and the mark says the read is stale.
 */

type LogStatus = 'loading' | 'ok' | 'offline' | 'bad-answer';

const STATUS_MARK: Record<Exclude<LogStatus, 'loading' | 'ok'>, string> = {
  offline: 'offline · showing the last read',
  'bad-answer': 'bad answer · showing the last read',
};

function isRefused(error: unknown): boolean {
  return (
    error instanceof DayRequestError &&
    error.status !== null &&
    error.status >= 400 &&
    error.status < 500
  );
}

function failureDetail(error: unknown, fallback: string): string {
  if (error instanceof DayRequestError && error.detail) return error.detail;
  return fallback;
}

/**
 * A 4xx is a refusal; any other answer from the service is a bad answer; only
 * a failed fetch is offline. The three are different facts and read
 * differently, exactly as on the day.
 */
function failureStatus(error: unknown): LogStatus {
  if (isRefused(error)) return 'bad-answer';
  if (error instanceof DayRequestError) return 'bad-answer';
  return 'offline';
}

function kindLabel(entry: LogEntry): string {
  return entry.kind === 'annotation' ? 'Your note: ' : 'System event: ';
}

function glyphFor(entry: LogEntry): string {
  return entry.kind === 'annotation' ? '✎' : '▸';
}

export interface LogDrawerProps {
  /** The day whose log is open. */
  day: string;
  onClose: () => void;
}

export function LogDrawer({ day, onClose }: LogDrawerProps) {
  const [payload, setPayload] = useState<DayLogPayload | null>(() => {
    const cached = readLogSnapshot();
    return cached && cached.payload.date === day ? cached.payload : null;
  });
  const [status, setStatus] = useState<LogStatus>('loading');
  const [reload, setReload] = useState(0);
  const [filter, setFilter] = useState<LogFilter>('all');

  const [annotatingId, setAnnotatingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ id: string; message: string } | null>(null);

  const closeRef = useRef<HTMLButtonElement | null>(null);
  const annotateRefs = useRef(new Map<string, HTMLButtonElement>());
  const noteRefs = useRef(new Map<string, HTMLParagraphElement>());
  // Every accepted annotation bumps this. A read that started before it is
  // older than what the page holds, so its answer is dropped rather than
  // overwriting the annotation's whole-log answer.
  const writeSeq = useRef(0);

  // The drawer was opened by a person, so taking focus is expected. The close
  // button is the way out; the rows are next in the tab order.
  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  useEffect(() => {
    let active = true;
    const seq = writeSeq.current;
    setStatus('loading');

    fetchDayLog(day)
      .then((next) => {
        if (!active || writeSeq.current !== seq) return;
        setPayload(next);
        writeLogSnapshot(next);
        setStatus('ok');
      })
      .catch((failure: unknown) => {
        if (!active) return;
        setStatus(failureStatus(failure));
      });

    return () => {
      active = false;
    };
  }, [day, reload]);

  const retry = useCallback(() => {
    setReload((count) => count + 1);
  }, []);

  const focusAnnotate = useCallback((id: string) => {
    // The form unmounts this tick; the button is back by the next frame.
    requestAnimationFrame(() => annotateRefs.current.get(id)?.focus());
  }, []);

  const startAnnotating = useCallback((entry: LogEntry) => {
    // Never a prefilled draft: there is no edit here, only a new note.
    setAnnotatingId(entry.id);
    setDraft('');
    setError(null);
  }, []);

  const cancelAnnotating = useCallback(
    (id: string) => {
      setAnnotatingId(null);
      setDraft('');
      setError(null);
      focusAnnotate(id);
    },
    [focusAnnotate],
  );

  const save = useCallback(
    async (event: FormEvent<HTMLFormElement>, entry: LogEntry) => {
      event.preventDefault();
      if (saving) return;
      const text = draft.trim();
      if (text.length === 0) {
        setError({ id: entry.id, message: 'An annotation needs a line of text.' });
        return;
      }

      setSaving(true);
      setError(null);
      try {
        const next = await annotateEvent(entry.id, text);
        writeSeq.current += 1;
        setPayload(next);
        writeLogSnapshot(next);
        setStatus('ok');
        setAnnotatingId(null);
        setDraft('');
        // The row now shows its note and the add control is gone, so the note
        // itself takes focus rather than dropping it on the page.
        requestAnimationFrame(() => noteRefs.current.get(entry.id)?.focus());
      } catch (failure) {
        setError({
          id: entry.id,
          message: failureDetail(
            failure,
            'The service is not answering, so the annotation was not saved.',
          ),
        });
      } finally {
        setSaving(false);
      }
    },
    [draft, saving],
  );

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      if (annotatingId !== null) {
        cancelAnnotating(annotatingId);
        return;
      }
      onClose();
    },
    [annotatingId, cancelAnnotating, onClose],
  );

  const entries = payload?.entries ?? [];
  // The day as recorded is kept whole for the counts; the filter decides what
  // is drawn. A hidden row is never dropped from the record, only from view.
  const { visible, hidden } = filterLog(entries, filter);
  const groups = hourGroups(visible);
  const filterLabel = LOG_FILTERS.find((option) => option.id === filter)?.label ?? 'All';
  const mark =
    status === 'offline' || status === 'bad-answer'
      ? payload === null
        ? status === 'offline'
          ? 'offline · nothing cached'
          : 'bad answer · nothing cached'
        : STATUS_MARK[status]
      : null;

  return (
    <aside
      id="log-drawer"
      className="log-drawer"
      aria-labelledby="log-heading"
      data-status={status}
      onKeyDown={onKeyDown}
    >
      <header className="log-head">
        <div className="log-head-text">
          <h2 className="log-title" id="log-heading">
            Log
          </h2>
          <p className="log-day">{formatNoteDay(day)}</p>
        </div>
        <button
          type="button"
          ref={closeRef}
          className="log-close"
          onClick={onClose}
          aria-label="Close log"
          aria-keyshortcuts="Escape"
        >
          ×
        </button>
      </header>

      {payload?.sealed ? (
        <p className="log-sealed" role="status">
          <span className="log-sealed-mark">sealed</span>
          <span className="log-sealed-hint">notes can still be added</span>
        </p>
      ) : null}

      {mark ? (
        <p className="panel-mark" role="status">
          <span className="status-dot" aria-hidden="true" />
          {mark}
        </p>
      ) : null}

      {status === 'offline' || status === 'bad-answer' ? (
        <button type="button" className="panel-button log-retry" onClick={retry}>
          Try again
        </button>
      ) : null}

      {payload === null ? (
        <p className="log-empty">
          {status === 'offline'
            ? 'The service is not answering. The log will appear here when it does.'
            : status === 'bad-answer'
              ? 'The service answered with something the page cannot read. The log will appear after a good read.'
              : 'Reading the log…'}
        </p>
      ) : entries.length === 0 ? (
        <p className="log-empty">
          {status === 'offline'
            ? 'The service is not answering, and the last read had nothing to show.'
            : status === 'bad-answer'
              ? 'The newest answer was unreadable, and the last read had nothing to show.'
              : 'Nothing yet today. The log fills as you work.'}
        </p>
      ) : (
        <>
          <div className="log-filters" role="group" aria-label="Filter events">
            {LOG_FILTERS.map((option) => (
              <button
                key={option.id}
                type="button"
                className="log-filter"
                data-filter={option.id}
                aria-pressed={filter === option.id}
                onClick={() => setFilter(option.id)}
              >
                {option.label}
              </button>
            ))}
          </div>

          <p className="log-count mono" role="status">
            {visible.length} of {entries.length} shown · {hidden} hidden
          </p>

          {visible.length === 0 ? (
            <p className="log-empty">
              No {filterLabel.toLowerCase()} in this day. The filter hides {hidden}{' '}
              {hidden === 1 ? 'row' : 'rows'}.
            </p>
          ) : (
            <div className="log-groups">
              {groups.map((group, groupIndex) => {
                const headingId = `log-hour-${groupIndex}`;
                return (
                  <section className="log-hour" key={group.key} aria-labelledby={headingId}>
                    <h3 className="log-hour-heading mono" id={headingId}>
                      {group.label}
                    </h3>
                    <ol className="log-list" aria-label={`Events at ${group.label}`}>
                      {group.entries.map((entry) => {
                        const annotating = annotatingId === entry.id;
                        const rowError = error?.id === entry.id ? error.message : null;
                        const inputId = `log-note-${entry.id}`;
                        const hintId = `log-note-hint-${entry.id}`;
                        const errorId = `log-note-error-${entry.id}`;

                        return (
                          <li key={entry.id} className="log-row" data-kind={entry.kind}>
                            <span className="log-glyph" aria-hidden="true">
                              {glyphFor(entry)}
                            </span>
                            <div className="log-row-body">
                              <p className="log-line">
                                <span className="visually-hidden">{kindLabel(entry)}</span>
                                <time
                                  className="log-time mono"
                                  dateTime={entry.at}
                                  data-out-of-day={entry.outOfDay ? true : undefined}
                                >
                                  {entry.timeLabel}
                                </time>
                                {entry.afterMidnight ? (
                                  <span
                                    className="log-day-shift mono"
                                    title="After midnight; it belongs to the previous day"
                                  >
                                    +1 day
                                  </span>
                                ) : null}
                                <span className="log-sentence">{entry.sentence}</span>
                              </p>

                              {entry.subject ? (
                                <p className="log-subject" data-subject={entry.subject.kind}>
                                  <span className="log-subject-kind">
                                    {entry.subject.kind === 'block' ? 'Block' : 'Habit'}
                                  </span>
                                  <span className="log-subject-name">{entry.subject.label}</span>
                                </p>
                              ) : null}

                              {entry.target ? (
                                <p className="log-target">
                                  on <span className="mono">{entry.target.timeLabel}</span> ·{' '}
                                  {entry.target.sentence}
                                </p>
                              ) : null}

                              {entry.annotation ? (
                                <p
                                  className="log-note"
                                  tabIndex={-1}
                                  ref={(node) => {
                                    if (node) noteRefs.current.set(entry.id, node);
                                    else noteRefs.current.delete(entry.id);
                                  }}
                                >
                                  <span className="log-note-glyph" aria-hidden="true">
                                    ✎
                                  </span>
                                  <span className="visually-hidden">Your note: </span>
                                  <span className="log-note-text">{entry.annotation.text}</span>
                                  <span className="log-note-time mono">
                                    {entry.annotation.timeLabel}
                                    {entry.annotation.afterMidnight ? ' +1 day' : ''}
                                  </span>
                                </p>
                              ) : null}

                              {annotating ? (
                                <form
                                  className="log-annotate-form"
                                  onSubmit={(event) => void save(event, entry)}
                                >
                                  <label className="visually-hidden" htmlFor={inputId}>
                                    Note for {entry.timeLabel}, {entry.sentence}
                                  </label>
                                  <input
                                    id={inputId}
                                    className="log-annotate-input"
                                    value={draft}
                                    maxLength={MAX_ANNOTATION_LENGTH}
                                    autoFocus
                                    placeholder="One line about this event"
                                    autoComplete="off"
                                    aria-invalid={rowError === null ? undefined : true}
                                    aria-describedby={
                                      rowError === null ? hintId : `${hintId} ${errorId}`
                                    }
                                    onChange={(event) => setDraft(event.target.value)}
                                  />
                                  <p className="log-annotate-hint" id={hintId}>
                                    One line, up to {MAX_ANNOTATION_LENGTH} characters.
                                  </p>
                                  <button
                                    type="submit"
                                    className="log-annotate-save"
                                    disabled={saving}
                                  >
                                    {saving ? 'Saving…' : 'Save'}
                                  </button>
                                  <button
                                    type="button"
                                    className="log-annotate-cancel"
                                    onClick={() => cancelAnnotating(entry.id)}
                                  >
                                    Cancel
                                  </button>
                                </form>
                              ) : entry.annotation === null ? (
                                // An annotated row offers nothing: an annotation
                                // is a fact, and a fact is not edited here.
                                <button
                                  type="button"
                                  className="log-annotate"
                                  ref={(node) => {
                                    if (node) annotateRefs.current.set(entry.id, node);
                                    else annotateRefs.current.delete(entry.id);
                                  }}
                                  aria-label={`Add note for ${entry.timeLabel}`}
                                  onClick={() => startAnnotating(entry)}
                                >
                                  Add note
                                </button>
                              ) : null}

                              {rowError ? (
                                <p className="log-error" id={errorId} role="alert">
                                  {rowError}
                                </p>
                              ) : null}
                            </div>
                          </li>
                        );
                      })}
                    </ol>
                  </section>
                );
              })}
            </div>
          )}
        </>
      )}
    </aside>
  );
}
