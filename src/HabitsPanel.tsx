import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@ui-sdk/react/dialog';
import type { HabitsPayload } from './api';
import { FieldHint } from './app/FieldHint';
import './HabitsPanel.css';
import {
  activeHabits,
  VERDICT_LABEL,
  VERDICT_MARK,
  verdictOf,
  streakNote,
  streakUnit,
  streakZeroReason,
  type HabitWriteResult,
} from './habits';

/**
 * The habits surface: three (or as many as are standing) habits across the
 * seven-day window ending today, the clean-day verdict under each day, and the
 * streak the service derived.
 *
 * Every state is written: reading, no habits yet, the service down with and
 * without a cached surface, an unreadable answer, a refused tick, a sealed day
 * and full. A tick is a button, so the whole grid is reachable by keyboard:
 * arrow keys move between cells, Space/Enter presses.
 *
 * A sealed day is read-only. Its cells stay focusable and are marked
 * `aria-disabled`, so the week can still be walked with the arrow keys; a press
 * on one changes nothing. The service refuses the write either way.
 */

export type HabitsStatus =
  | 'loading'
  | 'ok'
  | 'offline'
  | 'bad-answer'
  | 'rejected'
  | 'not-cached';

const STATUS_MARK: Record<Exclude<HabitsStatus, 'ok'>, string> = {
  loading: 'reading habits…',
  offline: 'offline · showing the last read',
  'bad-answer': 'bad answer · showing the last read',
  rejected: 'change refused',
  'not-cached': 'not cached · storage full',
};

const WEEKDAY = new Intl.DateTimeFormat('en-GB', { weekday: 'narrow' });

function weekdayLetter(day: string): string {
  const date = new Date(`${day}T12:00:00`);
  return Number.isNaN(date.getTime()) ? '?' : WEEKDAY.format(date).slice(0, 1);
}

function dayNumber(day: string): string {
  const last = day.slice(8, 10);
  return last.startsWith('0') ? last.slice(1) : last;
}

/**
 * Close a retire confirmation and give focus back to its summary. The
 * Keep button is inside the details it closes, so removing `open` while
 * it holds focus would drop focus to the document body; the summary is
 * the control that stays on screen, so it takes the focus instead.
 */
export function closeRetireDetails(details: HTMLElement | null): void {
  if (!details) return;
  details.removeAttribute('open');
  details.querySelector<HTMLElement>('summary')?.focus();
}

function formatCalStartDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  if (!y || !m || !d) return day;
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(y, m - 1, d));
}

export interface HabitsPanelProps {
  /** `null` means nothing has been read and nothing was cached. */
  payload: HabitsPayload | null;
  status: HabitsStatus;
  /** The days whose last write is unconfirmed. */
  unsavedDays: ReadonlySet<string>;
  /**
   * True while a write this panel started is unconfirmed. The cells wait, so a
   * second press cannot queue a contradictory tick before the first answers.
   */
  busy: boolean;
  onTick: (habitId: string, day: string, ticked: boolean) => void;
  onCreate: (title: string) => Promise<HabitWriteResult>;
  onRetire: (habitId: string) => Promise<HabitWriteResult>;
  onRetry: () => void;
  /** Compact Stitch rail mode: 1-line rows, Day-1 start, modal add & streak calendar. */
  compact?: boolean;
  /** Hide the internal heading when an outer DisclosurePanel already provides it. */
  hideHeading?: boolean;
  /** Suppress per-panel offline/bad-answer marks when unified in the shell header. */
  hideOfflineMark?: boolean;
}

export function HabitsPanel({
  payload,
  status,
  unsavedDays,
  busy,
  onTick,
  onCreate,
  onRetire,
  onRetry,
  compact = false,
  hideHeading = false,
  hideOfflineMark = false,
}: HabitsPanelProps) {
  const [newTitle, setNewTitle] = useState('');
  const [newError, setNewError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [focusAddOnOpen, setFocusAddOnOpen] = useState(false);
  const [calendarHabitId, setCalendarHabitId] = useState<string | null>(null);
  const [calMonthOffset, setCalMonthOffset] = useState(0);
  const [confirmRetireId, setConfirmRetireId] = useState<string | null>(null);
  const [retiringId, setRetiringId] = useState<string | null>(null);
  const [showRetired, setShowRetired] = useState(false);
  const [justTicked, setJustTicked] = useState<string | null>(null);
  const gridRef = useRef<HTMLTableElement | null>(null);
  const addInputRef = useRef<HTMLInputElement | null>(null);
  const retireBtnRefs = useRef(new Map<string, HTMLButtonElement>());

  useEffect(() => {
    if (!modalOpen || !focusAddOnOpen || calendarHabitId !== null) return;
    const frame = window.requestAnimationFrame(() => {
      addInputRef.current?.focus();
      setFocusAddOnOpen(false);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [modalOpen, focusAddOnOpen, calendarHabitId]);

  const habits = payload ? activeHabits(payload.habits) : [];
  const retiredHabits = payload
    ? payload.habits.filter((habit) => habit.retiredAt !== null)
    : [];
  const days = payload?.days ?? [];
  const today = payload?.today ?? days[days.length - 1]?.day ?? null;
  const todayEntry = today ? days.find((entry) => entry.day === today) : days[days.length - 1];
  const doneToday =
    habits.length === 0
      ? 0
      : habits.filter((habit) => todayEntry?.ticks[habit.id] === true).length;
  const todayRatio = habits.length > 0 ? doneToday / habits.length : 0;

  const suppressOffline =
    hideOfflineMark &&
    (status === 'offline' || status === 'bad-answer' || status === 'not-cached');

  const mark =
    suppressOffline || status === 'ok' || (status === 'loading' && payload === null)
      ? null
      : payload === null && (status === 'offline' || status === 'bad-answer')
        ? status === 'offline'
          ? 'offline · no cached habits'
          : 'bad answer · nothing cached'
        : STATUS_MARK[status];

  const hasUnsavedTicks = unsavedDays.size > 0;
  // With no standing habit there is no streak to read and no verdict to
  // legend: the empty state is one line and the add action below it.
  const showStreakFacts = habits.length > 0;
  const zeroReason =
    showStreakFacts && payload !== null && payload.streak.current === 0
      ? streakZeroReason(payload.lastJudgedDay)
      : null;

  const submitNew = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const title = newTitle.trim();
    if (title.length === 0) {
      setNewError('A habit needs a name.');
      return;
    }
    setSaving(true);
    setNewError(null);
    const result = await onCreate(title);
    setSaving(false);
    if (result.ok) {
      setNewTitle('');
      return;
    }
    setNewError(result.detail);
  };

  const retire = async (habitId: string) => {
    setRetiringId(habitId);
    const result = await onRetire(habitId);
    setRetiringId(null);
    if (result.ok) {
      setConfirmRetireId(null);
      if (calendarHabitId === habitId) setCalendarHabitId(null);
      return;
    }
    setNewError(result.detail);
  };

  /**
   * Arrow keys move between the days of one habit; Up/Down move between habits
   * on the same day. The grid is a table, so the cells are focusable buttons in
   * document order and nothing traps focus.
   */
  const onGridKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTableElement>) => {
      if (habits.length === 0 || days.length === 0) return;
      // The cell is a button with a mark inside it, so the event target may be
      // the mark. Walk up to the cell the key was pressed on.
      const target = event.target;
      if (!(target instanceof Element)) return;
      const cell = target.closest('button.habits-tick');
      if (!(cell instanceof HTMLButtonElement)) return;

      const habitIndex = Number(cell.dataset.habitIndex);
      const dayIndex = Number(cell.dataset.dayIndex);
      if (!Number.isInteger(habitIndex) || !Number.isInteger(dayIndex)) return;

      let nextHabit = habitIndex;
      let nextDay = dayIndex;
      if (event.key === 'ArrowRight') nextDay = Math.min(days.length - 1, dayIndex + 1);
      else if (event.key === 'ArrowLeft') nextDay = Math.max(0, dayIndex - 1);
      else if (event.key === 'ArrowDown') nextHabit = Math.min(habits.length - 1, habitIndex + 1);
      else if (event.key === 'ArrowUp') nextHabit = Math.max(0, habitIndex - 1);
      else if (event.key === 'Home') nextDay = 0;
      else if (event.key === 'End') nextDay = days.length - 1;
      else return;

      event.preventDefault();
      const selector = `button[data-habit-index="${nextHabit}"][data-day-index="${nextDay}"]`;
      gridRef.current?.querySelector<HTMLButtonElement>(selector)?.focus();
    },
    [days.length, habits.length],
  );

  const renderCompactHabitRow = (habit: (typeof habits)[number], habitIndex: number) => {
    const sortedTicks = [...habit.ticks].sort();
    const startDay = sortedTicks[0] ?? today ?? '';
    const visibleDays = days.filter((entry) => !startDay || entry.day >= startDay);
    const activeDays = visibleDays.length > 0 ? visibleDays : days.slice(-1);

    let habitStreak = 0;
    for (let i = days.length - 1; i >= 0; i--) {
      const d = days[i];
      if (!d) break;
      if (d.ticks[habit.id] === true) {
        habitStreak += 1;
      } else if (i === days.length - 1) {
        continue;
      } else {
        break;
      }
    }

    const cancelRetire = () => {
      setConfirmRetireId(null);
      window.requestAnimationFrame(() => retireBtnRefs.current.get(habit.id)?.focus());
    };

    if (confirmRetireId === habit.id) {
      return (
        <div
          key={habit.id}
          className="habits-compact-row habits-compact-row-retire"
          role="listitem"
          data-habit={habit.id}
          data-retiring="true"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              cancelRetire();
            }
          }}
        >
          <span className="habits-retire-prompt">
            Retire “{habit.title}”? <span className="habits-retire-hint">Ticks kept</span>
          </span>
          <div className="habits-compact-retire-actions">
            <button
              type="button"
              className="habits-retire-cancel"
              aria-label={`Keep ${habit.title}`}
              autoFocus
              onClick={cancelRetire}
            >
              Keep
            </button>
            <button
              type="button"
              className="habits-retire-confirm-btn"
              aria-label={`Retire ${habit.title}`}
              onClick={() => retire(habit.id)}
              disabled={retiringId === habit.id || busy}
            >
              {retiringId === habit.id ? 'Retiring…' : 'Retire'}
            </button>
          </div>
        </div>
      );
    }

    return (
      <div key={habit.id} className="habits-compact-row" role="listitem" data-habit={habit.id}>
        <button
          type="button"
          className="habits-compact-name-btn"
          title="View streak calendar"
          onClick={() => {
            setConfirmRetireId(null);
            setCalMonthOffset(0);
            setCalendarHabitId(habit.id);
          }}
        >
          <span className="habits-compact-title">{habit.title}</span>
          {habitStreak > 0 ? (
            <span className="habits-compact-streak mono">{habitStreak}d</span>
          ) : null}
        </button>

        <div className="habits-compact-right">
          <div className="habits-compact-dots" aria-label={`${habit.title} recent days`}>
            {activeDays.map((entry, dayIndex) => {
              const ticked = entry.ticks[habit.id] === true;
              const locked = entry.sealed;
              const unsaved = unsavedDays.has(entry.day);
              const verdict = verdictOf(entry);
              const label = `${habit.title} on ${entry.day}: ${
                ticked ? 'ticked' : 'not ticked'
              }${entry.markedOff ? ', off day' : ''}${locked ? ', sealed day' : ''}`;
              return (
                <button
                  key={entry.day}
                  type="button"
                  className="habits-tick"
                  data-habit-index={habitIndex}
                  data-day-index={dayIndex}
                  data-ticked={ticked}
                  data-just-ticked={justTicked === `${habit.id}:${entry.day}` ? 'true' : undefined}
                  data-unsaved={unsaved}
                  data-today={entry.day === today}
                  data-verdict={verdict}
                  data-marked-off={entry.markedOff ? 'true' : undefined}
                  aria-pressed={ticked}
                  aria-label={label}
                  title={`${entry.day} (${weekdayLetter(entry.day)})`}
                  aria-disabled={locked || busy ? true : undefined}
                  onClick={() => {
                    if (locked || busy) return;
                    const key = `${habit.id}:${entry.day}`;
                    setJustTicked(key);
                    window.setTimeout(() => {
                      setJustTicked((current) => (current === key ? null : current));
                    }, 180);
                    onTick(habit.id, entry.day, !ticked);
                  }}
                >
                  <span aria-hidden="true" className="habits-tick-mark">
                    {ticked ? (
                      <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
                        <path
                          d="M2.5 6.2L5 8.7L9.5 3.5"
                          stroke="currentColor"
                          strokeWidth="1.9"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    ) : null}
                  </span>
                </button>
              );
            })}
          </div>

          <button
            ref={(el) => {
              if (el) retireBtnRefs.current.set(habit.id, el);
              else retireBtnRefs.current.delete(habit.id);
            }}
            type="button"
            className="habits-retire-btn"
            aria-label={`Open retire confirmation for ${habit.title}`}
            title="Retire this habit. Its ticks are kept."
            onClick={() => setConfirmRetireId(habit.id)}
          >
            ×
          </button>
        </div>
      </div>
    );
  };

  const calHabit = calendarHabitId ? habits.find((h) => h.id === calendarHabitId) ?? null : null;

  const compactHabitsDialog = compact ? (
    <Dialog
      open={modalOpen}
      onOpenChange={(next) => {
        setModalOpen(next);
        if (!next) {
          setCalendarHabitId(null);
          setCalMonthOffset(0);
          setConfirmRetireId(null);
          setShowRetired(false);
          setFocusAddOnOpen(false);
          setNewError(null);
          setNewTitle('');
        }
      }}
    >
      <DialogBackdrop className="habits-dialog-backdrop" />
      <DialogContent className="habits-dialog habits-all-dialog habits-compact-modal">
        {calHabit ? (
          (() => {
            const tickSet = new Set(calHabit.ticks);
            const startDay = [...calHabit.ticks].sort()[0] ?? today ?? '';
            const anchorDay = today ?? days[days.length - 1]?.day ?? '2026-12-15';
            const [yearStr, monthStr] = anchorDay.split('-');
            const year = Number(yearStr) || 2026;
            const monthIdx = (Number(monthStr) || 12) - 1;
            const firstOfMonth = new Date(year, monthIdx + calMonthOffset, 1);
            const viewYear = firstOfMonth.getFullYear();
            const viewMonthIdx = firstOfMonth.getMonth();
            const viewMonthKey = `${viewYear}-${String(viewMonthIdx + 1).padStart(2, '0')}`;
            const monthTitle = new Intl.DateTimeFormat('en-GB', {
              month: 'long',
              year: 'numeric',
            }).format(firstOfMonth);
            const startOffset = (firstOfMonth.getDay() + 6) % 7;
            const daysInMonth = new Date(viewYear, viewMonthIdx + 1, 0).getDate();
            const calCells: Array<string | null> = [
              ...Array.from({ length: startOffset }, () => null),
              ...Array.from(
                { length: daysInMonth },
                (_, idx) => `${viewMonthKey}-${String(idx + 1).padStart(2, '0')}`,
              ),
            ];
            const dayByKey = new Map(days.map((entry) => [entry.day, entry]));
            return (
              <>
                <div className="habits-dialog-head">
                  <button
                    type="button"
                    className="habits-dialog-back motion-press"
                    onClick={() => {
                      setCalendarHabitId(null);
                      setCalMonthOffset(0);
                    }}
                  >
                    ← Habits
                  </button>
                  <DialogTitle className="habits-dialog-title">{calHabit.title}</DialogTitle>
                  <DialogClose className="habits-dialog-close" aria-label="Close">
                    ×
                  </DialogClose>
                </div>
                <div className="habits-cal-nav-row">
                  <DialogDescription className="habits-dialog-desc">
                    {monthTitle} · {calHabit.ticks.length}{' '}
                    {calHabit.ticks.length === 1 ? 'day' : 'days'} completed · Started{' '}
                    {formatCalStartDay(startDay || anchorDay)}
                  </DialogDescription>
                  <div className="habits-cal-nav" role="group" aria-label="Change month">
                    <button
                      type="button"
                      className="habits-cal-nav-btn"
                      aria-label="Previous month"
                      onClick={() => setCalMonthOffset((prev) => prev - 1)}
                    >
                      ‹
                    </button>
                    <button
                      type="button"
                      className="habits-cal-nav-btn"
                      aria-label="Next month"
                      onClick={() => setCalMonthOffset((prev) => prev + 1)}
                    >
                      ›
                    </button>
                  </div>
                </div>
                <div className="habits-cal-weekdays mono" aria-hidden="true">
                  <span>M</span>
                  <span>T</span>
                  <span>W</span>
                  <span>T</span>
                  <span>F</span>
                  <span>S</span>
                  <span>S</span>
                </div>
                <div className="habits-cal-grid">
                  {calCells.map((dayKey, idx) => {
                    if (!dayKey) {
                      return (
                        <span key={`empty-${idx}`} className="habits-cal-empty" aria-hidden="true" />
                      );
                    }
                    const liveEntry = dayByKey.get(dayKey);
                    const isTicked = liveEntry
                      ? liveEntry.ticks[calHabit.id] === true
                      : tickSet.has(dayKey);
                    const isTodayCell = dayKey === anchorDay;
                    const beforeStart = Boolean(startDay && dayKey < startDay);
                    const isFuture = dayKey > anchorDay;
                    const canToggle = Boolean(liveEntry && !liveEntry.sealed && !busy && !beforeStart);
                    return (
                      <button
                        key={dayKey}
                        type="button"
                        className="habits-cal-cell mono"
                        data-ticked={isTicked ? 'true' : undefined}
                        data-today={isTodayCell ? 'true' : undefined}
                        data-before={beforeStart ? 'true' : undefined}
                        data-future={isFuture ? 'true' : undefined}
                        disabled={!canToggle}
                        aria-label={`${calHabit.title} on ${dayKey}: ${
                          isTicked ? 'completed' : 'not completed'
                        }`}
                        onClick={() => {
                          if (canToggle) onTick(calHabit.id, dayKey, !isTicked);
                        }}
                      >
                        {Number(dayKey.slice(8, 10))}
                      </button>
                    );
                  })}
                </div>
                <div className="habits-cal-legend" aria-hidden="true">
                  <span className="habits-cal-legend-item">
                    <span className="habits-cal-legend-swatch" data-kind="done" />
                    Done
                  </span>
                  <span className="habits-cal-legend-item">
                    <span className="habits-cal-legend-swatch" data-kind="today" />
                    Today
                  </span>
                </div>
              </>
            );
          })()
        ) : (
          <>
            <div className="habits-dialog-head">
              <DialogTitle className="habits-dialog-title">
                Habits{habits.length > 0 ? ` (${habits.length})` : ''}
              </DialogTitle>
              <DialogClose className="habits-dialog-close" aria-label="Close">
                ×
              </DialogClose>
            </div>
            <DialogDescription className="habits-dialog-desc">
              Click any habit to inspect its streak calendar, or tick recent days.
            </DialogDescription>
            {mark ? (
              <p className="panel-mark" role="status">
                <span className="status-dot" aria-hidden="true" />
                {mark}
              </p>
            ) : null}
            {!suppressOffline && (status === 'offline' || status === 'bad-answer') ? (
              <button type="button" className="panel-button panel-retry" onClick={onRetry}>
                Try again
              </button>
            ) : null}
            <div className="habits-modal-list">
              {habits.length === 0 ? (
                <p className="habits-empty">
                  No habits yet. Add one below; a habit is a standing commitment, ticked by the day.
                </p>
              ) : (
                <div className="habits-compact-list" role="list" aria-label="All daily habits">
                  {habits.map(renderCompactHabitRow)}
                </div>
              )}
            </div>
            {hasUnsavedTicks ? (
              <p className="habits-save mono" data-saved="false" role="status">
                <span className="status-dot" aria-hidden="true" />
                Not saved · waiting for the service
              </p>
            ) : null}
            <form className="habits-new" onSubmit={submitNew}>
              <label className="habits-dialog-label" htmlFor="habit-new-title">
                New habit
              </label>
              <div className="habits-modal-add-row">
                <input
                  ref={addInputRef}
                  id="habit-new-title"
                  className="habits-input"
                  data-escape-handles="true"
                  value={newTitle}
                  placeholder="e.g. Read 20 pages"
                  autoComplete="off"
                  maxLength={80}
                  aria-describedby="habit-new-keys"
                  onChange={(event) => {
                    setNewTitle(event.target.value);
                    if (newError) setNewError(null);
                  }}
                />
                <button
                  type="submit"
                  className="panel-button habits-dialog-submit motion-press"
                  disabled={saving || busy}
                >
                  {saving ? 'Saving…' : 'Add habit'}
                </button>
              </div>
              {newError ? (
                <p className="habits-error" role="alert">
                  {newError}
                </p>
              ) : null}
              <FieldHint id="habit-new-keys">
                Enter adds the habit. Esc closes this dialog.
              </FieldHint>
            </form>
            {retiredHabits.length > 0 ? (
              <div className="habits-retired-section">
                <button
                  type="button"
                  className="habits-retired-toggle"
                  aria-expanded={showRetired}
                  onClick={() => setShowRetired((open) => !open)}
                >
                  {showRetired ? 'Hide' : 'Show'} retired ({retiredHabits.length})
                </button>
                {showRetired ? (
                  <ul className="habits-retired-list" aria-label="Retired habits">
                    {retiredHabits.map((habit) => (
                      <li key={habit.id} className="habits-retired-row">
                        <span className="habits-retired-title">{habit.title}</span>
                        <span className="habits-retired-meta mono">
                          retired {habit.retiredAt?.slice(0, 10)}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </DialogContent>
    </Dialog>
  ) : null;

  return (
    <aside
      className={compact ? 'habits-rail habits-rail-compact' : 'habits-rail'}
      id="habits-panel"
      tabIndex={-1}
      aria-labelledby="habits-heading"
    >
      {compact ? (
        hideHeading ? (
          <h2 id="habits-heading" className="visually-hidden">
            Habits
          </h2>
        ) : (
          <div className="habits-compact-head">
            <h2 id="habits-heading" className="habits-compact-kicker">
              Habits
            </h2>
          </div>
        )
      ) : (
        <>
          <header className="habits-head">
            <h2 id="habits-heading" className="habits-heading">
              Habits
            </h2>
            {showStreakFacts && payload ? (
              <p className="habits-streak mono" title="Clean days in a row">
                <span className="habits-streak-value" data-zero={payload.streak.current === 0}>
                  {payload.streak.current}
                </span>
                <span className="habits-streak-unit">
                  {streakUnit(payload.streak.current)}
                </span>
              </p>
            ) : null}
          </header>

          {showStreakFacts && payload ? (
            <p className="habits-best mono">{streakNote(payload.streak.best)}</p>
          ) : null}

          {zeroReason ? <p className="habits-streak-why mono">{zeroReason}</p> : null}
        </>
      )}

      {mark ? (
        <p className="panel-mark" role="status">
          <span className="status-dot" aria-hidden="true" />
          {mark}
        </p>
      ) : null}

      {!suppressOffline && (status === 'offline' || status === 'bad-answer') ? (
        <button type="button" className="panel-button panel-retry" onClick={onRetry}>
          Try again
        </button>
      ) : null}

      {newError && !compact ? (
        <p className="habits-error" role="alert">
          {newError}
        </p>
      ) : null}

      {payload === null ? (
        <p className="habits-empty">
          {suppressOffline
            ? 'Unavailable while offline.'
            : status === 'offline'
              ? 'The service is not answering. Habits will appear here when it does.'
              : status === 'bad-answer'
                ? 'The service answered with something unreadable. Habits will appear after a good read.'
                : 'Reading habits…'}
        </p>
      ) : compact ? (
        <div className="habits-card">
          <div className="habits-card-summary">
            <span className="habits-card-count mono">
              {habits.length === 0
                ? '0 habits'
                : `${habits.length} ${habits.length === 1 ? 'habit' : 'habits'}`}
            </span>
            <span className="habits-card-today mono">
              {habits.length === 0 ? 'none active' : `${doneToday}/${habits.length} today`}
            </span>
          </div>
          {habits.length > 0 ? (
            <div className="habits-card-bar" aria-hidden="true">
              <span
                className="habits-card-fill"
                style={{ transform: `scaleX(${todayRatio})` }}
              />
            </div>
          ) : null}
          {hasUnsavedTicks ? (
            <p className="habits-save mono" data-saved="false" role="status">
              <span className="status-dot" aria-hidden="true" />
              Not saved · waiting for the service
            </p>
          ) : null}
          <div className="habits-card-actions">
            <button
              type="button"
              className="habits-open-trigger motion-press"
              onClick={() => {
                setCalendarHabitId(null);
                setFocusAddOnOpen(habits.length === 0);
                setModalOpen(true);
              }}
            >
              <span>{habits.length === 0 ? 'Manage habits' : 'Open habits'}</span>
            </button>
            <button
              type="button"
              className="habits-add-toggle motion-press"
              onClick={() => {
                setCalendarHabitId(null);
                setFocusAddOnOpen(true);
                setModalOpen(true);
              }}
            >
              <span aria-hidden="true">+</span>
              <span>Add</span>
            </button>
          </div>
          {compactHabitsDialog}
        </div>
      ) : habits.length === 0 ? (
        <p className="habits-empty">
          {status === 'offline'
            ? 'The last read had no habits, and the service is not answering.'
            : status === 'bad-answer'
              ? 'The last read had no habits, and the newest answer was unreadable.'
              : 'No habits yet. Add one below; a habit is a standing commitment, ticked by the day.'}
        </p>
      ) : (
        <table className="habits-grid" ref={gridRef} onKeyDown={onGridKeyDown}>
          <caption className="visually-hidden">
            Habits across the last seven days. Each cell is a tick for that habit on that day.
          </caption>
          <thead>
            <tr>
              <th scope="col" className="habits-corner">
                <span className="visually-hidden">Habit</span>
              </th>
              {days.map((entry) => {
                const verdict = verdictOf(entry);
                return (
                  <th
                    key={entry.day}
                    scope="col"
                    className="habits-day-head"
                    data-today={entry.day === today}
                    data-verdict={verdict}
                    data-marked-off={entry.markedOff ? 'true' : undefined}
                    title={`${entry.day} · ${VERDICT_LABEL[verdict]}${
                      entry.markedOff ? ' · off day' : ''
                    }${
                      verdict === 'failed' && entry.misses > 0
                        ? ` (${entry.misses} missed)`
                        : ''
                    }`}
                  >
                    <span className="habits-weekday">{weekdayLetter(entry.day)}</span>
                    <span className="habits-daynum mono">{dayNumber(entry.day)}</span>
                    <span className="habits-day-mark" aria-hidden="true">
                      {VERDICT_MARK[verdict]}
                    </span>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {habits.map((habit, habitIndex) => (
              <tr key={habit.id} className="habits-row" data-habit={habit.id}>
                <th scope="row" className="habits-name">
                  <span className="habits-name-text">{habit.title}</span>
                  <details className="habits-retire-details">
                    {/* Every row had a control called "retire": three buttons
                        with the same name, and no way to tell which habit each
                        one retires. The name says the habit. */}
                    <summary
                      className="habits-retire"
                      aria-label={`Open retire confirmation for ${habit.title}`}
                      title="Retire this habit. Its ticks are kept."
                    >
                      retire
                    </summary>
                    <div className="habits-retire-confirm">
                      <p>
                        Retire “{habit.title}”? Its ticks are kept and it can no longer be
                        ticked.
                      </p>
                      <div className="habits-retire-actions">
                        <button
                          type="button"
                          className="panel-button"
                          aria-label={`Retire ${habit.title}`}
                          onClick={() => retire(habit.id)}
                          disabled={retiringId === habit.id || busy}
                        >
                          {retiringId === habit.id ? 'Retiring…' : 'Retire habit'}
                        </button>
                        <button
                          type="button"
                          className="habits-retire-cancel"
                          aria-label={`Keep ${habit.title}`}
                          onClick={(event) => {
                            closeRetireDetails(event.currentTarget.closest('details'));
                          }}
                        >
                          Keep habit
                        </button>
                      </div>
                    </div>
                  </details>
                </th>
                {days.map((entry, dayIndex) => {
                  const ticked = entry.ticks[habit.id] === true;
                  const locked = entry.sealed;
                  const unsaved = unsavedDays.has(entry.day);
                  const verdict = verdictOf(entry);
                  const label = `${habit.title} on ${entry.day}: ${
                    ticked ? 'ticked' : 'not ticked'
                  }${entry.markedOff ? ', off day' : ''}${locked ? ', sealed day' : ''}`;
                  return (
                    <td
                      key={entry.day}
                      className="habits-cell"
                      data-verdict={verdict}
                      data-marked-off={entry.markedOff ? 'true' : undefined}
                    >
                      <button
                        type="button"
                        className="habits-tick"
                        data-habit-index={habitIndex}
                        data-day-index={dayIndex}
                        data-ticked={ticked}
                        data-just-ticked={justTicked === `${habit.id}:${entry.day}` ? 'true' : undefined}
                        data-unsaved={unsaved}
                        data-today={entry.day === today}
                        data-verdict={verdict}
                        data-marked-off={entry.markedOff ? 'true' : undefined}
                        aria-pressed={ticked}
                        aria-label={label}
                        // A sealed day is history: it is readable and it can
                        // hold focus, so the arrow keys still walk the week,
                        // but pressing it changes nothing. `disabled` would
                        // drop it from the tab order and strand focus on the
                        // last live cell.
                        aria-disabled={locked || busy ? true : undefined}
                        onClick={() => {
                          if (locked || busy) return;
                          const key = `${habit.id}:${entry.day}`;
                          setJustTicked(key);
                          window.setTimeout(() => {
                            setJustTicked((current) => (current === key ? null : current));
                          }, 180);
                          onTick(habit.id, entry.day, !ticked);
                        }}
                      >
                        <span aria-hidden="true" className="habits-tick-mark">
                    {ticked ? (
                      <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
                        <path
                          d="M2.5 6.2L5 8.7L9.5 3.5"
                          stroke="currentColor"
                          strokeWidth="1.9"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    ) : null}
                  </span>
                      </button>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {!compact ? (
        <form className="habits-new" onSubmit={submitNew}>
          <label className="visually-hidden" htmlFor="habit-new-title">
            New habit
          </label>
          <input
            id="habit-new-title"
            className="habits-input"
            value={newTitle}
            placeholder="New habit"
            autoComplete="off"
            maxLength={80}
            aria-describedby="habit-new-keys"
            onChange={(event) => setNewTitle(event.target.value)}
          />
          <button type="submit" className="panel-button" disabled={saving || busy}>
            {saving ? 'Saving…' : 'Add habit'}
          </button>
          <FieldHint id="habit-new-keys">
            Enter adds the habit. Letters type here; Esc leaves the line.
          </FieldHint>
        </form>
      ) : null}

      {/* The save line is never gated on the streak facts: retiring the last
          habit must not hide a tick that is still unsaved. */}
      {hasUnsavedTicks || (!compact && showStreakFacts && payload) ? (
        <p className="habits-save mono" data-saved={hasUnsavedTicks ? 'false' : 'true'} role="status">
          <span className="status-dot" aria-hidden="true" />
          {hasUnsavedTicks ? 'Not saved · waiting for the service' : 'Saved'}
        </p>
      ) : null}

      {!compact && showStreakFacts && payload ? (
        <>
          {/* The save line above already spoke for this fragment's facts:
              one statement of the save state, then the legend for the marks
              on screen. */}
          {habits.length > 0 ? (
            <>
              <p className="habits-legend mono">
                <span className="habits-key" data-verdict="clean" aria-hidden="true" />
                clean
                <span className="habits-key" data-verdict="failed" aria-hidden="true" />
                failed
                <span className="habits-key" data-verdict="off" aria-hidden="true" />
                off · no Blocks
              </p>
              <p className="habits-off-note">
                An off day neither extends nor breaks the streak.
              </p>
            </>
          ) : null}
        </>
      ) : null}
    </aside>
  );
}
