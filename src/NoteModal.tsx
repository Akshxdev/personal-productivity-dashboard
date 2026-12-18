import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type {
  ChangeEvent,
  FocusEvent as ReactFocusEvent,
  FormEvent,
  KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  DayRequestError,
  deleteNoteById,
  fetchNoteById,
  saveNoteById,
} from './api';
import { NoteMarkdown } from './NoteMarkdown';
import { NOTE_FORMATS, applyFormat, type NoteFormat } from './markdown';
import { NoteSession, type NoteSessionView } from './noteSession';
import { formatNoteDay, saveLabel, unreadCopy } from './NoteDrawer';
import { trapTab } from './app/focusTrap';
import { Icon } from './ui/Icon';

/**
 * The centered note modal: one note's title, Markdown body, format strip,
 * rendered preview with clickable checkboxes, honest save state and delete
 * with inline confirmation. It is the only editor for an individual note item
 * (ADR 0009), opened from a Cadence note card or from the day notes sidebar.
 */

export interface NoteModalProps {
  /** The note item's stable id. */
  id: string;
  /** The day the note belongs to when the item has not answered yet. */
  day?: string | undefined;
  /** Bumped when the record grows; a clean session refreshes. */
  revision?: number;
  onClose: () => void;
  /** Bumped after a committed save or delete so lists re-read. */
  onChanged?: (() => void) | undefined;
}

function createItemSession(
  id: string,
  onChangedRef: { current: (() => void) | undefined },
  latestBaseRef: { current: string | null },
): NoteSession {
  return new NoteSession({
    day: `note-${id}`,
    withTitle: true,
    read: async () => {
      const item = await fetchNoteById(id);
      latestBaseRef.current = item.updatedAt;
      return item;
    },
    write: async (markdown, title) => {
      const saved = await saveNoteById(id, {
        markdown,
        title: title ?? '',
        baseUpdatedAt: latestBaseRef.current,
      });
      latestBaseRef.current = saved.updatedAt;
      onChangedRef.current?.();
      return saved;
    },
  });
}

export function NoteModal({
  id,
  day,
  revision = 0,
  onClose,
  onChanged,
}: NoteModalProps) {
  const onChangedRef = useRef<(() => void) | undefined>(onChanged);
  onChangedRef.current = onChanged;
  const latestBaseRef = useRef<string | null>(null);
  const [entry, setEntry] = useState<{ id: string; session: NoteSession }>(() => ({
    id,
    session: createItemSession(id, onChangedRef, latestBaseRef),
  }));
  if (entry.id !== id) {
    setEntry({ id, session: createItemSession(id, onChangedRef, latestBaseRef) });
  }
  const session = entry.session;
  const closedSessionRef = useRef<NoteSession | null>(null);
  const view: NoteSessionView = useSyncExternalStore(
    session.subscribe,
    session.getSnapshot,
    session.getSnapshot,
  );

  const dialogRef = useRef<HTMLElement | null>(null);
  const titleRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const openerHandleRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body) {
      openerRef.current = active;
      const content = active.closest('[data-slot="drawer-content"]');
      if (content?.id) {
        openerHandleRef.current = document.querySelector<HTMLElement>(
          `button[aria-controls="${content.id}"]`,
        );
      }
    }
    return () => {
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

  useEffect(() => {
    if (closedSessionRef.current === session) {
      setEntry({ id, session: createItemSession(id, onChangedRef, latestBaseRef) });
      return undefined;
    }
    void session.start();
    return () => {
      closedSessionRef.current = session;
      session.close();
    };
  }, [id, session]);

  useEffect(() => {
    titleRef.current?.focus({ preventScroll: true });
  }, [id]);

  useEffect(() => {
    if (revision === 0) return;
    void session.refresh();
  }, [session, revision]);

  const close = useCallback(() => {
    session.flush();
    onClose();
  }, [onClose, session]);

  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deleteButtonRef = useRef<HTMLButtonElement | null>(null);
  const confirmButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (confirmDelete) confirmButtonRef.current?.focus({ preventScroll: true });
  }, [confirmDelete]);

  const cancelDelete = () => {
    setConfirmDelete(false);
    setDeleteError(null);
    requestAnimationFrame(() => deleteButtonRef.current?.focus({ preventScroll: true }));
  };

  const confirmDeleteNow = async () => {
    if (deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await deleteNoteById(id);
      session.dispose();
      onChangedRef.current?.();
      onClose();
    } catch (error) {
      setDeleteError(
        error instanceof DayRequestError && error.detail
          ? error.detail
          : 'The note was not deleted.',
      );
      setDeleting(false);
    }
  };

  const changeBody = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>) => {
      session.adopt(event.target.value);
    },
    [session],
  );

  const flush = useCallback(() => session.flush(), [session]);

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
      requestAnimationFrame(() => {
        element.setSelectionRange(result.start, result.end);
      });
    },
    [session],
  );

  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (confirmDelete) {
        cancelDelete();
        return;
      }
      close();
      return;
    }
    if (event.key === 'Tab') {
      const container = dialogRef.current;
      if (container) trapTab(event, container);
      return;
    }
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      flush();
    }
  };

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    flush();
  };

  const dateKey = view.note?.date ?? day ?? '';
  const dayLabel = dateKey ? formatNoteDay(dateKey) : '';
  const statusLabel = saveLabel(view.save, {
    saved: view.note?.saved ?? false,
    at: view.note?.updatedAt ?? null,
  });
  const unread = unreadCopy(view);

  return (
    <section
      id="note-modal"
      ref={dialogRef}
      className="note-modal"
      role="dialog"
      aria-modal={true}
      aria-labelledby="note-modal-title"
      tabIndex={-1}
      data-load={view.load}
      data-escape-handles="true"
      onKeyDown={onKeyDown}
    >
      <header className="note-head note-modal-head">
        <div className="note-head-text">
          <h2 className="note-title" id="note-modal-title">
            <Icon name="notes" size={16} />
            <span>Note</span>
          </h2>
          {dayLabel.length > 0 ? <p className="note-day">{dayLabel}</p> : null}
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

      <form className="note-modal-form" onSubmit={onSubmit}>
        <div className="note-title-field">
          <label className="visually-hidden" htmlFor="note-modal-title-input">
            Note title
          </label>
          <input
            id="note-modal-title-input"
            ref={titleRef}
            className="note-title-input"
            value={view.title}
            onChange={(event) => session.adoptTitle(event.target.value)}
            placeholder="Title (optional)"
            autoComplete="off"
          />
        </div>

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
            onChange={changeBody}
            onBlur={flush}
            aria-label="Note text, in markdown"
            aria-describedby="note-modal-keys"
            placeholder="Write the note…"
            spellCheck
          />
          <p className="keyboard-hint" id="note-modal-keys">
            Ctrl+Enter saves. Esc saves and closes the note.
          </p>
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
          <div className="note-delete-area">
            {confirmDelete ? (
              <div
                className="note-delete-confirm"
                role="group"
                aria-label="Confirm note deletion"
              >
                <span className="note-delete-ask">Delete this note?</span>
                <button
                  type="button"
                  ref={confirmButtonRef}
                  className="note-delete note-delete-confirm-btn"
                  autoFocus
                  onClick={() => void confirmDeleteNow()}
                  disabled={deleting}
                >
                  {deleting ? 'Deleting…' : 'Confirm delete'}
                </button>
                <button
                  type="button"
                  className="note-delete"
                  onClick={cancelDelete}
                  disabled={deleting}
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                ref={deleteButtonRef}
                className="note-delete"
                onClick={() => {
                  setConfirmDelete(true);
                  setDeleteError(null);
                }}
              >
                Delete note
              </button>
            )}
          </div>
        </div>
        {deleteError ? (
          <p className="note-status note-status-warn" role="alert">
            {deleteError}
          </p>
        ) : null}
      </form>

      <section className="note-preview" aria-label="Rendered note">
        <NoteMarkdown
          markdown={view.text}
          checks={view.pendingChecks}
          onToggleCheck={toggleCheck}
        />
      </section>
    </section>
  );
}


