import { useEffect, useState } from 'react';
import {
  DayRequestError,
  fetchDayLog,
  fetchNote,
  type DayLogPayload,
  type DayNote,
  type LogEntry,
} from '../api';

/**
 * The right rail's previews: what a rail entry is for, read without opening
 * it. The note shows its first real line, the log its latest event, and each
 * says so in its loading, empty and error words before its Open button asks
 * for anything.
 */

type PreviewStatus = 'loading' | 'ok' | 'offline' | 'bad-answer';

function failureStatus(error: unknown): Exclude<PreviewStatus, 'loading' | 'ok'> {
  return error instanceof DayRequestError && error.status !== null
    ? 'bad-answer'
    : 'offline';
}

/**
 * The first line of a note that says something, with its markdown marks
 * taken off: a heading marker, a list bullet or a checkbox is how the line
 * is stored, not what it says.
 */
export function notePreviewLine(markdown: string): string | null {
  for (const raw of markdown.split('\n')) {
    const line = raw
      .trim()
      .replace(/^#{1,6}(?:\s+|$)/, '')
      .replace(/^>\s?/, '')
      .replace(/^[-*+]\s+/, '')
      .replace(/^\[[ xX]\]\s+/, '')
      .replace(/\*\*/g, '')
      .replace(/__/g, '')
      .replace(/`/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (line.length > 0) return line;
  }
  return null;
}

/** The newest row of a day log; entries arrive in the order they happened. */
export function latestLogEntry(payload: DayLogPayload | null): LogEntry | null {
  if (payload === null || payload.entries.length === 0) return null;
  return payload.entries[payload.entries.length - 1] ?? null;
}

function clockTime(iso: string | null): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  const date = new Date(parsed);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function NoteRailPreview({ day, revision }: { day: string; revision: number }) {
  const [status, setStatus] = useState<PreviewStatus>('loading');
  const [note, setNote] = useState<DayNote | null>(null);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setStatus('loading');
    fetchNote(day)
      .then((fresh) => {
        if (cancelled) return;
        setNote(fresh);
        setStatus('ok');
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setStatus(failureStatus(error));
      });
    return () => {
      cancelled = true;
    };
  }, [day, retry, revision]);

  const preview = note ? notePreviewLine(note.markdown) : null;
  const savedAt = note?.saved ? clockTime(note.updatedAt) : null;

  return (
    <div className="shell-rail-preview" data-state={status}>
      {status === 'loading' ? (
        <p role="status">Reading the note…</p>
      ) : status === 'offline' || status === 'bad-answer' ? (
        <>
          <p>
            {status === 'offline'
              ? 'The note could not be reached.'
              : 'The note answer was unreadable.'}
          </p>
          <button
            type="button"
            className="shell-link shell-rail-preview-retry"
            onClick={() => setRetry((count) => count + 1)}
          >
            Try reading it again
          </button>
        </>
      ) : preview ? (
        <>
          <p className="shell-rail-preview-text">{preview}</p>
          {savedAt ? <p className="shell-rail-preview-meta">Saved {savedAt}</p> : null}
        </>
      ) : (
        <p>Nothing written for this day yet.</p>
      )}
    </div>
  );
}

export function LogRailPreview({ day, revision }: { day: string; revision: number }) {
  const [status, setStatus] = useState<PreviewStatus>('loading');
  const [payload, setPayload] = useState<DayLogPayload | null>(null);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setStatus('loading');
    fetchDayLog(day)
      .then((fresh) => {
        if (cancelled) return;
        setPayload(fresh);
        setStatus('ok');
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setStatus(failureStatus(error));
      });
    return () => {
      cancelled = true;
    };
  }, [day, retry, revision]);

  const latest = latestLogEntry(payload);
  const count = payload?.entries.length ?? 0;

  return (
    <div className="shell-rail-preview" data-state={status}>
      {status === 'loading' ? (
        <p role="status">Reading today's events…</p>
      ) : status === 'offline' || status === 'bad-answer' ? (
        <>
          <p>
            {status === 'offline'
              ? "Today's events could not be reached."
              : "Today's events answer was unreadable."}
          </p>
          <button
            type="button"
            className="shell-link shell-rail-preview-retry"
            onClick={() => setRetry((count) => count + 1)}
          >
            Try reading it again
          </button>
        </>
      ) : latest ? (
        <>
          <p className="shell-rail-preview-meta">
            {count} {count === 1 ? 'event' : 'events'} · latest
          </p>
          <p className="shell-rail-preview-text">
            <span className="shell-rail-preview-time mono">{latest.timeLabel}</span>{' '}
            {latest.sentence}
          </p>
        </>
      ) : (
        <p>Nothing has happened on this day yet.</p>
      )}
    </div>
  );
}