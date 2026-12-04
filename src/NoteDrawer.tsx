import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChangeEvent, KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  DayRequestError,
  fetchNote,
  saveNote,
  setNoteCheck,
  type DayNote,
} from './api';
import { NoteMarkdown } from './NoteMarkdown';
import { NOTE_FORMATS, applyFormat, type NoteFormat } from './markdown';

/**
 * The note drawer: opened beside the schedule, never in place of it (ticket 10).
 * It holds one date's note as markdown text with a small format strip above the
 * editor and the rendered view below it. Ticks are stored separately from the
 * text (ADR 0003), so editing the text does not drop a box.
 */

type LoadState = 'loading' | 'ready' | 'offline';
type SaveState = 'clean' | 'dirty' | 'saving' | 'refused' | 'offline';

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

/** The day key as the header reads it, in local calendar terms. */
export function formatNoteDay(day: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return day;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return new Intl.DateTimeFormat('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  }).format(date);
}

function clockTime(iso: string | null): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  const date = new Date(parsed);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function withCheck(
  checks: Readonly<Record<string, boolean>>,
  key: string,
  checked: boolean,
): Record<string, boolean> {
  const next: Record<string, boolean> = { ...checks };
  if (checked) next[key] = true;
  else delete next[key];
  return next;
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
  const [checks, setChecks] = useState<Record<string, boolean>>({});
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  // The last rendered values, read by callbacks that run after an await.
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const noteRef = useRef<DayNote | null>(note);
  noteRef.current = note;
  const checksRef = useRef(checks);
  checksRef.current = checks;
  const savingRef = useRef(false);

  // A new day is a new note: nothing from the previous one carries over.
  useEffect(() => {
    let active = true;
    setLoad('loading');
    setSaveState('clean');
    setNote(null);
    setDraft('');
    setChecks({});

    fetchNote(day)
      .then((payload) => {
        if (!active) return;
        setNote(payload);
        setDraft(payload.markdown);
        setChecks(payload.checks);
        setLoad('ready');
        setSaveState('clean');
      })
      .catch(() => {
        if (!active) return;
        // The page still opens. The editor stays usable, and a failed save
        // says so instead of pretending the note reached disk.
        setLoad('offline');
        setSaveState('offline');
      });

    return () => {
      active = false;
    };
  }, [day]);

  // The drawer was opened by a person, so taking focus is expected; the editor
  // is the thing they came to type in.
  useEffect(() => {
    textareaRef.current?.focus();
  }, [day]);

  /** Write the draft and adopt the service's answer. Null when it did not land. */
  const persist = useCallback(async (): Promise<DayNote | null> => {
    if (savingRef.current) return null;
    setSaveState('saving');
    savingRef.current = true;
    try {
      const saved = await saveNote(day, draftRef.current);
      setNote(saved);
      setChecks(saved.checks);
      setLoad('ready');
      setSaveState(draftRef.current === saved.markdown ? 'clean' : 'dirty');
      return saved;
    } catch (error) {
      setSaveState(isRefused(error) ? 'refused' : 'offline');
      return null;
    } finally {
      savingRef.current = false;
    }
  }, [day]);

  const close = useCallback(() => {
    // Leaving with a dirty draft writes it on the way out. A failure cannot be
    // reported on a drawer that is gone, so the page's status mark carries the
    // last confirmed state instead of a misleading "saved".
    if (draftRef.current !== (noteRef.current?.markdown ?? null)) void persist();
    onClose();
  }, [onClose, persist]);

  const change = useCallback((event: ChangeEvent<HTMLTextAreaElement>) => {
    const value = event.target.value;
    setDraft(value);
    setSaveState(value === (noteRef.current?.markdown ?? null) ? 'clean' : 'dirty');
  }, []);

  const applyStrip = useCallback((format: NoteFormat) => {
    const element = textareaRef.current;
    if (!element) return;

    const result = applyFormat(
      { text: element.value, start: element.selectionStart, end: element.selectionEnd },
      format,
    );
    setDraft(result.text);
    setSaveState(result.text === (noteRef.current?.markdown ?? null) ? 'clean' : 'dirty');
    element.focus();
    // React writes the new value on the next render; select after that paint.
    requestAnimationFrame(() => {
      element.setSelectionRange(result.start, result.end);
    });
  }, []);

  const toggleCheck = useCallback(
    (key: string, checked: boolean) => {
      void (async () => {
        // A tick is stored against saved text, so a dirty draft is written
        // first. The tick then belongs to the line the saved note contains.
        const unsaved = draftRef.current !== (noteRef.current?.markdown ?? null);
        if (unsaved || !noteRef.current?.saved) {
          if (savingRef.current) return;
          const saved = await persist();
          if (!saved) return;
        }

        const previous = checksRef.current;
        setChecks(withCheck(previous, key, checked));
        try {
          const written = await setNoteCheck(day, key, checked);
          setNote(written);
          setChecks(written.checks);
          setSaveState('clean');
        } catch (error) {
          // The box goes back to where it was; the drawer marks the failure.
          setChecks(previous);
          setSaveState(isRefused(error) ? 'refused' : 'offline');
        }
      })();
    },
    [day, persist],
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
        void persist();
      }
    },
    [close, persist],
  );

  const savedAt = clockTime(note?.updatedAt ?? null);
  const statusLabel =
    saveState === 'dirty'
      ? 'not saved yet'
      : saveState === 'saving'
        ? 'saving…'
        : saveState === 'refused'
          ? 'change refused'
          : saveState === 'offline'
            ? load === 'offline' && note === null
              ? 'service unreachable · note not read'
              : 'not saved · service unreachable'
            : note === null || !note.saved
              ? 'never written'
              : savedAt
                ? `saved ${savedAt}`
                : 'saved';

  const dirty = draft !== (note?.markdown ?? '');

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
          Service unreachable. You can type, but nothing saves until it returns.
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
        aria-label="Note text, in markdown"
        placeholder="Write the day…"
        spellCheck
      />

      <div className="note-foot">
        <button
          type="button"
          className="note-save"
          onClick={() => void persist()}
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
        {dirty && saveState !== 'saving' ? (
          <span className="note-dirty" aria-hidden="true">
            edited
          </span>
        ) : null}
      </div>

      <section className="note-preview" aria-label="Rendered note">
        <NoteMarkdown
          markdown={draft}
          checks={checks}
          onToggleCheck={toggleCheck}
        />
      </section>
    </aside>
  );
}
