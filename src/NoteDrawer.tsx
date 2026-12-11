import { isEditableTarget } from './app/keyboard';
import { FieldHint } from './app/FieldHint';
import {
  useCallback,
  useEffect,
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
import { trapTab } from './app/focusTrap';
import { Icon } from './ui/Icon';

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

// The Tab trap is shared with the log drawer (app/focusTrap): both drawers
// are fixed overlays, so both trap at every width.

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

function createNoteSession(day: string): NoteSession {
  return new NoteSession({
    day,
    read: () => fetchNote(day),
    write: (text) => saveNote(day, text),
  });
}

export function NoteDrawer({ day, onClose, revision = 0 }: NoteDrawerProps) {
  // The shell fixes this drawer over the page at every width (Shell.css), so
  // it is a modal dialog at every width: Tab is trapped inside it and the
  // page behind it is unreachable while it is open.

  const [entry, setEntry] = useState<{ day: string; session: NoteSession }>(() => ({
    day,
    session: createNoteSession(day),
  }));
  if (entry.day !== day) {
    setEntry({ day, session: createNoteSession(day) });
  }
  const session = entry.session;
  const closedSessionRef = useRef<NoteSession | null>(null);

  const view = useSyncExternalStore(
    session.subscribe,
    session.getSnapshot,
    session.getSnapshot,
  );

  // Where the cursor came from, so closing puts it back. Declared before the
  // editor's own focus effect so the opener is read first.
  const openerRef = useRef<HTMLElement | null>(null);
  const openerHandleRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body) {
      openerRef.current = active;
      // An opener inside a rail sheet: the sheet closes when this drawer
      // opens (the sheet is a top-layer popover, the drawer is not), so the
      // opener is hidden or gone by the time the drawer closes. Its sheet's
      // trigger, found by the aria-controls link between them, is where
      // focus belongs then.
      const content = active.closest('[data-slot="drawer-content"]');
      if (content?.id) {
        openerHandleRef.current = document.querySelector<HTMLElement>(
          `button[aria-controls="${content.id}"]`,
        );
      }
    }
    return () => {
      // Visible means laid out and not inert: an opener inside a closed
      // sheet still has boxes (the popover keeps its layout while it
      // exits) but lives in an inert subtree, where focus() is a no-op
      // that drops the cursor on the page.
      const focusable = (el: HTMLElement | null): el is HTMLElement =>
        el?.isConnected === true &&
        el.getClientRects().length > 0 &&
        el.closest('[inert]') === null;
      const opener = openerRef.current;
      if (focusable(opener)) {
        opener.focus({ preventScroll: true });
        return;
      }
      const handle = openerHandleRef.current;
      if (focusable(handle)) {
        handle.focus({ preventScroll: true });
      }
    };
  }, []);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const asideRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (closedSessionRef.current === session) {
      // React StrictMode re-invokes effects after cleanup without remounting
      // state; replace the disposed session so reads, typing, and saves stay live.
      setEntry({ day, session: createNoteSession(day) });
      return undefined;
    }
    void session.start();
    // Leaving, or switching dates, writes what is owed before the old note
    // stops being painted: a date switch must not drop a pending debounce.
    return () => {
      closedSessionRef.current = session;
      session.close();
    };
  }, [day, session]);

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
        // Typing in the editor leaves it first (the ladder's first step,
        // taken by the shell); Escape on the drawer itself closes it.
        if (isEditableTarget(event.target as HTMLElement)) return;
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      }
      if (event.key === 'Tab') {
        const container = asideRef.current;
        if (container) trapTab(event, container);
        return;
      }
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        flush();
      }
    },
    [close, flush],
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
      className="note-drawer motion-panel-slide"
      aria-label={`Note for ${formatNoteDay(day)}`}
      role="dialog"
      aria-modal={true}
      tabIndex={-1}
      data-load={view.load}
      data-overlay="true"
      onKeyDown={onKeyDown}
    >
      <header className="note-head">
        <div className="note-head-text">
          <h2 className="note-title"><Icon name="notes" size={16} /><span>Note</span></h2>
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

      <div className="note-editor-field">
        <textarea
          ref={textareaRef}
          className="note-editor"
          value={view.text}
          onChange={change}
          onBlur={flush}
          aria-label="Note text, in markdown"
          aria-describedby="note-keys"
          placeholder="Write the day…"
          spellCheck
        />
        <FieldHint id="note-keys">
          Ctrl+Enter saves. Esc leaves the editor; Esc again closes the note.
        </FieldHint>
      </div>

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
