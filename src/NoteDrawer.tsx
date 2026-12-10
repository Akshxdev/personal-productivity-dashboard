import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChangeEvent, KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  DayRequestError,
  fetchNote,
  saveNote,
  type DayNote,
} from './api';
import { NoteMarkdown } from './NoteMarkdown';
import {
  NOTE_FORMATS,
  applyChecksToText,
  applyFormat,
  setCheckboxInText,
  type NoteFormat,
} from './markdown';
import { formatDayKey } from './time';

/**
 * The note drawer: opened beside the schedule, never in place of it (ticket 10).
 * It holds one date's note as markdown text with a small format strip above the
 * editor and the rendered view below it.
 *
 * The editor is honest about what has happened to the words: `Saving…` while a
 * write is in flight, `Saved` once the service has answered, `Not saved` when
 * the text on screen is not what the record holds. Typing is debounced, blur
 * and close flush immediately, and every keystroke also lands in localStorage
 * keyed by the date, so a reload or a closed tab gives the draft back.
 *
 * A tick is an edit of the text (the fix #23 owes ADR 0003): ticking a box
 * flips `- [ ]` to `- [x]` in the note and saves it as a `note.written` event.
 * Nothing is stored beside the text, so a reload reads the tick out of the line
 * it belongs to and the line never moves.
 */

type LoadState = 'loading' | 'ready' | 'offline';

/**
 * Where the draft stands relative to the record:
 * - `clean`: the text on screen is what the service has.
 * - `dirty`: it is not, and no write is in flight.
 * - `saving`: a write is in flight.
 * - `refused`: the service answered a 4xx; the change will not land.
 * - `offline`: the service could not be reached.
 */
export type SaveState = 'clean' | 'dirty' | 'saving' | 'refused' | 'offline';

/** How long typing settles before it is written. */
export const SAVE_DEBOUNCE_MS = 500;

/**
 * A 4xx is the service answering, not the service being unreachable. The drawer
 * shows a different sentence for each, like the day does.
 */
function isRefused(error: unknown): boolean {
  return (
    error instanceof DayRequestError &&
    error.status !== null &&
    error.status >= 400 &&
    error.status < 500
  );
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** The day key as the drawer's header reads it, in local calendar terms. */
export function formatNoteDay(day: string): string {
  return formatDayKey(day);
}

function clockTime(iso: string | null): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  const date = new Date(parsed);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/**
 * The one line under the editor. It says which of the three things happened,
 * in the three words the ticket asks for, and adds the reason only when there
 * is one: a save that failed must never read as a save.
 */
export function saveLabel(
  state: SaveState,
  note: { saved: boolean; at: string | null },
): string {
  if (state === 'saving') return 'Saving…';
  if (state === 'dirty') return 'Not saved · edited';
  if (state === 'refused') return 'Not saved · change refused';
  if (state === 'offline') return 'Not saved · service unreachable';
  if (!note.saved) return 'Not saved · never written';
  const at = clockTime(note.at);
  return at ? `Saved · ${at}` : 'Saved';
}

/** The localStorage key a date's draft lives under, beside the record. */
export function draftKey(day: string): string {
  return `ppd.note.draft.${day}`;
}

/**
 * localStorage can refuse (private mode, a full quota, a blocked origin). A
 * draft is a convenience, so a refusal costs the reload safety net, never the
 * editor.
 */
function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function readDraft(day: string): string | null {
  try {
    const value = storage()?.getItem(draftKey(day));
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

export function writeDraft(day: string, text: string): void {
  try {
    storage()?.setItem(draftKey(day), text);
  } catch {
    // No room and no permission: the editor still works, the reload is lost.
  }
}

export function clearDraft(day: string): void {
  try {
    storage()?.removeItem(draftKey(day));
  } catch {
    // Same as above: a draft that cannot be cleared is only a stale copy.
  }
}

export interface NoteDrawerProps {
  /** The date whose note is open. A month-grid cell passes its own date here. */
  day: string;
  onClose: () => void;
}

export function NoteDrawer({ day, onClose }: NoteDrawerProps) {
  const [load, setLoad] = useState<LoadState>('loading');
  const [saveState, setSaveState] = useState<SaveState>('clean');
  const [note, setNote] = useState<DayNote | null>(null);
  const [draft, setDraft] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  // The last rendered values, read by callbacks that run after an await.
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const noteRef = useRef<DayNote | null>(note);
  noteRef.current = note;
  const dayRef = useRef(day);
  dayRef.current = day;

  // A save runs one at a time, in the order the person made the edits.
  const chainRef = useRef<Promise<unknown>>(Promise.resolve());
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The text already handed to the service and not yet answered. A blur
  // followed by a close is one action, so it must not become two writes.
  const queuedRef = useRef<string | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  /**
   * Write the text and adopt the service's answer. Queued behind any write
   * already in flight. The text belongs to the date it was queued for, so a
   * save for a date the drawer has since left still lands; only the state it
   * would paint is dropped.
   */
  const persist = useCallback(
    (text: string): Promise<DayNote | null> => {
      let result: DayNote | null = null;
      queuedRef.current = text;

      const run = chainRef.current.then(async () => {
        const here = dayRef.current === day;
        if (here) setSaveState('saving');
        try {
          const saved = await saveNote(day, text);
          if (dayRef.current !== day) {
            // Another date is on screen. The old date's draft is the record of
            // a write that did not land; a write that did land clears it.
            if (saved.markdown === text) clearDraft(day);
            return;
          }
          result = saved;
          setNote(saved);
          setLoad('ready');
          if (draftRef.current === saved.markdown) {
            setSaveState('clean');
            clearDraft(day);
          } else {
            // The person kept typing while this write was in flight.
            setSaveState('dirty');
            writeDraft(day, draftRef.current);
          }
        } catch (error) {
          if (dayRef.current !== day) return;
          setSaveState(isRefused(error) ? 'refused' : 'offline');
          writeDraft(day, draftRef.current);
        } finally {
          if (queuedRef.current === text) queuedRef.current = null;
        }
      });

      chainRef.current = run.catch(() => undefined);
      return run.then(() => result);
    },
    [day],
  );

  // A new day is a new note: nothing from the previous one carries over.
  useEffect(() => {
    let active = true;
    setLoad('loading');
    setSaveState('clean');
    setNote(null);
    setDraft('');
    queuedRef.current = null;

    fetchNote(day)
      .then((payload) => {
        if (!active) return;
        // Older notes kept their ticks beside the text; fold them in once, so
        // the text itself says what is ticked.
        const folded = applyChecksToText(payload.markdown, payload.checks);
        const stored = readDraft(day);
        const restored = stored !== null && stored !== payload.markdown ? stored : null;
        const text = restored ?? folded;

        setNote(payload);
        setDraft(text);
        setLoad('ready');
        setSaveState(text === payload.markdown ? 'clean' : 'dirty');
        if (text === payload.markdown) clearDraft(day);
        else writeDraft(day, text);
      })
      .catch(() => {
        if (!active) return;
        // The page still opens. A reload's draft is handed back, the editor
        // stays usable, and a failed save says so instead of pretending the
        // note reached disk.
        const stored = readDraft(day);
        setDraft(stored ?? '');
        setLoad('offline');
        setSaveState('offline');
      });

    return () => {
      active = false;
      // A deadline belongs to the date it was set for. Leaving it running
      // would write the next date's draft into this one.
      clearTimer();
    };
  }, [day, clearTimer]);

  // The drawer was opened by a person, so taking focus is expected; the editor
  // is the thing they came to type in.
  useEffect(() => {
    textareaRef.current?.focus();
  }, [day]);

  // A timer that outlives the drawer would write a note nobody is looking at.
  useEffect(() => clearTimer, [clearTimer]);

  /** Adopt a new text: draft store, dirty mark and the debounce, in one place. */
  const adopt = useCallback(
    (value: string) => {
      draftRef.current = value;
      setDraft(value);
      writeDraft(day, value);
      setSaveState(value === (noteRef.current?.markdown ?? '') ? 'clean' : 'dirty');

      clearTimer();
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        void persist(draftRef.current);
      }, SAVE_DEBOUNCE_MS);
    },
    [clearTimer, day, persist],
  );

  /** Write now: the debounce's deadline, a blur, the button, the way out. */
  const flush = useCallback(() => {
    clearTimer();
    const text = draftRef.current;
    if (text !== (noteRef.current?.markdown ?? '') && text !== queuedRef.current) {
      void persist(text);
    }
  }, [clearTimer, persist]);

  const close = useCallback(() => {
    // Leaving with a dirty draft writes it on the way out. The draft is also
    // in localStorage, so a write that cannot land is still there on reload.
    clearTimer();
    const text = draftRef.current;
    if (text !== (noteRef.current?.markdown ?? '') && text !== queuedRef.current) {
      void persist(text);
    }
    onClose();
  }, [clearTimer, onClose, persist]);

  const change = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>) => {
      adopt(event.target.value);
    },
    [adopt],
  );

  const applyStrip = useCallback(
    (format: NoteFormat) => {
      const element = textareaRef.current;
      if (!element) return;

      const result = applyFormat(
        { text: element.value, start: element.selectionStart, end: element.selectionEnd },
        format,
      );
      adopt(result.text);
      element.focus();
      // React writes the new value on the next render; select after that paint.
      requestAnimationFrame(() => {
        element.setSelectionRange(result.start, result.end);
      });
    },
    [adopt],
  );

  /**
   * A tick is an edit: flip the line in the text and write it at once, so a
   * reload shows the tick and the log holds a `note.written`, not a second
   * record. A tick on a line the text no longer has is not invented.
   */
  const toggleCheck = useCallback(
    (key: string, checked: boolean) => {
      const current = draftRef.current;
      const next = setCheckboxInText(current, key, checked);
      if (next === current) return;

      draftRef.current = next;
      setDraft(next);
      writeDraft(day, next);
      setSaveState(next === (noteRef.current?.markdown ?? '') ? 'clean' : 'dirty');
      clearTimer();
      void persist(next);
    },
    [clearTimer, day, persist],
  );

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      }
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        flush();
      }
    },
    [close, flush],
  );

  const statusLabel = saveLabel(saveState, {
    saved: note?.saved ?? false,
    at: note?.updatedAt ?? null,
  });

  return (
    <aside
      id="note-drawer"
      className="note-drawer"
      aria-label={`Note for ${formatNoteDay(day)}`}
      data-load={load}
      onKeyDown={onKeyDown}
    >
      <header className="note-head">
        <div className="note-head-text">
          <h2 className="note-title">Note</h2>
          <p className="note-day">{formatNoteDay(day)}</p>
        </div>
        <button
          type="button"
          className="note-close"
          onClick={close}
          aria-label="Close note"
          aria-keyshortcuts="Escape"
        >
          ×
        </button>
      </header>

      {load === 'loading' ? (
        <p className="note-status" role="status">
          Reading the note
        </p>
      ) : null}
      {load === 'offline' ? (
        <p className="note-status note-status-warn" role="status">
          Service unreachable. What you type is kept on this device until the
          record answers again.
        </p>
      ) : null}

      <div className="format-strip" role="toolbar" aria-label="Note formatting">
        {NOTE_FORMATS.map((action) => (
          <button
            key={action.format}
            type="button"
            className="format-button"
            data-format={action.format}
            aria-label={action.label}
            title={action.label}
            onClick={() => applyStrip(action.format)}
          >
            {action.glyph}
          </button>
        ))}
      </div>

      <textarea
        ref={textareaRef}
        className="note-editor"
        value={draft}
        onChange={change}
        onBlur={flush}
        aria-label="Note text, in markdown"
        placeholder="Write the day…"
        spellCheck
      />

      <div className="note-foot">
        <button
          type="button"
          className="note-save"
          onClick={flush}
          aria-disabled={saveState === 'saving' ? true : undefined}
          aria-busy={saveState === 'saving' ? true : undefined}
          aria-keyshortcuts="Control+Enter"
        >
          {saveState === 'saving' ? 'Saving…' : 'Save'}
        </button>
        <span
          className="note-save-state"
          data-save={saveState}
          role="status"
          aria-live="polite"
        >
          {statusLabel}
        </span>
      </div>

      <section className="note-preview" aria-label="Rendered note">
        <NoteMarkdown markdown={draft} onToggleCheck={toggleCheck} />
      </section>
    </aside>
  );
}
