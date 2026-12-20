import { useEffect, useState } from 'react';
import { FieldHint } from './app/FieldHint';
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent, RefObject } from 'react';

/**
 * The permanent quick-start line. Typing a task and pressing Enter starts it
 * now; the line is always on the page, with the current strip beside it, so an
 * interruption is one line of typing rather than a detour.
 *
 * The line is honest about what it cannot do: with the service down, or on a
 * sealed day, the answer comes back as a sentence rather than a silent no-op.
 * It is honest before that too: text that cannot start anything says why, and
 * a running session is stated in words beside the line, not only as a timer.
 */

export const MAX_QUICK_TITLE_LENGTH = 200;

export const URGENT_DURATION_OPTIONS = [15, 30, 45, 60, 90] as const;

const START_IN_FLIGHT_ERROR = 'The last start is still in flight. Wait for its answer.';

/** What the line will start, or why it cannot start anything. */
export type QuickTitleRead =
  | { ok: true; title: string }
  | { ok: false; error: string };

/**
 * Read the quick-start text. There is no duration syntax to get wrong: the
 * whole line is the task's title, and the service plans its default window.
 * Blank text and titles past the service's length cap are refused in words
 * rather than doing nothing.
 */
export function readQuickTitle(value: string): QuickTitleRead {
  const title = value.trim();
  if (title.length === 0) {
    return { ok: false, error: 'Type what you want to start.' };
  }
  if (title.length > MAX_QUICK_TITLE_LENGTH) {
    return {
      ok: false,
      error: `Keep the task under ${MAX_QUICK_TITLE_LENGTH} characters.`,
    };
  }
  return { ok: true, title };
}

export interface QuickStartProps {
  title: string;
  /** A start is in flight; Enter again must not send a second one. */
  busy: boolean;
  /** The service's sentence, or the page's, when a start was refused. */
  error: string | null;
  /** The session that is running now, so the line states it in words. */
  running: { title: string } | null;
  inputRef: RefObject<HTMLInputElement | null>;
  onTitleChange: (title: string) => void;
  onStart: () => void;
  inputId?: string | undefined;
  autoFocus?: boolean | undefined;
  placeholder?: string | undefined;
  submitLabel?: string | undefined;
  onCancel?: (() => void) | undefined;
  durationMinutes?: number | undefined;
  onDurationChange?: ((minutes: number) => void) | undefined;
}

export function QuickStart({
  title,
  busy,
  error,
  running,
  inputRef,
  onTitleChange,
  onStart,
  inputId = 'quick-start-input',
  autoFocus = false,
  placeholder = 'Start something now…',
  submitLabel = 'Start',
  onCancel,
  durationMinutes = 60,
  onDurationChange,
}: QuickStartProps) {
  const errorId = inputId === 'quick-start-input' ? 'quick-start-error' : inputId + '-error';
  const keysId = inputId === 'quick-start-input' ? 'quick-start-keys' : inputId + '-keys';
  // The page's own refusal, for text it can judge without the service. It is
  // cleared the moment the person edits the line, so it never outlives the
  // text it was about.
  const [localError, setLocalError] = useState<string | null>(null);
  const shownError = localError ?? error;

  // An in-flight notice must not outlive the start it was waiting on.
  useEffect(() => {
    if (!busy && localError === START_IN_FLIGHT_ERROR) setLocalError(null);
  }, [busy, localError]);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) {
      setLocalError(START_IN_FLIGHT_ERROR);
      return;
    }
    const read = readQuickTitle(title);
    if (!read.ok) {
      setLocalError(read.error);
      return;
    }
    setLocalError(null);
    onStart();
  };

  // Escape clears the line and leaves the field, starting nothing; it is
  // the same "never mind" the sheet's Cancel offers, and the ladder's
  // first step.
  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Escape') return;
    if (title.length === 0 && localError === null) return;
    event.preventDefault();
    event.stopPropagation();
    setLocalError(null);
    onTitleChange('');
    event.currentTarget.blur();
  };

  return (
    <form className="quick-start" onSubmit={submit} aria-label="Start a task now">
      <label className="quick-start-label" htmlFor={inputId}>
        Quick start
      </label>
      <input
        id={inputId}
        ref={inputRef}
        className="quick-start-input"
        data-escape-handles="true"
        type="text"
        value={title}
        autoFocus={autoFocus}
        placeholder={placeholder}
        aria-label="Quick start: task to start now"
        autoComplete="off"
        spellCheck={false}
        aria-describedby={shownError ? `${keysId} ${errorId}` : keysId}
        aria-invalid={shownError ? true : undefined}
        onChange={(event) => {
          setLocalError(null);
          onTitleChange(event.target.value);
        }}
        onKeyDown={onKeyDown}
      />
      {onDurationChange ? (
        <div className="quick-start-duration">
          <span className="quick-start-duration-label">Duration</span>
          <div className="quick-start-durations" role="group" aria-label="Duration">
            {URGENT_DURATION_OPTIONS.map((mins) => {
              const active = durationMinutes === mins;
              return (
                <button
                  key={mins}
                  type="button"
                  className="quick-start-dur-btn"
                  aria-pressed={active}
                  data-active={active ? 'true' : undefined}
                  disabled={busy}
                  onClick={() => onDurationChange(mins)}
                >
                  {mins}m
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
      <div className="quick-start-actions">
        {onCancel ? (
          <button type="button" className="quick-start-cancel" onClick={onCancel}>
            Cancel
          </button>
        ) : null}
        <button
          type="submit"
          className="quick-start-go"
          aria-disabled={busy || title.trim().length === 0 ? true : undefined}
          aria-busy={busy ? true : undefined}
          title="Start this now (Enter)"
        >
          {busy ? 'Starting…' : submitLabel}
        </button>
      </div>
      <FieldHint id={keysId}>
        Enter starts it. Letters type here; Esc clears the line and leaves it.
      </FieldHint>
      {running ? (
        <p className="quick-start-notice" role="status">
          Running now: <span className="quick-start-notice-title">{running.title}</span>
        </p>
      ) : null}
      {shownError ? (
        <p className="quick-start-error" id={errorId} role="alert">
          {shownError}
        </p>
      ) : null}
    </form>
  );
}
