import { useEffect, useRef, useState } from 'react';
import { FieldHint } from './app/FieldHint';
import { leaveEditableTarget } from './app/keyboard';
import type {
  FormEvent,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
  Ref,
} from 'react';
import { createPortal } from 'react-dom';
import { bindDrag, dragThreshold } from '@ui-sdk/core';
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@ui-sdk/react/dialog';
import {
  MAX_BACKLOG_NOTE_LENGTH,
  MAX_DROP_REASON_LENGTH,
  ageDays,
  validateDropReason,
} from '../service/backlog.mjs';
import { GRID_MINUTES, validateRange } from '../service/blocks.mjs';
import { addDays } from '../service/day.mjs';
import type { BacklogItem } from './api';
import {
  backlogDropSlot,
  backlogSummaryLabel,
  formatAge,
  type BacklogWriteResult,
} from './backlog';
import {
  adoptNote,
  createNoteWriter,
  type NoteWriteOptions,
  type NoteWriter,
} from './backlogNote';
import { formatDayMinutes, minutesFromClock } from './time';
import { Icon } from './ui/Icon';

/**
 * The backlog is one queue, pinned bottom-left. Collapsed it is one compact
 * line: the word Backlog, the open count and the age of the oldest item.
 * Expanded it lists what is waiting, the cause that put it there, its planned
 * window, one line of note, and the three ways out: Schedule, Defer and
 * Dismiss. Every state is written: reading, empty (an achievement, not an
 * error), offline with and without a cache, an unreadable answer, a refused
 * change and full.
 *
 * The panel never names a cause and never writes an optimistic row: it shows
 * what the service recorded, so a refused verb leaves the item where it was.
 * Every rule it checks is the rule the service checks — imported from the
 * module that owns it — so the field and the record cannot disagree about what
 * "a quarter hour", "a reason" or "how long a note may be" means.
 */

export type BacklogFeedStatus =
  | 'loading'
  | 'ok'
  | 'offline'
  | 'bad-answer'
  | 'rejected'
  | 'not-cached';

const STATUS_MARK: Record<Exclude<BacklogFeedStatus, 'ok'>, string> = {
  loading: 'reading the backlog…',
  offline: 'offline · showing the last read',
  'bad-answer': 'bad answer · showing the last read',
  rejected: 'change refused',
  'not-cached': 'not cached · storage full',
};

/**
 * A dismissed item needs a reason. The service owns the sentence: the panel
 * shows its detail rather than keeping a second copy that could drift.
 */
export function dismissReasonError(reason: string): string | null {
  const checked = validateDropReason(reason);
  return checked.ok ? null : checked.detail;
}

/**
 * A scheduled block must fit the day, on the grid, with a real length.
 * `validateRange` is the service's own rule and its own sentence: the panel
 * does not keep a second copy of the grid check or of the midnight check, so
 * the field and the record cannot disagree about either.
 */
export function scheduleStartError(
  value: string,
  durationMinutes: number,
): string | null {
  const startMin = minutesFromClock(value);
  if (startMin === null) return 'Pick a start time.';
  const range = validateRange(startMin, startMin + durationMinutes);
  return range.ok ? null : range.detail;
}

/**
 * Defer moves an item out of today and onto the next day, where the service
 * puts it in the first free slot. The record keeps its note.
 */
export function deferTargetDay(today: string): string {
  return addDays(today, 1);
}

/** Arrow navigation wraps at both ends, so the queue is a loop. */
export function nextRowIndex(index: number, count: number, step: 1 | -1): number {
  if (count <= 0) return -1;
  return (index + step + count) % count;
}

/**
 * The one flush that cannot wait for React: a tab that is closing. It
 * writes with `keepalive` so the request outlives the page, and a failure
 * is reported through `onFailure` instead of being swallowed — the note
 * row shows it the way any other failed save is shown.
 */
export async function flushNoteOnPageHide(args: {
  id: string;
  draft: string;
  saved: string;
  save: (
    id: string,
    note: string,
    options: { keepalive: true },
  ) => Promise<BacklogWriteResult>;
  onFailure: (detail: string) => void;
}): Promise<boolean> {
  const next = args.draft.trim();
  if (next === args.saved) return true;
  try {
    const result = await args.save(args.id, next, { keepalive: true });
    if (!result.ok) {
      args.onFailure(result.detail);
      return false;
    }
    return true;
  } catch {
    args.onFailure('The note was not saved. The record did not answer.');
    return false;
  }
}

const MAX_RAIL_BACKLOG = 5;

const SHORT_DAY = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
});

function humanDayLabel(dayKey: string, today: string): string {
  if (dayKey === today) return 'Today';
  if (dayKey === addDays(today, -1)) return 'Yesterday';
  if (dayKey === addDays(today, 1)) return 'Tomorrow';
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayKey);
  if (!match) return dayKey;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12);
  return Number.isNaN(date.getTime()) ? dayKey : SHORT_DAY.format(date);
}

export interface BacklogPanelProps {
  /** `null` means nothing has been read and nothing was cached. */
  items: readonly BacklogItem[] | null;
  status: BacklogFeedStatus;
  /** Ticks with the clock, so the ages stay honest. */
  now: Date;
  /** The day the schedule form starts on. */
  today: string;
  open: boolean;
  /** A block is being dragged over the backlog; the panel is the drop target. */
  dropActive?: boolean;
  onToggle: () => void;
  onNote: (
    id: string,
    note: string,
    options?: NoteWriteOptions,
  ) => Promise<BacklogWriteResult>;
  /**
   * Schedule an item onto a day and a start. Without `startMin` the service
   * picks the first free slot on that day.
   */
  onReschedule: (
    id: string,
    day: string,
    startMin?: number,
  ) => Promise<BacklogWriteResult>;
  onDrop: (id: string, reason: string) => Promise<BacklogWriteResult>;
  onRetry: () => void;
  /** The item whose note an interruption just opened, if any. */
  focusNoteId?: string | null;
  /** Called once the note has taken focus, so the request is not replayed. */
  onNoteFocused?: () => void;
  /** Compact Stitch rail mode: 1-line scannable rows that expand inline controls on click. */
  compact?: boolean;
  /** Suppress per-panel offline/bad-answer marks when unified in the shell header. */
  hideOfflineMark?: boolean;
}

export function BacklogPanel({
  items,
  status,
  now,
  today,
  open,
  dropActive = false,
  onToggle,
  onNote,
  onReschedule,
  onDrop,
  onRetry,
  focusNoteId = null,
  onNoteFocused,
  compact = false,
  hideOfflineMark = false,
}: BacklogPanelProps) {
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const hideRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  const wasOpen = useRef(open);
  const [modalMode, setModalMode] = useState<'closed' | 'list' | 'detail'>(
    focusNoteId ? 'detail' : 'closed',
  );
  const [detailId, setDetailId] = useState<string | null>(focusNoteId);
  const [cameFromList, setCameFromList] = useState(false);

  useEffect(() => {
    if (focusNoteId) {
      setDetailId(focusNoteId);
      setCameFromList(false);
      setModalMode('detail');
    }
  }, [focusNoteId]);

  // Opening and closing are keyboard actions too: the focus follows the
  // disclosure instead of being lost when the collapsed button unmounts. An
  // interruption's note takes focus itself when it is the reason the panel
  // opened, so the first row does not steal it.
  useEffect(() => {
    if (wasOpen.current === open) return;
    wasOpen.current = open;
    if (!open) {
      toggleRef.current?.focus();
      return;
    }
    if (focusNoteId) return;
    const firstRow = panelRef.current?.querySelector<HTMLElement>('[data-backlog-row]');
    (firstRow ?? hideRef.current)?.focus();
  }, [focusNoteId, open]);

  const summary = items ? backlogSummaryLabel(items, now) : null;
  // With nothing read and nothing cached the pill must not claim it is still
  // reading forever; it says what it knows. An empty queue is a clear queue,
  // not a missing age.
  const suppressOffline =
    hideOfflineMark &&
    (status === 'offline' || status === 'bad-answer');

  const figure =
    summary === null
      ? status === 'loading'
        ? 'reading…'
        : suppressOffline
          ? '—'
          : 'not read'
      : summary === 'empty'
        ? '0 · clear'
        : summary;
  const openItems = items ? items.filter((item) => item.status === 'open') : null;

  const mark =
    suppressOffline || status === 'ok' || (status === 'loading' && items === null)
      ? null
      : items === null && (status === 'offline' || status === 'bad-answer')
        ? status === 'offline'
          ? 'offline · nothing cached'
          : 'bad answer · nothing cached'
        : STATUS_MARK[status];

  const settled = () => {
    // The row that held focus has left the open queue; put focus back on the
    // panel so the next Tab starts somewhere real.
    panelRef.current?.focus();
  };

  const onListKeyDown = (event: ReactKeyboardEvent<HTMLUListElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    // A text field keeps its own arrow keys.
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return;

    const row = target.closest<HTMLElement>('[data-backlog-row]');
    if (!row) return;

    const rows = Array.from(
      listRef.current?.querySelectorAll<HTMLElement>('[data-backlog-row]') ?? [],
    );
    const index = rows.indexOf(row);
    if (index === -1) return;

    const direction = event.key === 'ArrowDown' ? 1 : -1;
    const next = rows[nextRowIndex(index, rows.length, direction)];
    if (!next) return;
    // The row is a group, not a widget: move focus to its first real control.
    const control = next.querySelector<HTMLElement>(
      'input:not([disabled]), button:not([disabled]), [tabindex]:not([tabindex="-1"])',
    );
    if (!control) return;
    event.preventDefault();
    control.focus();
  };

  const onSectionKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    // A collapsed panel has nothing to cancel: Escape must not open it, and on
    // a narrow screen the key belongs to the drawer that holds the panel.
    if (!open) return;
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    if (compact) {
      if (modalMode !== 'closed') {
        event.preventDefault();
        event.stopPropagation();
        setModalMode('closed');
        setDetailId(null);
        setCameFromList(false);
      }
      return;
    }
    // The note and the reason call preventDefault while they are being
    // edited, so Escape there cancels the edit; everywhere else it closes.
    event.preventDefault();
    event.stopPropagation();
    onToggle();
  };

  return (
    <section
      className={compact ? 'backlog backlog-compact' : 'backlog'}
      ref={panelRef}
      tabIndex={-1}
      aria-label={open ? undefined : 'Backlog'}
      aria-labelledby={open ? 'backlog-heading' : undefined}
      data-open={open ? 'true' : 'false'}
      data-block-drop="backlog"
      data-drop-active={dropActive ? 'true' : undefined}
      onKeyDown={onSectionKeyDown}
    >
      {dropActive ? (
        <p className="backlog-drop-hint" role="status">
          Release to send the block to the backlog.
        </p>
      ) : null}
      {open ? (
        <div className="backlog-panel" id="backlog-panel">
          <header className="backlog-head">
            <h2 id="backlog-heading" className={compact ? 'backlog-heading backlog-kicker' : 'backlog-heading'}>
              {!compact ? <Icon name="backlog" size={16} /> : null}
              <span>Backlog</span>
            </h2>
            <span className="backlog-count mono">
              {compact && openItems ? String(openItems.length) : figure}
            </span>
            {!compact ? (
              <button
                type="button"
                ref={hideRef}
                className="backlog-hide"
                aria-expanded="true"
                aria-controls="backlog-panel"
                aria-keyshortcuts="b"
                title="Hide backlog (b)"
                onClick={onToggle}
              >
                Hide
              </button>
            ) : null}
          </header>

          {mark ? (
            <p className="panel-mark" role="status">
              <span className="status-dot" aria-hidden="true" />
              {mark}
            </p>
          ) : null}

          {!suppressOffline && (status === 'offline' || status === 'bad-answer') ? (
            <button type="button" className="panel-button" onClick={onRetry}>
              Try again
            </button>
          ) : null}

          {compact ? (
            (() => {
              const allItems = openItems ?? [];
              const visibleItems = allItems.slice(0, MAX_RAIL_BACKLOG);
              const hasOverflow = allItems.length > MAX_RAIL_BACKLOG;
              const activeItem =
                modalMode === 'detail' && detailId
                  ? allItems.find((candidate) => candidate.id === detailId) ?? null
                  : null;
              return (
                <>
                  {items === null ? (
                    <p className="backlog-empty">
                      {suppressOffline
                        ? 'Unavailable while offline.'
                        : status === 'offline'
                          ? 'Offline · nothing cached.'
                          : status === 'bad-answer'
                            ? 'Unreadable answer.'
                            : 'Reading…'}
                    </p>
                  ) : allItems.length === 0 ? (
                    <div className="backlog-empty-card" role="status">
                      <p className="backlog-empty-title">All clear</p>
                      <p className="backlog-empty-sub">Drag any timeline block here to park it for later.</p>
                    </div>
                  ) : (
                    <>
                      <ul className="backlog-list" ref={listRef} onKeyDown={onListKeyDown}>
                        {visibleItems.map((item) => (
                          <li key={item.id}>
                            <BacklogRow
                              item={item}
                              now={now}
                              today={today}
                              onNote={onNote}
                              onReschedule={onReschedule}
                              onDrop={onDrop}
                              onSettled={settled}
                              focusNote={focusNoteId === item.id}
                              onNoteFocused={onNoteFocused}
                              compact
                              expanded={false}
                              onToggleExpand={() => {
                                setCameFromList(false);
                                setDetailId(item.id);
                                setModalMode('detail');
                              }}
                            />
                          </li>
                        ))}
                      </ul>
                      {hasOverflow ? (
                        <div className="backlog-compact-foot">
                          <button
                            type="button"
                            className="backlog-all-toggle motion-press"
                            onClick={() => {
                              setCameFromList(false);
                              setDetailId(null);
                              setModalMode('list');
                            }}
                          >
                            View all ({allItems.length})
                          </button>
                        </div>
                      ) : null}
                    </>
                  )}

                  <Dialog
                    open={modalMode === 'list' || activeItem !== null}
                    onOpenChange={(next) => {
                      if (!next) {
                        setModalMode('closed');
                        setDetailId(null);
                        setCameFromList(false);
                      }
                    }}
                  >
                    <DialogBackdrop className="habits-dialog-backdrop" />
                    {modalMode === 'detail' && activeItem ? (
                      <DialogContent className="habits-dialog backlog-detail-dialog">
                        <div className="habits-dialog-head">
                          {cameFromList ? (
                            <button
                              type="button"
                              className="habits-dialog-back motion-press"
                              onClick={() => {
                                setDetailId(null);
                                setModalMode('list');
                              }}
                            >
                              ← All ({allItems.length})
                            </button>
                          ) : null}
                          <DialogTitle className="habits-dialog-title">
                            {activeItem.title}
                          </DialogTitle>
                          <span
                            className="backlog-detail-cause mono"
                            data-cause={activeItem.cause}
                          >
                            {activeItem.cause}
                          </span>
                          <DialogClose className="habits-dialog-close" aria-label="Close">
                            ×
                          </DialogClose>
                        </div>
                        <DialogDescription className="habits-dialog-desc backlog-detail-when">
                          From {humanDayLabel(activeItem.day, today)} ·{' '}
                          <span className="mono">
                            {formatDayMinutes(activeItem.startMin)}–{formatDayMinutes(activeItem.endMin)}
                          </span>{' '}
                          · waiting {formatAge(ageDays(activeItem.enteredAt, now))}
                        </DialogDescription>
                        <BacklogRow
                          item={activeItem}
                          now={now}
                          today={today}
                          onNote={onNote}
                          onReschedule={onReschedule}
                          onDrop={onDrop}
                          onSettled={() => {
                            settled();
                            setModalMode('closed');
                            setDetailId(null);
                            setCameFromList(false);
                          }}
                          focusNote={focusNoteId === activeItem.id}
                          onNoteFocused={onNoteFocused}
                          compact={false}
                          detailModal
                          expanded
                          onToggleExpand={() => undefined}
                        />
                      </DialogContent>
                    ) : modalMode === 'list' ? (
                      <DialogContent className="habits-dialog backlog-all-dialog">
                        <div className="habits-dialog-head">
                          <DialogTitle className="habits-dialog-title">
                            Backlog ({allItems.length})
                          </DialogTitle>
                          <DialogClose className="habits-dialog-close" aria-label="Close">
                            ×
                          </DialogClose>
                        </div>
                        <DialogDescription className="habits-dialog-desc">
                          Click an item to schedule, annotate, defer, or dismiss it.
                        </DialogDescription>
                        <div className="habits-modal-list">
                          {allItems.length === 0 ? (
                            <p className="backlog-empty">Queue clear.</p>
                          ) : (
                            <ul className="backlog-list" ref={listRef} onKeyDown={onListKeyDown}>
                              {allItems.map((item) => (
                                <li key={item.id}>
                                  <BacklogRow
                                    item={item}
                                    now={now}
                                    today={today}
                                    onNote={onNote}
                                    onReschedule={onReschedule}
                                    onDrop={onDrop}
                                    onSettled={settled}
                                    focusNote={focusNoteId === item.id}
                                    onNoteFocused={onNoteFocused}
                                    compact
                                    hideDragGrip
                                    expanded={false}
                                    onToggleExpand={() => {
                                      setCameFromList(true);
                                      setDetailId(item.id);
                                      setModalMode('detail');
                                    }}
                                  />
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      </DialogContent>
                    ) : null}
                  </Dialog>
                </>
              );
            })()
          ) : items === null ? (
            <p className="backlog-empty">
              {status === 'offline'
                ? 'The record is not answering and nothing is cached. The queue will appear when it does.'
                : status === 'bad-answer'
                  ? 'The record answered with something unreadable. The queue will appear after a good read.'
                  : 'Reading the backlog…'}
            </p>
          ) : openItems && openItems.length === 0 ? (
            <p className="backlog-empty backlog-empty-clear" role="status">
              <span className="backlog-empty-title">Queue clear.</span>{' '}
              Nothing is waiting — everything that slipped has been scheduled,
              deferred or dismissed.
            </p>
          ) : (
            <ul className="backlog-list" ref={listRef} onKeyDown={onListKeyDown}>
              {(openItems ?? []).map((item) => (
                <li key={item.id}>
                  <BacklogRow
                    item={item}
                    now={now}
                    today={today}
                    onNote={onNote}
                    onReschedule={onReschedule}
                    onDrop={onDrop}
                    onSettled={settled}
                    focusNote={focusNoteId === item.id}
                    onNoteFocused={onNoteFocused}
                    compact={false}
                    expanded
                    onToggleExpand={() => undefined}
                  />
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        <button
          type="button"
          ref={toggleRef}
          className="backlog-toggle"
          aria-expanded="false"
          aria-keyshortcuts="b"
          title="Backlog (b)"
          onClick={onToggle}
        >
          <Icon name="backlog" size={16} />
          <span className="backlog-toggle-word">Backlog</span>{' '}
          <span className="backlog-count mono">{figure}</span>
          <Icon name="chevron" size={16} className="backlog-toggle-chevron" />
        </button>
      )}
    </section>
  );
}

export interface BacklogNoteFieldProps {
  id: string;
  label?: string;
  placeholder?: string;
  /** What the person has typed. */
  draft: string;
  /** True when the draft is already what the record holds. */
  saved: boolean;
  busy: boolean;
  error: string | null;
  /** The record's note when it changed under an edited draft. */
  conflict: string | null;
  maxLength: number;
  inputRef?: Ref<HTMLInputElement>;
  onChange: (value: string) => void;
  onBlur: () => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  /** Take the record's note and drop the kept draft. */
  onUseSaved: () => void;
}

/**
 * One note field, with every state it can be in written out: saved, unsaved,
 * saving, refused, and the conflict where the record changed the note under a
 * draft the person edited. It is a component of its own so the static suite
 * can render the unsaved and conflict states, which a first paint of the panel
 * never reaches.
 */
export function BacklogNoteField({
  id,
  label = 'Why it is here',
  placeholder = 'Optional note',
  draft,
  saved,
  busy,
  error,
  conflict,
  maxLength,
  inputRef,
  onChange,
  onBlur,
  onKeyDown,
  onUseSaved,
}: BacklogNoteFieldProps) {
  const errorId = `${id}-error`;
  return (
    <div className="backlog-note">
      <label className="backlog-note-label" htmlFor={id}>
        {label}
      </label>
      <input
        id={id}
        ref={inputRef}
        className="idea-input backlog-note-input"
        data-escape-handles="true"
        value={draft}
        maxLength={maxLength}
        placeholder={placeholder}
        autoComplete="off"
        aria-busy={busy ? true : undefined}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-keys ${errorId}` : `${id}-keys`}
        readOnly={busy}
        onChange={(event) => onChange(event.target.value)}
        onBlur={onBlur}
        onKeyDown={onKeyDown}
      />
      <FieldHint id={`${id}-keys`}>
        Enter saves the note. Esc cancels it and leaves.
      </FieldHint>
      <span className="backlog-note-state mono" role="status">
        {busy ? 'saving…' : saved ? '' : 'unsaved'}
      </span>
      {conflict !== null ? (
        <p className="backlog-note-conflict" role="status">
          The record changed this note. Your draft is kept.{' '}
          <button type="button" className="panel-link" onClick={onUseSaved}>
            Use the saved note
          </button>
        </p>
      ) : null}
      {error ? (
        <p className="idea-error" id={errorId} role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** The verb in flight, so the row can say it and refuse a second write. */
type Verb = 'schedule' | 'defer' | 'dismiss';

/** Which field an error belongs to, so `aria-invalid` can point at it. */
interface VerbError {
  readonly field: 'start' | 'reason' | null;
  readonly detail: string;
}

function BacklogRow({
  item,
  now,
  today,
  onNote,
  onReschedule,
  onDrop,
  onSettled,
  focusNote,
  onNoteFocused,
  compact,
  expanded,
  onToggleExpand,
  detailModal = false,
  hideDragGrip = false,
}: {
  item: BacklogItem;
  now: Date;
  today: string;
  onNote: (
    id: string,
    note: string,
    options?: NoteWriteOptions,
  ) => Promise<BacklogWriteResult>;
  onReschedule: (
    id: string,
    day: string,
    startMin?: number,
  ) => Promise<BacklogWriteResult>;
  onDrop: (id: string, reason: string) => Promise<BacklogWriteResult>;
  onSettled: () => void;
  focusNote: boolean;
  onNoteFocused: (() => void) | undefined;
  compact: boolean;
  expanded: boolean;
  onToggleExpand: () => void;
  detailModal?: boolean;
  hideDragGrip?: boolean;
}) {
  const [noteDraft, setNoteDraft] = useState(item.note);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [noteConflict, setNoteConflict] = useState<string | null>(null);
  const [noteBusy, setNoteBusy] = useState(false);
  const [day, setDay] = useState(today);
  const [start, setStart] = useState(formatDayMinutes(item.startMin));
  const prevStartMin = useRef(item.startMin);
  useEffect(() => {
    if (prevStartMin.current === item.startMin) return;
    prevStartMin.current = item.startMin;
    setStart(formatDayMinutes(item.startMin));
  }, [item.startMin]);
  const [dropOpen, setDropOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<VerbError | null>(null);
  const [verb, setVerb] = useState<Verb | null>(null);
  // A dragged row: where the pointer is, and the timeline slot under it. The
  // ghost is fixed to the pointer; the slot is read from the grid itself, so
  // this panel does not keep a second copy of the day's geometry.
  const [rowDrag, setRowDrag] = useState<{
    x: number;
    y: number;
    target: { day: string; startMin: number; endMin: number } | null;
  } | null>(null);
  const rowTarget = useRef<{ day: string; startMin: number; endMin: number } | null>(null);
  const canceledNote = useRef(false);
  /** The record note this draft was last typed against. */
  const noteBase = useRef(item.note);
  const noteWriter = useRef<NoteWriter | null>(null);
  const verbBusy = useRef(false);
  const noteRef = useRef<HTMLInputElement | null>(null);
  const dropTriggerRef = useRef<HTMLButtonElement | null>(null);
  const noteTakenFocus = useRef(false);
  const noteId = `backlog-note-${item.id}`;
  const reasonId = `backlog-reason-${item.id}`;
  const errorId = `backlog-error-${item.id}`;
  const dropId = `backlog-drop-${item.id}`;
  const noteSaved = noteDraft.trim() === item.note;

  // An interruption that recorded the cause "interrupted" asks why, in place:
  // the item's note takes focus as soon as the panel shows it.
  useEffect(() => {
    if (!focusNote || noteTakenFocus.current) return;
    noteTakenFocus.current = true;
    noteRef.current?.focus();
    onNoteFocused?.();
  }, [focusNote, onNoteFocused]);

  /**
   * The draft and the record it belongs to, for the callbacks that cannot wait
   * for React: a tab that is closing, and a write that answers after the row
   * has rendered again.
   */
  const draftRef = useRef(noteDraft);
  const savedRef = useRef(item.note);
  const onNoteRef = useRef(onNote);
  draftRef.current = noteDraft;
  savedRef.current = item.note;
  onNoteRef.current = onNote;

  /**
   * The record's note changed under the draft. A draft nobody edited follows
   * it; an edited draft is kept, and the conflict is shown rather than
   * silently clobbered by the next sweep.
   */
  useEffect(() => {
    const decision = adoptNote({
      incoming: item.note,
      draft: draftRef.current,
      base: noteBase.current,
    });
    noteBase.current = item.note;
    if (decision.status === 'adopted') {
      setNoteDraft(decision.draft);
      setNoteConflict(null);
    } else {
      setNoteConflict(decision.incoming);
    }
  }, [item.note]);

  /** One write of the note, reporting the record's answer to the row. */
  const writeNoteRef = useRef(
    async (_text: string, _options?: NoteWriteOptions): Promise<boolean> => false,
  );
  writeNoteRef.current = async (text, options) => {
    try {
      const result = await onNoteRef.current(item.id, text, options);
      if (!result.ok) {
        setNoteError(result.detail);
        return false;
      }
      setNoteError(null);
      setNoteConflict(null);
      noteBase.current = result.value.note;
      savedRef.current = result.value.note;
      setNoteDraft(result.value.note);
      return true;
    } catch {
      setNoteError('The note was not saved. The record did not answer.');
      return false;
    }
  };
  if (noteWriter.current === null) {
    noteWriter.current = createNoteWriter((text, options) =>
      writeNoteRef.current(text, options),
    );
  }
  const writer = noteWriter.current;

  useEffect(() => {
    // Closing or reloading the tab must not throw a typed note away. This goes
    // through the same single-flight writer as a blur: an older save already in
    // flight lands first, then the newest draft goes out with keepalive. A
    // failure is put on the row instead of being swallowed.
    const flush = () => {
      const next = draftRef.current.trim();
      if (next === savedRef.current) return;
      void writer.flush(next).then((saved) => {
        if (!saved) setNoteError('The note was not saved. The record did not answer.');
      });
    };
    window.addEventListener('pagehide', flush);
    return () => window.removeEventListener('pagehide', flush);
  }, [item.id, writer]);

  /**
   * Save the note. One save at a time: a blur, a verb and a second edit must
   * not race, so a caller that arrives while a save is in flight waits for its
   * answer instead of starting a second write.
   */
  const commitNote = (text: string = draftRef.current): Promise<boolean> => {
    const next = text.trim();
    if (next === savedRef.current) {
      setNoteDraft(savedRef.current);
      return Promise.resolve(true);
    }
    setNoteBusy(true);
    return writer.save(next).finally(() => setNoteBusy(false));
  };

  /**
   * A verb runs on what is on screen: a dirty note is saved first, and the
   * verb waits for a save that is already in flight rather than returning
   * silently and dropping the edit.
   */
  const flushNote = async (): Promise<boolean> => {
    const pending = writer.pending();
    if (pending) return pending;
    if (draftRef.current.trim() === savedRef.current) return true;
    return commitNote();
  };

  /** Take the record's note and drop the draft that was kept beside it. */
  const useSavedNote = () => {
    noteBase.current = item.note;
    setNoteDraft(item.note);
    setNoteConflict(null);
    setNoteError(null);
  };

  /** Throw the draft away and go back to what the record holds. */
  const cancelNote = () => {
    noteBase.current = item.note;
    setNoteDraft(item.note);
    setNoteConflict(null);
    setNoteError(null);
  };

  const onNoteBlur = () => {
    if (canceledNote.current) {
      canceledNote.current = false;
      cancelNote();
      return;
    }
    void commitNote();
  };

  const onNoteKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      event.currentTarget.blur();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      canceledNote.current = true;
      cancelNote();
      leaveEditableTarget(event.currentTarget);
    }
  };

  /**
   * The one write behind the form and a dragged row: place the item at a day
   * and a start. A dirty note is saved first, and the verb waits for the
   * record's answer before the row settles.
   */
  const place = async (targetDay: string, startMin: number) => {
    if (verbBusy.current) return;
    verbBusy.current = true;

    try {
      if (!(await flushNote())) return;

      setError(null);
      setVerb('schedule');
      const result = await onReschedule(item.id, targetDay, startMin);
      if (!result.ok) {
        setError({ field: 'start', detail: result.detail });
        return;
      }
      onSettled();
    } catch {
      setError({
        field: 'start',
        detail: 'The block was not created. The record did not answer.',
      });
    } finally {
      setVerb(null);
      verbBusy.current = false;
    }
  };

  const schedule = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (verbBusy.current) return;

    // The rule lives in the service; the panel asks it early so the person
    // reads one sentence instead of a refused round trip.
    const startError = scheduleStartError(start, item.endMin - item.startMin);
    if (startError) {
      setError({ field: 'start', detail: startError });
      return;
    }
    const startMin = minutesFromClock(start);
    if (startMin === null) {
      setError({ field: 'start', detail: 'Pick a start time.' });
      return;
    }
    await place(day, startMin);
  };

  /**
   * Drag the row onto the timeline. The pointer's slot is previewed in a
   * ghost, and the drop schedules the item there; Escape or a drop anywhere
   * else changes nothing. The form beside it is the keyboard path.
   */
  const beginRowDrag = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0 || verbBusy.current) return;
    event.preventDefault();
    event.stopPropagation();

    bindDrag(event.currentTarget, event.nativeEvent, {
      threshold: dragThreshold,
      cancelOnEscape: true,
      onStart: () => {
        setRowDrag({ x: event.clientX, y: event.clientY, target: null });
        return true;
      },
      onMove: (sample) => {
        const element = document.elementFromPoint(sample.x, sample.y);
        const grid =
          element instanceof Element ? element.closest<HTMLElement>('.day-grid') : null;

        let target: { day: string; startMin: number; endMin: number } | null = null;
        if (grid) {
          const rect = grid.getBoundingClientRect();
          target = backlogDropSlot({
            day: grid.dataset.day ?? today,
            offsetPx: sample.y - rect.top,
            hourHeight: Number(grid.dataset.hourHeight) || 54,
            durationMinutes: item.endMin - item.startMin,
          });
        }
        rowTarget.current = target;
        setRowDrag({ x: sample.x, y: sample.y, target });
      },
      onEnd: (_up, canceled) => {
        const target = rowTarget.current;
        rowTarget.current = null;
        setRowDrag(null);
        if (canceled || !target) return;
        void place(target.day, target.startMin);
      },
    });
  };

  const defer = async () => {
    if (verbBusy.current) return;
    verbBusy.current = true;

    try {
      if (!(await flushNote())) return;

      setError(null);
      setVerb('defer');
      // No start time: the service picks the first free slot on tomorrow, so a
      // deferral cannot land on top of work that is already planned.
      const result = await onReschedule(item.id, deferTargetDay(today));
      if (!result.ok) {
        setError({ field: null, detail: result.detail });
        return;
      }
      onSettled();
    } catch {
      setError({
        field: null,
        detail: 'The item was not deferred. The record did not answer.',
      });
    } finally {
      setVerb(null);
      verbBusy.current = false;
    }
  };

  const dismiss = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (verbBusy.current) return;
    verbBusy.current = true;

    try {
      const reasonError = dismissReasonError(reason);
      if (reasonError) {
        setError({ field: 'reason', detail: reasonError });
        return;
      }
      if (!(await flushNote())) return;

      setError(null);
      setVerb('dismiss');
      const result = await onDrop(item.id, reason.trim());
      if (!result.ok) {
        setError({ field: 'reason', detail: result.detail });
        return;
      }
      onSettled();
    } catch {
      setError({
        field: 'reason',
        detail: 'The item was not dismissed. The record did not answer.',
      });
    } finally {
      setVerb(null);
      verbBusy.current = false;
    }
  };

  /** Close the reason form and give focus back to the button that opened it. */
  const closeDrop = () => {
    setDropOpen(false);
    setReason('');
    setError(null);
    // The focused input is about to unmount; the trigger takes the focus back
    // rather than letting it fall to the document body.
    dropTriggerRef.current?.focus();
  };

  const headingId = `backlog-title-${item.id}`;
  const durationMinutes = Math.max(0, item.endMin - item.startMin);
  const ageText = formatAge(ageDays(item.enteredAt, now));

  return (
    <article
      className={
        detailModal
          ? 'backlog-item backlog-detail-item'
          : compact
            ? 'backlog-item backlog-item-compact'
            : 'backlog-item'
      }
      role="group"
      aria-labelledby={detailModal ? undefined : headingId}
      aria-label={detailModal ? item.title : undefined}
      data-cause={item.cause}
      data-backlog-row={item.id}
      data-expanded={expanded ? 'true' : 'false'}
    >
      {!detailModal ? (
        <div className="backlog-item-head">
          {/* Pointer-only affordance: the Schedule form beside it is the
              keyboard path, so this adds no tab stop and no role. */}
          {!hideDragGrip ? (
            <span
              className="backlog-drag"
              aria-hidden="true"
              title="Drag to the timeline"
              onPointerDown={beginRowDrag}
            >
              ⠿
            </span>
          ) : null}
          {compact ? (
            <button
              type="button"
              className="backlog-row-trigger"
              aria-haspopup="dialog"
              onClick={onToggleExpand}
            >
              <h3 className="backlog-title" id={headingId}>
                {item.title}
              </h3>
              <span className="backlog-row-meta mono">
                {durationMinutes}m · {ageText}
              </span>
              <span
                className="backlog-cause-dot"
                data-cause={item.cause}
                title={item.cause}
                aria-hidden="true"
              />
            </button>
          ) : (
            <>
              <h3 className="backlog-title" id={headingId}>
                {item.title}
              </h3>
              <span className="backlog-cause mono">{item.cause}</span>
            </>
          )}
        </div>
      ) : null}

      {expanded ? (
        <div className={detailModal ? 'backlog-detail-body' : 'backlog-item-body'}>
          {!detailModal ? (
            <p className="backlog-when mono">
              <span className="backlog-when-label">planned</span>{' '}
              {item.day === today ? 'today' : item.day}{' '}
              {formatDayMinutes(item.startMin)}–{formatDayMinutes(item.endMin)}
              {' · '}
              waiting {ageText}
            </p>
          ) : null}

          <BacklogNoteField
            id={noteId}
            label={detailModal ? 'Note' : 'Why it is here'}
            placeholder={detailModal ? 'Add context or what left off…' : 'Optional note'}
            draft={noteDraft}
            saved={noteSaved}
            busy={noteBusy}
            error={noteError}
            conflict={noteConflict}
            maxLength={MAX_BACKLOG_NOTE_LENGTH}
            inputRef={noteRef}
            onChange={(value) => {
              setNoteDraft(value);
              if (noteError) setNoteError(null);
            }}
            onBlur={onNoteBlur}
            onKeyDown={onNoteKeyDown}
            onUseSaved={useSavedNote}
          />

          <div className="backlog-verbs">
            <form className="backlog-reschedule" noValidate onSubmit={schedule}>
              {detailModal ? (
                <div className="backlog-presets-row">
                  <div className="backlog-day-presets" role="group" aria-label="Quick day presets">
                    <button
                      type="button"
                      className="backlog-preset-btn"
                      data-active={day === today ? 'true' : undefined}
                      onClick={() => {
                        setDay(today);
                        if (error) setError(null);
                      }}
                    >
                      Today
                    </button>
                    <button
                      type="button"
                      className="backlog-preset-btn"
                      data-active={day === deferTargetDay(today) ? 'true' : undefined}
                      onClick={() => {
                        setDay(deferTargetDay(today));
                        if (error) setError(null);
                      }}
                    >
                      Tomorrow
                    </button>
                  </div>
                  <button
                    type="button"
                    className="backlog-defer-btn"
                    disabled={verb !== null}
                    title="Moves this task into tomorrow's first open slot"
                    onClick={() => void defer()}
                  >
                    {verb === 'defer' ? 'Finding slot…' : 'Auto-slot tomorrow'}
                  </button>
                </div>
              ) : null}
              <div className="backlog-reschedule-fields">
                <div className="backlog-field-pair">
                  <label className="backlog-verb-label" htmlFor={`backlog-day-${item.id}`}>
                    {detailModal ? 'Date' : 'Day'}
                  </label>
                  <input
                    id={`backlog-day-${item.id}`}
                    className={detailModal ? 'backlog-day-input' : 'backlog-day-input mono'}
                    type="date"
                    value={day}
                    required
                    aria-describedby={`backlog-day-${item.id}-keys`}
                    onChange={(event) => {
                      setDay(event.target.value);
                      if (error) setError(null);
                    }}
                  />
                </div>
                <div className="backlog-field-pair">
                  <label
                    className="backlog-verb-label"
                    htmlFor={`backlog-start-${item.id}`}
                  >
                    {detailModal ? 'Start time' : 'Start'}
                  </label>
                  <input
                    id={`backlog-start-${item.id}`}
                    className={detailModal ? 'backlog-start-input' : 'backlog-start-input mono'}
                    type="time"
                    step={GRID_MINUTES * 60}
                    value={start}
                    required
                    aria-invalid={error?.field === 'start' ? true : undefined}
                    aria-describedby={
                      error?.field === 'start'
                        ? `backlog-day-${item.id}-keys ${errorId}`
                        : `backlog-day-${item.id}-keys`
                    }
                    onChange={(event) => {
                      setStart(event.target.value);
                      if (error) setError(null);
                    }}
                  />
                </div>
              </div>
              {detailModal ? (
                <div className="backlog-time-presets" role="group" aria-label="Quick start times">
                  {['09:00', '11:00', '14:00', '16:00', '18:00'].map((slot) => (
                    <button
                      key={slot}
                      type="button"
                      className="backlog-time-chip"
                      data-active={start === slot ? 'true' : undefined}
                      onClick={() => {
                        setStart(slot);
                        if (error) setError(null);
                      }}
                    >
                      {slot}
                    </button>
                  ))}
                </div>
              ) : null}
              <div className="backlog-reschedule-actions">
                <button
                  type="button"
                  ref={dropTriggerRef}
                  className={
                    detailModal
                      ? 'backlog-drop-open'
                      : 'panel-link backlog-drop-open'
                  }
                  aria-expanded={dropOpen}
                  aria-controls={dropOpen ? dropId : undefined}
                  disabled={verb !== null}
                  onClick={() => {
                    setDropOpen((value) => !value);
                    setError(null);
                  }}
                >
                  {dropOpen ? 'Hide reason' : 'Dismiss'}
                </button>
                <div className="backlog-reschedule-primary-group">
                  {!detailModal ? (
                    <button
                      type="button"
                      className="panel-button backlog-defer-btn"
                      disabled={verb !== null}
                      title="Move it to tomorrow's first free slot. The note stays with the item."
                      onClick={() => void defer()}
                    >
                      {verb === 'defer' ? 'Deferring…' : 'Defer'}
                    </button>
                  ) : null}
                  <button
                    type="submit"
                    className={
                      detailModal
                        ? 'panel-button backlog-schedule-primary motion-press'
                        : 'panel-button'
                    }
                    disabled={verb !== null}
                    title="Schedule this task on the timeline."
                  >
                    {verb === 'schedule' ? 'Scheduling…' : 'Schedule'}
                  </button>
                </div>
              </div>
              <FieldHint id={`backlog-day-${item.id}-keys`}>
                Enter schedules it. Esc leaves the date and time.
              </FieldHint>
            </form>
          </div>

          {dropOpen ? (
            <form className="backlog-drop" id={dropId} noValidate onSubmit={dismiss}>
              <label className="backlog-verb-label" htmlFor={reasonId}>
                Reason for dismissing
              </label>
              <input
                id={reasonId}
                className="idea-input backlog-reason-input"
                data-escape-handles="true"
                value={reason}
                maxLength={MAX_DROP_REASON_LENGTH}
                placeholder={
                  detailModal
                    ? 'e.g. No longer needed, handled elsewhere…'
                    : 'Why is it being dismissed?'
                }
                autoComplete="off"
                required
                autoFocus
                aria-invalid={error?.field === 'reason' ? true : undefined}
                aria-describedby={
                  error?.field === 'reason' ? `${reasonId}-keys ${errorId}` : `${reasonId}-keys`
                }
                onChange={(event) => {
                  setReason(event.target.value);
                  if (error) setError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    closeDrop();
                  }
                }}
              />
              <div className="backlog-drop-actions">
                <button type="submit" className="panel-button backlog-dismiss-danger" disabled={verb !== null}>
                  {verb === 'dismiss' ? 'Dismissing…' : 'Dismiss'}
                </button>
                <button type="button" className="panel-link backlog-drop-cancel" onClick={closeDrop}>
                  Cancel
                </button>
              </div>
              <FieldHint id={`${reasonId}-keys`}>
                Enter dismisses it with this reason. Esc cancels and leaves it kept.
              </FieldHint>
            </form>
          ) : null}

          {error ? (
            <p className="idea-error" id={errorId} role="alert">
              {error.detail}
            </p>
          ) : null}
        </div>
      ) : null}

      {rowDrag
        ? createPortal(
            <div
              className="backlog-drag-ghost"
              style={{ left: rowDrag.x + 14, top: rowDrag.y + 14 }}
              data-over={rowDrag.target ? 'true' : undefined}
              aria-hidden="true"
            >
              <span className="backlog-drag-ghost-title">{item.title}</span>
              <span className="backlog-drag-ghost-time mono">
                {rowDrag.target
                  ? `${formatDayMinutes(rowDrag.target.startMin)} – ${formatDayMinutes(rowDrag.target.endMin)} · ${rowDrag.target.day}`
                  : 'Drop on the timeline to schedule'}
              </span>
            </div>,
            document.body,
          )
        : null}
    </article>
  );
}
