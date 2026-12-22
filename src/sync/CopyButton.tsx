import { useEffect, useRef, useState } from 'react';
import { CheckIcon, CopyIcon } from './SyncIcons';

/**
 * Accessible copy control for pairing links, recovery phrases and IDs.
 *
 * - The live region sits outside the <button>, so the button's name never
 *   changes while feedback is showing and the control is NEVER disabled.
 * - Visibility is opacity-only (never `display: none` / `visibility: hidden`).
 * - The last announced message is tracked module-wide; repeating the identical
 *   string appends a non-breaking space so VoiceOver announces it again.
 * - A synchronous legacy textarea fallback restores prior focus; if both paths
 *   fail, the value is revealed in a selectable textarea instead.
 */

const FEEDBACK_MS = 2400;

let lastAnnounced = '';

export function resetCopyAnnouncer(): void {
  lastAnnounced = '';
}

/** Append U+00A0 when the exact same announcement repeats back-to-back. */
export function nextCopyMessage(base: string): string {
  let message = base;
  if (message === lastAnnounced) message += '\u00A0';
  lastAnnounced = message;
  return message;
}

export interface CopyEnvironment {
  readonly clipboard?: { readonly writeText: (text: string) => Promise<void> } | undefined;
  readonly legacyCopy?: ((text: string) => boolean) | undefined;
}

export interface CopyOutcome {
  readonly ok: boolean;
  readonly message: string;
  readonly fallbackText: string | null;
}

/** Copy `text` using the async Clipboard API, then the synchronous fallback. */
export async function copyValue(
  text: string,
  env?: CopyEnvironment,
): Promise<CopyOutcome> {
  const clipboard =
    env && 'clipboard' in env
      ? env.clipboard
      : typeof navigator !== 'undefined' && navigator.clipboard
        ? navigator.clipboard
        : undefined;
  const legacyCopy =
    env && 'legacyCopy' in env ? env.legacyCopy : legacyCopyText;

  try {
    if (!clipboard || typeof clipboard.writeText !== 'function') {
      throw new Error('Clipboard unavailable');
    }
    await clipboard.writeText(text);
    return { ok: true, message: nextCopyMessage('Copied'), fallbackText: null };
  } catch {
    let legacyOk = false;
    try {
      legacyOk = Boolean(legacyCopy?.(text));
    } catch {
      legacyOk = false;
    }
    if (legacyOk) {
      return { ok: true, message: nextCopyMessage('Copied'), fallbackText: null };
    }
    return {
      ok: false,
      message: nextCopyMessage('Copy failed'),
      fallbackText: text,
    };
  }
}

/** Synchronous clipboard fallback; restores focus to whatever held it before. */
export function legacyCopyText(text: string): boolean {
  if (typeof document === 'undefined') return false;
  const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.setAttribute('aria-hidden', 'true');
  area.tabIndex = -1;
  area.className = 'sync-copy-proxy';
  document.body.appendChild(area);
  let ok = false;
  try {
    area.focus({ preventScroll: true });
    area.select();
    area.setSelectionRange(0, text.length);
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  area.remove();
  try {
    previous?.focus({ preventScroll: true });
  } catch {
    previous?.focus();
  }
  return ok;
}

export interface CopyButtonProps {
  readonly text: string;
  /** Visible button text; kept short (Copy link / Copy phrase / Copy). */
  readonly label: string;
  /** Stable accessible name, e.g. "Copy pairing link". */
  readonly ariaLabel: string;
  readonly className?: string;
}

export function CopyButton({ text, label, ariaLabel, className }: CopyButtonProps) {
  const [feedback, setFeedback] = useState<{ ok: boolean; message: string } | null>(null);
  const [fallbackText, setFallbackText] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const attemptRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      attemptRef.current += 1;
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const handleCopy = async (): Promise<void> => {
    const attempt = ++attemptRef.current;
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const outcome = await copyValue(text);
    if (!mountedRef.current || attempt !== attemptRef.current) return;
    setFeedback({ ok: outcome.ok, message: outcome.message });
    setFallbackText(outcome.fallbackText);
    timerRef.current = setTimeout(() => {
      if (!mountedRef.current || attempt !== attemptRef.current) return;
      timerRef.current = null;
      setFeedback(null);
    }, FEEDBACK_MS);
  };

  const copied = feedback?.ok === true;
  const wrapClass = className ? `sync-copy-wrap ${className}` : 'sync-copy-wrap';

  return (
    <span className={wrapClass}>
      <button
        type="button"
        className="sync-btn sync-copy-btn motion-press"
        aria-label={ariaLabel}
        data-copied={copied ? 'true' : 'false'}
        onClick={() => void handleCopy()}
      >
        {copied ? <CheckIcon className="sync-copy-icon" /> : <CopyIcon className="sync-copy-icon" />}
        <span className="sync-copy-label">{label}</span>
      </button>
      <span
        className="sync-copy-tip"
        role="status"
        aria-live="polite"
        data-visible={feedback ? 'true' : 'false'}
        data-error={feedback && !feedback.ok ? 'true' : 'false'}
      >
        {feedback?.message ?? ''}
      </span>
      {fallbackText !== null ? (
        <textarea
          className="sync-textarea sync-copy-fallback"
          readOnly
          value={fallbackText}
          aria-label={`Manual copy value for ${ariaLabel}`}
        />
      ) : null}
    </span>
  );
}
