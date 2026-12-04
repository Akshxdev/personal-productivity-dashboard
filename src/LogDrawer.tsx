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

/**
 * The Log drawer: the day's events in time order, each as a sentence, with an
 * optional one-line annotation on any event.
 *
 * The drawer reads; it never edits an event. An annotation appends an
 * `event_annotated` event on the service and the drawer adopts the whole log it
 * answers with, so the row the annotation is about is exactly the row the
 * service recorded. The system's facts and the person's notes carry different
 * glyphs and different colour, and nothing is drawn from raw JSON.
 *
 * Every state is written: reading, a day with no events, a day with only
 * system facts, offline with and without a cached read, an unreadable answer,
 * a refused annotation, and the full list. It opens with the service down: the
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

  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ id: string; message: string } | null>(null);

  const closeRef = useRef<HTMLButtonElement | null>(null);
  const annotateRefs = useRef(new Map<string, HTMLButtonElement>());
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

  const startEditing = useCallback((entry: LogEntry) => {
    setEditingId(entry.id);
    setDraft(entry.annotation?.text ?? '');
    setError(null);
  }, []);

  const cancelEditing = useCallback(
    (id: string) => {
      setEditingId(null);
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
        setEditingId(null);
        focusAnnotate(entry.id);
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
    [draft, focusAnnotate, saving],
  );

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      if (editingId !== null) {
        cancelEditing(editingId);
        return;
      }
      onClose();
    },
    [cancelEditing, editingId, onClose],
  );

  const entries = payload?.entries ?? [];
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
          sealed day · events cannot change; annotations can still be added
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
              : payload.sealed
                ? 'This day is sealed and nothing was recorded on it.'
                : 'Nothing has happened yet today. The log records what you start, stop and change, never what you planned.'}
        </p>
      ) : (
        <ol className="log-list" aria-label={`Events for ${formatNoteDay(day)}`}>
          {entries.map((entry) => {
            const editing = editingId === entry.id;
            const rowError = error?.id === entry.id ? error.message : null;
            const inputId = `log-note-${entry.id}`;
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

                  {entry.target ? (
                    <p className="log-target">
                      on <span className="mono">{entry.target.timeLabel}</span> ·{' '}
                      {entry.target.sentence}
                    </p>
                  ) : null}

                  {entry.annotation ? (
                    <p className="log-note">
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

                  {editing ? (
                    <form
                      className="log-annotate-form"
                      onSubmit={(event) => void save(event, entry)}
                    >
                      <label className="visually-hidden" htmlFor={inputId}>
                        Annotation for {entry.timeLabel}, {entry.sentence}
                      </label>
                      <input
                        id={inputId}
                        className="log-annotate-input"
                        value={draft}
                        maxLength={280}
                        autoFocus
                        placeholder="One line about this event"
                        autoComplete="off"
                        aria-invalid={rowError === null ? undefined : true}
                        aria-describedby={rowError === null ? undefined : errorId}
                        onChange={(event) => setDraft(event.target.value)}
                      />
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
                        onClick={() => cancelEditing(entry.id)}
                      >
                        Cancel
                      </button>
                    </form>
                  ) : (
                    <button
                      type="button"
                      className="log-annotate"
                      ref={(node) => {
                        if (node) annotateRefs.current.set(entry.id, node);
                        else annotateRefs.current.delete(entry.id);
                      }}
                      aria-label={`${entry.annotation ? 'Edit' : 'Add'} note for ${entry.timeLabel}`}
                      onClick={() => startEditing(entry)}
                    >
                      {entry.annotation ? 'Edit note' : 'Annotate'}
                    </button>
                  )}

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
      )}
    </aside>
  );
}
