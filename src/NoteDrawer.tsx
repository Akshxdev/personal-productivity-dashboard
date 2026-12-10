import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type {
  ChangeEvent,
  KeyboardEvent as ReactKeyboardEvent,
  FocusEvent as ReactFocusEvent,
} from 'react';
import { fetchNote, saveNote } from './api';
import { NoteMarkdown } from './NoteMarkdown';
import {
  NOTE_FORMATS,
  applyFormat,
  type NoteFormat,
} from './markdown';
import {
  NoteSession,
  SAVE_DEBOUNCE_MS,
  type NoteSessionView,
  type SaveState,
} from './noteSession';
import { formatDayKey } from './time';
import { useViewport } from './app/useViewport';

/**
 * The note drawer: opened beside the schedule, never in place of it (ticket 10).
 * It holds one date's note as markdown text with a small format strip above the
 * editor and the rendered view below it.
 *
 * This file is the view. The write state — the debounce, the queue, the draft
 * in localStorage, the one sentence about what happened — lives in
 * `NoteSession`, which is DOM-free and tested directly. The editor is honest
 * about the words on screen: `Saving…` while a write is in flight, `Saved` only
 * once the record has answered, `Not saved` when the text on screen is not what
 * the record holds. A tick is an edit of the text (the fix #23 owes ADR 0003)
 * and is not drawn as ticked until its own write lands.
 */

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
  if (state === 'offline') return 'Not saved · the record is unreachable';
  if (state === 'conflict') return 'Not saved · the note changed elsewhere';
  if (!note.saved) return 'Not saved · never written';
  const at = clockTime(note.at);
  return at ? `Saved · ${at}` : 'Saved';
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
 * What the drawer can promise when the record is out of reach. It promises
 * exactly as much as happened: a browser that refused a draft keeps nothing,
 * and saying "kept on this device" then would be a lie.
 */
export function unreadCopy(view: NoteSessionView): string | null {
  const offline = view.load === 'unread' || view.save === 'offline';
  if (!offline) return null;
  if (!view.draftKept) {
    return 'The note cannot be reached, and this browser refused to keep a draft: what you type stays on this screen only.';
  }
  return 'The note cannot be reached. What you type is kept as a draft on this device, so a reload finds it.';
}

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'textarea:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

/** Keep Tab inside an overlay, so the page behind it is never reached. */
function trapTab(event: ReactKeyboardEvent<HTMLElement>, container: HTMLElement): void {
  const items = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE));
  if (items.length === 0) {
    event.preventDefault();
    return;
  }
  const first = items[0];
  const last = items[items.length - 1];
  if (first === undefined || last === undefined) return;

  const active = document.activeElement;
  if (event.shiftKey) {
    if (active === first || !container.contains(active)) {
      event.preventDefault();
      last.focus({ preventScroll: true });
    }
    return;
  }
  if (active === last || !container.contains(active)) {
    event.preventDefault();
    first.focus({ preventScroll: true });
  }
}

export interface NoteDrawerProps {
  /** The date whose note is open. A month-grid cell passes its own date here. */
  day: string;
  onClose: () => void;
  /**
   * A counter the page bumps when the record grows, from this tab or another.
   * The drawer re-reads while it is clean; typing always wins over a refresh.
   */
  revision?: number;
}

export function NoteDrawer({ day, onClose, revision = 0 }: NoteDrawerProps) {
  const viewport = useViewport();
  // Below 768 px the drawer covers the page, so it is a modal dialog and Tab
  // must not reach the schedule behind it. Above that it sits beside the day
  // and leaves the page usable, so it stays a plain complementary region.
  const overlay = viewport === 'narrow';

  const session = useMemo(
    () =>
      new NoteSession({
        day,
        read: () => fetchNote(day),
        write: (text) => saveNote(day, text),
      }),
    [day],
  );

  const view = useSyncExternalStore(
    session.subscribe,
    session.getSnapshot,
    session.getSnapshot,
  );

  // Where the cursor came from, so closing puts it back. Declared before the
  // editor's own focus effect so the opener is read first.
  const openerRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body) {
      openerRef.current = active;
    }
    return () => {
      const opener = openerRef.current;
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const asideRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    void session.start();
    // Leaving, or switching dates, writes what is owed before the old note
    // stops being painted: a date switch must not drop a pending debounce.
    return () => session.close();
  }, [session]);

  // The drawer was opened by a person, so taking focus is expected; the editor
  // is the thing they came to type in. Taking it must not scroll the page
  // under the drawer: the drawer scrolls itself, the page stays where it was.
  useEffect(() => {
    textareaRef.current?.focus({ preventScroll: true });
  }, [day]);

  useEffect(() => {
    if (revision === 0) return;
    void session.refresh();
  }, [session, revision]);

  const close = useCallback(() => {
    session.close();
    onClose();
  }, [onClose, session]);

  const change = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>) => {
      session.adopt(event.target.value);
    },
    [session],
  );

  const flush = useCallback(() => session.flush(), [session]);

  // The format strip is one toolbar: a single Tab stop, arrows move within
  // it. The active button is the one the roving index names; focusing any
  // button restates the index, so mouse and keyboard agree.
  const [stripIndex, setStripIndex] = useState(0);
  const stripRef = useRef<HTMLDivElement | null>(null);

  const focusStripButton = useCallback((index: number) => {
    const buttons = stripRef.current?.querySelectorAll<HTMLButtonElement>('.format-button');
    const count = buttons?.length ?? 0;
    if (count === 0) return;
    const wrapped = ((index % count) + count) % count;
    setStripIndex(wrapped);
    buttons?.[wrapped]?.focus({ preventScroll: true });
  }, []);

  const onStripKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      let next: number | null = null;
      if (event.key === 'ArrowRight') next = stripIndex + 1;
      else if (event.key === 'ArrowLeft') next = stripIndex - 1;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = NOTE_FORMATS.length - 1;
      if (next === null) return;
      event.preventDefault();
      focusStripButton(next);
    },
    [focusStripButton, stripIndex],
  );

  const onStripFocus = useCallback((event: ReactFocusEvent<HTMLDivElement>) => {
    const buttons = Array.from(
      stripRef.current?.querySelectorAll<HTMLButtonElement>('.format-button') ?? [],
    );
    const index = buttons.indexOf(event.target as unknown as HTMLButtonElement);
    if (index >= 0) setStripIndex(index);
  }, []);

  const toggleCheck = useCallback(
    (key: string, checked: boolean) => session.tick(key, checked),
    [session],
  );

  const applyStrip = useCallback(
    (format: NoteFormat) => {
      const element = textareaRef.current;
      if (!element) return;

      const result = applyFormat(
        { text: element.value, start: element.selectionStart, end: element.selectionEnd },
        format,
      );
      session.adopt(result.text);
      element.focus({ preventScroll: true });
      // React writes the new value on the next render; select after that paint.
      requestAnimationFrame(() => {
        element.setSelectionRange(result.start, result.end);
      });
    },
    [session],
  );

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      }
      if (event.key === 'Tab' && overlay) {
        const container = asideRef.current;
        if (container) trapTab(event, container);
        return;
      }
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        flush();
      }
    },
    [close, flush, overlay],
  );

  const statusLabel = saveLabel(view.save, {
    saved: view.note?.saved ?? false,
    at: view.note?.updatedAt ?? null,
  });
  const unread = unreadCopy(view);

  return (
    <aside
      id="note-drawer"
      ref={asideRef}
      className="note-drawer"
      aria-label={`Note for ${formatNoteDay(day)}`}
      role={overlay ? 'dialog' : 'complementary'}
      aria-modal={overlay ? true : undefined}
      data-load={view.load}
      data-overlay={overlay ? 'true' : undefined}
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

      {view.load === 'loading' ? (
        <p className="note-status" role="status">
          Reading the note
        </p>
      ) : null}
      {unread ? (
        <p className="note-status note-status-warn" role="status">
          {unread}
        </p>
      ) : null}

      <div
        className="format-strip"
        role="toolbar"
        aria-label="Note formatting"
        ref={stripRef}
        onKeyDown={onStripKeyDown}
        onFocus={onStripFocus}
      >
        {NOTE_FORMATS.map((action, index) => (
          <button
            key={action.format}
            type="button"
            className="format-button"
            data-format={action.format}
            aria-label={action.label}
            title={action.label}
            tabIndex={index === stripIndex ? 0 : -1}
            onClick={() => applyStrip(action.format)}
          >
            {action.glyph}
          </button>
        ))}
      </div>

      <textarea
        ref={textareaRef}
        className="note-editor"
        value={view.text}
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
          aria-disabled={view.save === 'saving' ? true : undefined}
          aria-busy={view.save === 'saving' ? true : undefined}
          aria-keyshortcuts="Control+Enter"
        >
          {view.save === 'saving' ? 'Saving…' : 'Save'}
        </button>
        <span
          className="note-save-state"
          data-save={view.save}
          data-written={view.note?.saved === true ? 'true' : 'false'}
          role="status"
          aria-live="polite"
        >
          {statusLabel}
        </span>
      </div>

      <section className="note-preview" aria-label="Rendered note">
        <NoteMarkdown
          markdown={view.text}
          checks={view.pendingChecks}
          onToggleCheck={toggleCheck}
        />
      </section>
    </aside>
  );
}

export { SAVE_DEBOUNCE_MS };
