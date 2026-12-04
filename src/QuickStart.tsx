import type { FormEvent, KeyboardEvent as ReactKeyboardEvent, RefObject } from 'react';

/**
 * The permanent quick-start line. Typing a task and pressing Enter starts it
 * now; the line is always on the page, with the current strip beside it, so an
 * interruption is one line of typing rather than a detour.
 *
 * The line is honest about what it cannot do: with the service down, or on a
 * sealed day, the answer comes back as a sentence rather than a silent no-op.
 */

export const MAX_QUICK_TITLE_LENGTH = 200;

export interface QuickStartProps {
  title: string;
  /** A start is in flight; Enter again must not send a second one. */
  busy: boolean;
  /** The service's sentence, or the page's, when a start was refused. */
  error: string | null;
  inputRef: RefObject<HTMLInputElement | null>;
  onTitleChange: (title: string) => void;
  onStart: () => void;
}

export function QuickStart({
  title,
  busy,
  error,
  inputRef,
  onTitleChange,
  onStart,
}: QuickStartProps) {
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    if (title.trim().length === 0) return;
    onStart();
  };

  // Escape clears the line without starting anything; it is the same "never
  // mind" the sheet's Cancel offers.
  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    onTitleChange('');
  };

  return (
    <form className="quick-start" onSubmit={submit} aria-label="Start a task now">
      <label className="quick-start-label mono" htmlFor="quick-start-input">
        now
      </label>
      <input
        id="quick-start-input"
        ref={inputRef}
        className="quick-start-input"
        type="text"
        value={title}
        maxLength={MAX_QUICK_TITLE_LENGTH}
        placeholder="Urgent? Type it and press Enter"
        autoComplete="off"
        spellCheck={false}
        aria-describedby={error ? 'quick-start-error' : undefined}
        aria-invalid={error ? true : undefined}
        onChange={(event) => onTitleChange(event.target.value)}
        onKeyDown={onKeyDown}
      />
      <button
        type="submit"
        className="quick-start-go"
        aria-disabled={busy || title.trim().length === 0 ? true : undefined}
        aria-busy={busy ? true : undefined}
        title="Start this now (Enter)"
      >
        {busy ? 'Starting…' : 'Start'}
      </button>
      {error ? (
        <p className="quick-start-error" id="quick-start-error" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}
