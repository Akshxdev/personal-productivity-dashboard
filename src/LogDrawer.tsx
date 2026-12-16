import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  DayRequestError,
  annotateEvent,
  fetchDayLog,
  type DayLogPayload,
  type EngineWorkerPort,
  type LogEntry,
} from './api';
import { readLogSnapshot, writeLogSnapshot } from './cache';
import { formatNoteDay } from './NoteDrawer';
import { trapTab } from './app/focusTrap';
import { FieldHint } from './app/FieldHint';
import { hasOtherOpenModalDialog } from './app/keyboard';
import { Icon } from './ui/Icon';
import {
  LOG_FILTERS,
  LOG_PAGE_SIZE,
  LOG_PAGE_STEP,
  MAX_ANNOTATION_LENGTH,
  filterLog,
  hourGroups,
  newAnnotationId,
  sliceHourGroups,
  type LogFilter,
} from './log';
import { dayOf } from '../service/day.mjs';
import { validateAnnotation } from '../service/annotation.mjs';

/**
 * The Log drawer: the day's events grouped by the hour they happened in, newest
 * hour first, each as a sentence naming the Block or Habit it belongs to.
 *
 * The drawer reads; it never edits an event, and it offers no edit or delete
 * control. A one-line annotation is a new `event_annotated` event, and the
 * drawer adopts the whole log the service answers with, so the row the note is
 * about is exactly the row the service recorded and still holds.
 *
 * It opens on the day the page is showing and the header carries a day
 * control, because a sealed day's log is still the record of that day: the
 * ticket asks for it to open, and a drawer hardwired to today could not.
 *
 * The drawer follows the record while it is open: every local commit and every
 * other tab's committed write makes it read the day again, so "the log fills as
 * you work" is true rather than a promise.
 *
 * Every state is written: reading, a day with no events, a filter that hides
 * every row, the data store unreadable with and without a cached read, a
 * refused annotation, and the full list. It opens with the store down: the last
 * read renders from localStorage and the mark says the read is stale.
 */

type LogStatus = 'loading' | 'ok' | 'offline' | 'bad-answer';

const STATUS_MARK: Record<Exclude<LogStatus, 'loading' | 'ok'>, string> = {
  offline: 'offline · showing the last read',
  'bad-answer': 'bad answer · showing the last read',
};

/** The day the app itself is on: the 05:00 boundary, not the calendar's. */
function todayKey(): string {
  return dayOf(new Date());
}

/**
 * A `DayRequestError` with a status is an answer the page could not use; one
 * without a status is a transport that never answered — the data worker, or the
 * local service on a page that has no worker. The two are different facts and
 * read differently: "could not be read" is not "was unreadable".
 */
function failureStatus(error: unknown): LogStatus {
  if (error instanceof DayRequestError && error.status !== null) return 'bad-answer';
  return 'offline';
}

/**
 * What the failure itself said, if it said anything. A refusal carries the
 * service's own detail; a transport failure carries its message. Neither is
 * dropped on the floor: the drawer shows it under the mark.
 */
function failureDetail(error: unknown): string | null {
  if (error instanceof DayRequestError) {
    const detail = error.detail;
    if (typeof detail === 'string' && detail.trim().length > 0) return detail;
    return error.message.length > 0 ? error.message : null;
  }
  if (error instanceof Error) return error.message.length > 0 ? error.message : null;
  if (typeof error === 'string' && error.length > 0) return error;
  return null;
}

/** The service's own validation answer, typed for the drawer. */
type CheckedAnnotation =
  | { ok: true; value: string; annotationId: string | null }
  | { ok: false; error: string; detail: string };

function kindLabel(entry: LogEntry): string {
  return entry.kind === 'annotation' ? 'Your note: ' : 'System event: ';
}

function glyphFor(entry: LogEntry): string {
  return entry.kind === 'annotation' ? '✎' : '▸';
}

export function shouldCancelAnnotationOnEscape(args: {
  key: string;
  defaultPrevented: boolean;
  annotatingId: string | null;
  targetInsideDrawer: boolean;
  targetIsBody: boolean;
  otherModalOpen: boolean;
}): boolean {
  if (args.key !== 'Escape' || args.defaultPrevented) return false;
  if (args.annotatingId === null) return false;
  if (args.targetInsideDrawer) return true;
  return args.targetIsBody && !args.otherModalOpen;
}

export interface LogDrawerProps {
  /** The day the page is showing. The drawer starts here and can move. */
  day: string;
  /** Bumped when this tab commits an event the log should re-read. */
  revision?: number;
  onClose: () => void;
  /**
   * True only for the log's genuine first arrival (its first opening in a
   * page session): its rows may stagger in once. A re-open, a filter change
   * and a day change clear it, so rows a person is waiting on never replay
   * the cascade.
   */
  firstArrival?: boolean;
}

export function LogDrawer({
  day,
  revision = 0,
  onClose,
  firstArrival = false,
}: LogDrawerProps) {
  const today = todayKey();
  const [openDay, setOpenDay] = useState(day);
  const [payload, setPayload] = useState<DayLogPayload | null>(() => {
    const cached = readLogSnapshot();
    return cached && cached.payload.date === day ? cached.payload : null;
  });
  const [status, setStatus] = useState<LogStatus>('loading');
  const [failure, setFailure] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [filter, setFilter] = useState<LogFilter>('all');
  const [rowLimit, setRowLimit] = useState<number>(LOG_PAGE_SIZE);
  const [staggerArrival, setStaggerArrival] = useState(firstArrival);

  const [annotatingId, setAnnotatingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ id: string; message: string } | null>(null);

  const closeRef = useRef<HTMLButtonElement | null>(null);
  const asideRef = useRef<HTMLElement | null>(null);
  const annotateRefs = useRef(new Map<string, HTMLButtonElement>());
  const noteRefs = useRef(new Map<string, HTMLParagraphElement>());
  // Every accepted annotation bumps this. A read that started before it is
  // older than what the page holds, so its answer — or its failure — is
  // dropped rather than overwriting the annotation's whole-log answer.
  const writeSeq = useRef(0);
  // The caller's own name for one annotation write, kept across a retry of the
  // same text so a timeout that still committed cannot become a second row.
  const annotationKeys = useRef(new Map<string, string>());
  // Mirrors of state that the read effect needs without depending on it.
  const payloadRef = useRef<DayLogPayload | null>(payload);
  payloadRef.current = payload;

  // Where the cursor came from, so closing puts it back. The same capture
  // the note drawer makes, declared before the close button's own focus
  // effect so the opener is read first: without it, closing dropped focus
  // on the page whenever the trigger could not be found by the browser's
  // own after-removal rules (a trigger inside a sheet, at phone width).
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

  // The drawer was opened by a person, so taking focus is expected. The close
  // button is the way out; the rows are next in the tab order.
  useEffect(() => {
    closeRef.current?.focus({ preventScroll: true });
  }, []);

  /**
   * Move to another day's log. The plan on screen is untouched: the drawer is
   * a view of the record, and a sealed day still has one. A row's annotation
   * form belongs to the day it was opened on, so it is dropped here.
   */
  const selectDay = useCallback((next: string) => {
    setStaggerArrival(false);
    setOpenDay(next);
    setFilter('all');
    setRowLimit(LOG_PAGE_SIZE);
    setAnnotatingId(null);
    setDraft('');
    setError(null);
    annotationKeys.current.clear();
    const cached = readLogSnapshot();
    setPayload(cached && cached.payload.date === next ? cached.payload : null);
  }, []);

  // The page can move the drawer's day (a day rollover, the plan's own day).
  const propDay = useRef(day);
  useEffect(() => {
    if (propDay.current === day) return;
    propDay.current = day;
    selectDay(day);
  }, [day, selectDay]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const seq = writeSeq.current;
    // A refresh keeps the rows that are already on screen; only a day with
    // nothing to show reads as loading.
    if (payloadRef.current === null) setStatus('loading');

    fetchDayLog(openDay, { signal: controller.signal })
      .then((next) => {
        if (!active || writeSeq.current !== seq) return;
        setPayload(next);
        writeLogSnapshot(next);
        setStatus('ok');
        setFailure(null);
      })
      .catch((nextFailure: unknown) => {
        // A failed read that started before the newest write is older than
        // what the page holds: it must not overwrite a newer status.
        if (!active || writeSeq.current !== seq) return;
        setStatus(failureStatus(nextFailure));
        setFailure(failureDetail(nextFailure));
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [openDay, reload, revision]);

  // Commits arrive from two places while the drawer is open: this tab's worker
  // and another tab's `ppd` channel. One read per burst is enough, and the day
  // is read again rather than patched, because the whole day is what is drawn.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;

    let timer: number | null = null;
    const refresh = (): void => {
      if (timer !== null) return;
      timer = window.setTimeout(() => {
        timer = null;
        setReload((count) => count + 1);
      }, 50);
    };
    const onMessage = (event: MessageEvent): void => {
      const message = event.data as { type?: unknown } | null;
      if (message?.type === 'events-appended') refresh();
    };

    const worker = window.__ppdWorker as
      | (EngineWorkerPort & {
          removeEventListener?: (
            type: 'message',
            listener: (event: MessageEvent) => void,
          ) => void;
        })
      | undefined;
    worker?.addEventListener('message', onMessage);

    let channel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        channel = new BroadcastChannel('ppd');
        channel.addEventListener('message', onMessage);
      } catch {
        channel = null;
      }
    }

    return () => {
      worker?.removeEventListener?.('message', onMessage);
      channel?.removeEventListener('message', onMessage);
      channel?.close();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, []);

  const retry = useCallback(() => {
    setReload((count) => count + 1);
  }, []);

  const focusAnnotate = useCallback((id: string) => {
    // The form unmounts this tick; the button is back by the next frame.
    requestAnimationFrame(() => annotateRefs.current.get(id)?.focus());
  }, []);

  const startAnnotating = useCallback((entry: LogEntry) => {
    // Never a prefilled draft: there is no edit here, only a new note.
    setAnnotatingId(entry.id);
    setDraft('');
    setError(null);
  }, []);

  const cancelAnnotating = useCallback(
    (id: string) => {
      setAnnotatingId(null);
      setDraft('');
      setError(null);
      annotationKeys.current.delete(id);
      focusAnnotate(id);
    },
    [focusAnnotate],
  );

  /**
   * Escape while annotating cancels the annotation, wherever focus has
   * wandered inside the drawer; that is the ladder's first step and it
   * is this press's only step. Closing the drawer itself is the shell's
   * second stage, so this handler stands down when nothing is annotating.
   */
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      return undefined;
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      const target = event.target;
      const targetInsideDrawer =
        target instanceof Node && asideRef.current !== null && asideRef.current.contains(target);
      const targetIsBody = typeof document !== 'undefined' && target === document.body;
      const otherModalOpen =
        targetIsBody && typeof document !== 'undefined'
          ? hasOtherOpenModalDialog(document, 'log-drawer')
          : false;
      if (
        !shouldCancelAnnotationOnEscape({
          key: event.key,
          defaultPrevented: event.defaultPrevented,
          annotatingId,
          targetInsideDrawer,
          targetIsBody,
          otherModalOpen,
        })
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      cancelAnnotating(annotatingId!);
    };
    // Capture phase runs before @ui-sdk/core's document bubble listener,
    // so Escape while annotating cancels the annotation even if focus moved
    // to Save, Cancel, or elsewhere inside the drawer.
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [annotatingId, cancelAnnotating]);

  const save = useCallback(
    async (event: FormEvent<HTMLFormElement>, entry: LogEntry) => {
      event.preventDefault();
      if (saving) return;

      // The service's own rule, not a copy of it: the same collapse, the same
      // cap, the same sentence when the line is empty.
      const checked = validateAnnotation({ text: draft }) as CheckedAnnotation;
      if (!checked.ok) {
        setError({ id: entry.id, message: checked.detail });
        return;
      }

      const annotationId = annotationKeys.current.get(entry.id) ?? newAnnotationId();
      annotationKeys.current.set(entry.id, annotationId);

      setSaving(true);
      setError(null);
      try {
        const next = await annotateEvent(entry.id, checked.value, { annotationId });
        writeSeq.current += 1;
        annotationKeys.current.delete(entry.id);
        setPayload(next);
        setRowLimit((limit) => (Number.isFinite(limit) ? limit + 1 : limit));
        writeLogSnapshot(next);
        setStatus('ok');
        setFailure(null);
        setAnnotatingId(null);
        setDraft('');
        // The row now shows its note and the add control is gone, so the note
        // itself takes focus rather than dropping it on the page.
        requestAnimationFrame(() => noteRefs.current.get(entry.id)?.focus());
      } catch (nextFailure: unknown) {
        const detail = failureDetail(nextFailure);
        setError({
          id: entry.id,
          message:
            detail ??
            'No answer from the data store, so the note may not be saved. Save again: the same line is not written twice.',
        });
      } finally {
        setSaving(false);
      }
    },
    [draft, saving],
  );

  // The shell fixes this drawer over the page at every width, so Tab wraps
  // inside it (the shared trap); Escape stays on the window, below.
  const onLogKeyDown = useCallback((event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Tab') return;
    const container = asideRef.current;
    if (container) trapTab(event, container);
  }, []);

  const entries = payload?.entries;
  const entryCount = entries?.length ?? 0;
  // The day as recorded is kept whole for the counts; the filter decides what
  // is drawn, and windowing keeps only the newest rows mounted initially.
  const { visible, hidden } = useMemo(
    () => filterLog(entries ?? [], filter),
    [entries, filter],
  );
  const groups = useMemo(() => hourGroups(visible), [visible]);
  const { groups: displayedGroups, shownCount } = useMemo(
    () => sliceHourGroups(groups, rowLimit),
    [groups, rowLimit],
  );
  const remaining = visible.length - shownCount;
  const filterLabel = LOG_FILTERS.find((option) => option.id === filter)?.label ?? 'All';
  const marked = status === 'offline' || status === 'bad-answer';
  const mark =
    marked && payload !== null
      ? STATUS_MARK[status]
      : marked
        ? status === 'offline'
          ? 'offline · nothing cached'
          : 'bad answer · nothing cached'
        : null;

  return (
    <aside
      id="log-drawer"
      ref={asideRef}
      tabIndex={-1}
      className="log-drawer motion-panel-slide"
      role="dialog"
      aria-modal={true}
      aria-labelledby="log-heading"
      data-status={status}
      data-day={openDay}
      onKeyDown={onLogKeyDown}
      data-first-arrival={staggerArrival ? 'true' : undefined}
    >
      <header className="log-head">
        <div className="log-head-text">
          <h2 className="log-title" id="log-heading"><Icon name="log" size={16} /><span>Log</span></h2>
          <p className="log-day">{formatNoteDay(openDay)}</p>
        </div>
        <button
          type="button"
          ref={closeRef}
          className="log-close"
          onClick={onClose}
          aria-label="Close log"
          aria-keyshortcuts="Escape"
        >
          ×
        </button>
      </header>

      {/* A sealed or past day's log is still the record of that day, so the
          drawer can open one. The plan on screen does not move with it. */}
      <div className="log-daybar">
        <label className="log-day-label mono" htmlFor="log-day">
          Day
        </label>
        <input
          id="log-day"
          className="log-day-input mono"
          type="date"
          value={openDay}
          max={today}
          aria-describedby="log-day-keys"
          onChange={(event) => {
            const next = event.target.value;
            if (/^\d{4}-\d{2}-\d{2}$/.test(next)) selectDay(next);
          }}
        />
        {openDay === today ? null : (
          <button type="button" className="log-today mono" onClick={() => selectDay(today)}>
            Today
          </button>
        )}
        <FieldHint id="log-day-keys">
          Esc leaves the date; the log closes on the next Esc.
        </FieldHint>
      </div>

      {payload?.sealed ? (
        <p className="log-sealed" role="status">
          <span className="log-sealed-mark">sealed</span>
          <span className="log-sealed-hint">notes can still be added</span>
        </p>
      ) : null}

      {mark ? (
        <p className="panel-mark" role="status">
          <span className="status-dot" aria-hidden="true" />
          {mark}
        </p>
      ) : null}

      {marked ? (
        <button type="button" className="panel-button log-retry" onClick={retry}>
          Try again
        </button>
      ) : null}

      {marked && failure !== null ? <p className="log-failure">{failure}</p> : null}

      {payload === null ? (
        <p className="log-empty">
          {status === 'loading' || status === 'ok'
            ? 'Reading the log…'
            : status === 'offline'
              ? 'The data store is not answering, and no earlier read was kept for this day. Nothing is lost: try again when it answers.'
              : 'The data store answered with something the page cannot read, and no earlier read was kept for this day.'}
        </p>
      ) : entryCount === 0 ? (
        <p className="log-empty">
          {status === 'offline'
            ? 'The data store is not answering, and the last read had nothing to show.'
            : status === 'bad-answer'
              ? 'The newest answer was unreadable, and the last read had nothing to show.'
              : openDay === today
                ? 'Nothing yet today. The log fills as you work.'
                : 'Nothing was recorded on this day.'}
        </p>
      ) : (
        <>
          <div className="log-filters" role="group" aria-label="Filter events">
            {LOG_FILTERS.map((option) => (
              <button
                key={option.id}
                type="button"
                className="log-filter"
                data-filter={option.id}
                aria-pressed={filter === option.id}
                onClick={() => {
                  setStaggerArrival(false);
                  setFilter(option.id);
                  setRowLimit(LOG_PAGE_SIZE);
                  // A filter that hides the row being annotated would leave a
                  // form nobody can see, and an Escape that cancels nothing
                  // visible instead of closing the drawer.
                  setAnnotatingId(null);
                  setDraft('');
                  setError(null);
                  annotationKeys.current.clear();
                }}
              >
                {option.label}
              </button>
            ))}
          </div>

          <p className="log-count mono" role="status">
            {visible.length} of {entryCount} shown · {hidden} hidden
            {remaining > 0 ? ` · displaying newest ${shownCount}` : ''}
          </p>

          {visible.length === 0 ? (
            <p className="log-empty">
              No {filterLabel.toLowerCase()} in this day. The filter hides {hidden}{' '}
              {hidden === 1 ? 'row' : 'rows'}.
            </p>
          ) : (
            <div className="log-groups">
              {displayedGroups.map((group, groupIndex) => {
                const headingId = `log-hour-${groupIndex}`;
                return (
                  <section className="log-hour" key={group.key} aria-labelledby={headingId}>
                    <h3 className="log-hour-heading mono" id={headingId}>
                      {group.label}
                    </h3>
                    <ol className="log-list" aria-label={`Events at ${group.label}`}>
                      {group.entries.map((entry) => {
                        const annotating = annotatingId === entry.id;
                        const rowError = error?.id === entry.id ? error.message : null;
                        const inputId = `log-note-${entry.id}`;
                        const hintId = `log-note-hint-${entry.id}`;
                        const errorId = `log-note-error-${entry.id}`;

                        return (
                          <li key={entry.id} className="log-row" data-kind={entry.kind}>
                            <span className="log-glyph" aria-hidden="true">
                              {glyphFor(entry)}
                            </span>
                            <div className="log-row-body">
                              <p className="log-line">
                                <span className="visually-hidden">{kindLabel(entry)}</span>
                                <time
                                  className="log-time mono"
                                  dateTime={entry.at}
                                  data-out-of-day={entry.outOfDay ? true : undefined}
                                >
                                  {entry.timeLabel}
                                </time>
                                {entry.afterMidnight ? (
                                  <span
                                    className="log-day-shift mono"
                                    title="After midnight; it belongs to the previous day"
                                  >
                                    +1 day
                                  </span>
                                ) : null}
                                {entry.actor === 'agent' ? (
                                  <span className="log-actor mono">agent</span>
                                ) : null}
                                <span className="log-sentence">{entry.sentence}</span>
                              </p>

                              {entry.subject ? (
                                <p className="log-subject" data-subject={entry.subject.kind}>
                                  <span className="log-subject-kind">
                                    {entry.subject.kind === 'block' ? 'Block' : 'Habit'}
                                  </span>
                                  <span className="log-subject-name">{entry.subject.label}</span>
                                </p>
                              ) : null}

                              {entry.target ? (
                                <p className="log-target">
                                  on <span className="mono">{entry.target.timeLabel}</span> ·{' '}
                                  {entry.target.sentence}
                                </p>
                              ) : null}

                              {entry.annotation ? (
                                <p
                                  className="log-note"
                                  tabIndex={-1}
                                  ref={(node) => {
                                    if (node) noteRefs.current.set(entry.id, node);
                                    else noteRefs.current.delete(entry.id);
                                  }}
                                >
                                  <span className="log-note-glyph" aria-hidden="true">
                                    ✎
                                  </span>
                                  <span className="visually-hidden">Your note: </span>
                                  <span className="log-note-text">{entry.annotation.text}</span>
                                  <span className="log-note-time mono">
                                    {entry.annotation.timeLabel}
                                    {entry.annotation.afterMidnight ? ' +1 day' : ''}
                                  </span>
                                </p>
                              ) : null}

                              {annotating ? (
                                <form
                                  className="log-annotate-form"
                                  data-escape-handles="true"
                                  onSubmit={(event) => void save(event, entry)}
                                >
                                  <label className="visually-hidden" htmlFor={inputId}>
                                    Note for {entry.timeLabel}, {entry.sentence}
                                  </label>
                                  <input
                                    id={inputId}
                                    className="log-annotate-input"
                                    value={draft}
                                    maxLength={MAX_ANNOTATION_LENGTH}
                                    autoFocus
                                    placeholder="One line about this event"
                                    autoComplete="off"
                                    aria-invalid={rowError === null ? undefined : true}
                                    aria-describedby={
                                      rowError === null ? hintId : `${hintId} ${errorId}`
                                    }
                                    onChange={(event) => {
                                      setDraft(event.target.value);
                                      // New text is a new write; a retry of the
                                      // old text keeps its own key.
                                      annotationKeys.current.delete(entry.id);
                                    }}
                                  />
                                  <p className="log-annotate-hint" id={hintId}>
                                    One line, up to {MAX_ANNOTATION_LENGTH} characters. Enter saves the
                                    note; Esc cancels it and leaves.
                                  </p>
                                  <button
                                    type="submit"
                                    className="log-annotate-save"
                                    disabled={saving}
                                  >
                                    {saving ? 'Saving…' : 'Save'}
                                  </button>
                                  <button
                                    type="button"
                                    className="log-annotate-cancel"
                                    onClick={() => cancelAnnotating(entry.id)}
                                  >
                                    Cancel
                                  </button>
                                </form>
                              ) : entry.annotation === null ? (
                                // An annotated row offers nothing: an annotation
                                // is a fact, and a fact is not edited here.
                                <button
                                  type="button"
                                  className="log-annotate"
                                  ref={(node) => {
                                    if (node) annotateRefs.current.set(entry.id, node);
                                    else annotateRefs.current.delete(entry.id);
                                  }}
                                  aria-label={`Add note for ${entry.timeLabel}, ${entry.sentence}`}
                                  onClick={() => startAnnotating(entry)}
                                >
                                  Add note
                                </button>
                              ) : null}

                              {rowError ? (
                                <p className="log-error" id={errorId} role="alert">
                                  {rowError}
                                </p>
                              ) : null}
                            </div>
                          </li>
                        );
                      })}
                    </ol>
                  </section>
                );
              })}
              {remaining > 0 ? (
                <div className="log-daybar" data-log-pagination="">
                  <button
                    type="button"
                    className="panel-button log-retry"
                    data-log-more="step"
                    onClick={() => {
                      const nextLimit = rowLimit + LOG_PAGE_STEP;
                      setRowLimit(nextLimit);
                      if (nextLimit >= visible.length) {
                        asideRef.current?.focus({ preventScroll: true });
                      }
                    }}
                  >
                    Show {Math.min(LOG_PAGE_STEP, remaining)} older ({remaining} remaining)
                  </button>
                  {remaining > LOG_PAGE_STEP ? (
                    <button
                      type="button"
                      className="log-today mono"
                      data-log-more="all"
                      onClick={() => {
                        setRowLimit(Number.POSITIVE_INFINITY);
                        asideRef.current?.focus({ preventScroll: true });
                      }}
                    >
                      Show all
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          )}
        </>
      )}
    </aside>
  );
}
