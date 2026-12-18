import { useCallback, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { fetchDayNotes, type ListedNote } from './api';
import { noteExcerpt, noteTitle, plainNoteText } from './cadence';
import {
  SAVE_DEBOUNCE_MS,
  type NoteSessionView,
  type SaveState,
} from './noteSession';
import { formatDayKey } from './time';
import { trapTab } from './app/focusTrap';
import { Icon } from './ui/Icon';

/**
 * The right-hand day notes sidebar: every note for one calendar day, each a
 * tile that opens in the centered note modal. The drawer is a fixed overlay at
 * every width (Shell.css), so it traps Tab, closes on one Escape, and returns
 * focus to its opener.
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

/** The day key as the sidebar's header reads it, in local calendar terms. */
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

export function unreadCopy(view: NoteSessionView): string | null {
  const offline = view.load === 'unread' || view.save === 'offline';
  if (!offline) return null;
  if (!view.draftKept) {
    return 'The note cannot be reached, and this browser refused to keep a draft: what you type stays on this screen only.';
  }
  return 'The note cannot be reached. What you type is kept as a draft on this device, so a reload finds it.';
}

export type NewNoteResult = { ok: true } | { ok: false; detail: string };

export interface NoteDrawerProps {
  /** The day whose notes are listed. */
  day: string;
  onClose: () => void;
  /** Bumped when the record grows, so the list re-reads. */
  revision?: number;
  /** Open one note tile in the centered modal. */
  onOpenNote?: ((id: string, day: string) => void) | undefined;
  /** Create a note on this day and open it in the centered modal. */
  onNewNote?: ((day: string) => Promise<NewNoteResult>) | undefined;
  /** Kept out of reach while a centered note modal is above it. */
  inert?: boolean | undefined;
}

function previewOf(note: ListedNote): string {
  const text = note.title.trim()
    ? plainNoteText(note.markdown)
    : noteExcerpt(note.markdown);
  return text.length > 140 ? `${text.slice(0, 139).trimEnd()}…` : text;
}

export function NoteDrawer({
  day,
  onClose,
  revision = 0,
  onOpenNote,
  onNewNote,
  inert,
}: NoteDrawerProps) {
  const asideRef = useRef<HTMLElement | null>(null);
  const [notes, setNotes] = useState<ListedNote[] | null>(null);
  const notesRef = useRef<ListedNote[] | null>(null);
  notesRef.current = notes;
  const [status, setStatus] = useState<'loading' | 'ready' | 'unread'>('loading');
  const [reload, setReload] = useState(0);
  const [creating, setCreating] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const seqRef = useRef(0);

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
    asideRef.current?.focus({ preventScroll: true });
  }, [day]);

  useEffect(() => {
    const seq = seqRef.current + 1;
    seqRef.current = seq;
    if (notesRef.current === null) setStatus('loading');
    let active = true;
    fetchDayNotes(day)
      .then((listed) => {
        if (!active || seqRef.current !== seq) return;
        setNotes(listed);
        setStatus('ready');
      })
      .catch(() => {
        if (!active || seqRef.current !== seq) return;
        setStatus('unread');
      });
    return () => {
      active = false;
    };
  }, [day, revision, reload]);

  const close = useCallback(() => {
    onClose();
  }, [onClose]);

  const createNew = async () => {
    if (creating || onNewNote === undefined) return;
    setCreating(true);
    setActionError(null);
    try {
      const result = await onNewNote(day);
      if (!result.ok) setActionError(result.detail);
    } finally {
      setCreating(false);
    }
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === 'Tab') {
      const container = asideRef.current;
      if (container) trapTab(event, container);
    }
  };

  const loaded = notes ?? [];
  const dayLabel = formatNoteDay(day);

  return (
    <aside
      id="note-drawer"
      ref={asideRef}
      className="note-drawer motion-panel-slide"
      aria-label={`Notes for ${dayLabel}`}
      role="dialog"
      aria-modal={true}
      tabIndex={-1}
      data-overlay="true"
      data-escape-handles="true"
      inert={inert === true ? true : undefined}
      onKeyDown={onKeyDown}
    >
      <header className="note-head">
        <div className="note-head-text">
          <h2 className="note-title">
            <Icon name="notes" size={16} />
            <span>Notes</span>
          </h2>
          <p className="note-day">{dayLabel}</p>
        </div>
        <button
          type="button"
          className="note-close"
          onClick={close}
          aria-label="Close notes"
          aria-keyshortcuts="Escape"
        >
          ×
        </button>
      </header>

      <div className="note-sidebar-actions">
        <button
          type="button"
          className="note-new"
          onClick={() => void createNew()}
          disabled={creating || onNewNote === undefined}
          aria-busy={creating || undefined}
        >
          {creating ? 'Creating…' : '+ New note'}
        </button>
      </div>

      {status === 'loading' && notes === null ? (
        <p className="note-status" role="status">
          Reading the notes
        </p>
      ) : null}
      {status === 'unread' ? (
        <div className="note-sidebar-error">
          <p className="note-status note-status-warn" role="status">
            {loaded.length > 0
              ? 'The notes cannot be read here; this is the last read.'
              : 'The notes for this day cannot be read here.'}
          </p>
          <button
            type="button"
            className="cadence-pane-action"
            onClick={() => setReload((count) => count + 1)}
          >
            Try again
          </button>
        </div>
      ) : null}
      {actionError ? (
        <p className="note-status note-status-warn" role="alert">
          {actionError}
        </p>
      ) : null}

      {status === 'ready' && loaded.length === 0 ? (
        <p className="note-status">No notes for this day yet. Use + New note to start one.</p>
      ) : null}

      {loaded.length > 0 ? (
        <ol className="note-sidebar-list" aria-label={`Notes for ${dayLabel}`}>
          {loaded.map((note) => {
            const heading = note.title.trim() || noteTitle(note.markdown);
            const preview = previewOf(note);
            const time = clockTime(note.updatedAt);
            return (
              <li key={note.id}>
                <button
                  type="button"
                  className="note-tile"
                  onClick={() => onOpenNote?.(note.id, day)}
                >
                  <span className="note-tile-head">
                    <span className="note-tile-title">{heading}</span>
                    {time ? (
                      <time className="note-tile-time" dateTime={note.updatedAt}>
                        {time}
                      </time>
                    ) : null}
                  </span>
                  {preview.length > 0 ? (
                    <span className="note-tile-preview">{preview}</span>
                  ) : null}
                </button>
              </li>
            );
          })}
        </ol>
      ) : null}
    </aside>
  );
}

export { SAVE_DEBOUNCE_MS };
