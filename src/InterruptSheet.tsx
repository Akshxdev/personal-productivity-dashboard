import { useEffect, useState } from 'react';
import { FieldHint } from './app/FieldHint';
import type { FormEvent } from 'react';
import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from '@ui-sdk/react/alert-dialog';
import type { InterruptResolution, InterruptionPrompt } from './api';
import {
  RESOLUTION_COPY,
  clockValue,
  defaultResolution,
  offeredResolutions,
  suggestedLabel,
  urgentLabel,
} from './interrupt';
import { isGridMinute, minutesFromClock } from './time';

/**
 * The sheet that stops an interruption from deciding silently what happens to
 * the work already running. It asks one question and offers the three answers
 * the service records:
 *
 * - move the running block to a slot (the suggestion is editable);
 * - send it to the backlog with the cause `interrupted`, then write why;
 * - mark it interrupted and end it.
 *
 * Cancel — the button or Escape — changes nothing: no request is sent, so no
 * event and no state change. The dialog's focus, dismissal and ARIA come from
 * the UI SDK; this file supplies the words and the look.
 */

export interface InterruptSheetProps {
  prompt: InterruptionPrompt;
  /** A resolution is in flight; a second submit must not send again. */
  busy: boolean;
  /** The service's refusal, if the answer could not be recorded. */
  error: string | null;
  onResolve: (resolution: InterruptResolution, startMin?: number) => void;
  onCancel: () => void;
}

export function InterruptSheet({
  prompt,
  busy,
  error,
  onResolve,
  onCancel,
}: InterruptSheetProps) {
  const offered = offeredResolutions(prompt);
  const initial = defaultResolution(prompt);
  const [choice, setChoice] = useState<InterruptResolution>(initial);
  const [slot, setSlot] = useState<string>(
    prompt.suggested ? clockValue(prompt.suggested.startMin) : '',
  );
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    setChoice(defaultResolution(prompt));
    setSlot(prompt.suggested ? clockValue(prompt.suggested.startMin) : '');
    setLocalError(null);
  }, [prompt]);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;

    if (choice !== 'reschedule') {
      setLocalError(null);
      onResolve(choice);
      return;
    }

    const startMin = minutesFromClock(slot);
    if (startMin === null) {
      setLocalError('Pick a time for the running block.');
      return;
    }
    if (!isGridMinute(startMin)) {
      setLocalError('Slots are on the quarter hour.');
      return;
    }
    setLocalError(null);
    onResolve('reschedule', startMin);
  };

  const message = localError ?? error;

  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        // Every close is the person saying "never mind": nothing was sent.
        if (!open) onCancel();
      }}
      dismissible={!busy}
    >
      <AlertDialogBackdrop className="sheet-scrim" />
      <AlertDialogContent
        className="sheet-panel"
        initialFocus="[data-interrupt-first]"
      >
        <AlertDialogTitle className="sheet-title">
          {prompt.running.title} is running
        </AlertDialogTitle>
        <AlertDialogDescription className="sheet-lead">
          Starting <strong>{prompt.urgent.title}</strong> at {urgentLabel(prompt)}{' '}
          takes over. What happens to the work that is running?
        </AlertDialogDescription>

        <form className="sheet-form" onSubmit={submit}>
          <fieldset className="sheet-choices">
            <legend className="visually-hidden">
              What happens to the running work
            </legend>
            {offered.map((resolution, index) => {
              const copy = RESOLUTION_COPY[resolution];
              const selected = choice === resolution;
              return (
                <label
                  key={resolution}
                  className="sheet-choice"
                  data-selected={selected ? 'true' : undefined}
                >
                  <input
                    type="radio"
                    name="interrupt-resolution"
                    value={resolution}
                    checked={selected}
                    disabled={busy}
                    data-interrupt-first={index === 0 ? 'true' : undefined}
                    onChange={() => {
                      setChoice(resolution);
                      setLocalError(null);
                    }}
                  />
                  <span className="sheet-choice-text">
                    <span className="sheet-choice-label">{copy.label}</span>
                    <span className="sheet-choice-detail">{copy.detail}</span>
                  </span>
                </label>
              );
            })}
          </fieldset>

          {choice === 'reschedule' ? (
            <div className="sheet-slot">
              <label className="sheet-slot-label mono" htmlFor="interrupt-slot">
                New time
              </label>
              <input
                id="interrupt-slot"
                className="sheet-slot-input mono"
                type="time"
                step={900}
                value={slot}
                disabled={busy}
                required
                aria-describedby="interrupt-slot-note interrupt-slot-keys"
                onChange={(event) => {
                  setSlot(event.target.value);
                  if (localError) setLocalError(null);
                }}
              />
              <span className="sheet-slot-note mono" id="interrupt-slot-note">
                {prompt.suggested
                  ? `suggested ${suggestedLabel(prompt)}`
                  : 'no free slot left today'}
              </span>
              <FieldHint id="interrupt-slot-keys">
                Esc leaves the time and keeps asking; Esc again cancels the sheet.
              </FieldHint>
            </div>
          ) : null}

          {choice === 'backlog' ? (
            <p className="sheet-hint">
              The item moves to the backlog with the cause interrupted. Open it
              there anytime to add a note, reschedule, or dismiss it.
            </p>
          ) : null}

          {choice === 'end' ? (
            <p className="sheet-hint">
              The running block is recorded as interrupted and dropped from the
              queue with the reason. Nothing is deleted.
            </p>
          ) : null}

          {choice === 'keep' ? (
            <p className="sheet-hint">
              The running session stays current. The urgent task waits and starts
              when it ends; this sheet will not ask again for this session.
            </p>
          ) : null}

          {message ? (
            <p className="sheet-error" role="alert">
              {message}
            </p>
          ) : null}

          <div className="sheet-actions">
            <button
              type="submit"
              className="sheet-submit"
              aria-disabled={busy ? true : undefined}
              aria-busy={busy ? true : undefined}
            >
              {busy ? 'Starting…' : 'Start urgent work'}
            </button>
            <button
              type="button"
              className="sheet-cancel"
              disabled={busy}
              onClick={onCancel}
            >
              Cancel
            </button>
          </div>
        </form>
      </AlertDialogContent>
    </AlertDialog>
  );
}
