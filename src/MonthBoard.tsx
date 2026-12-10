import { useCallback, useRef } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, Ref } from 'react';
import type { MonthDay, MonthPayload } from './api';
import { formatDuration } from './coverage';
import {
  cellBarFractions,
  isInMonth,
  isMonthEmpty,
  monthBarScale,
  monthCells,
  monthDayOf,
  monthLabel,
  monthRangeLabel,
  monthWeeks,
  moveCell,
} from './month';

/**
 * The month grid: a month of honesty at a glance. Every cell is one midnight day
 * drawn as a small twin bar — a faint outline for planned minutes, a solid fill
 * for worked — with a slip dot when a block on that day ran short or not at
 * all, a word when the day is sealed, and a dot when it has a note. The current
 * week is raised and today is outlined, so the place is never lost.
 *
 * Every state is written: reading, a month with nothing planned, a full month,
 * the service down with and without a cached month, an unreadable answer,
 * storage full, a sealed cell, a cell before the first recorded day, and a cell
 * with planned but no worked minutes. Nothing here writes; the month is a read.
 *
 * Keyboard: the cells are buttons in document order, arrows move between them,
 * Home and End go to the month's own first and last day, and Enter or click
 * opens that day — the schedule and its note.
 */

export type MonthStatus =
  | 'loading'
  | 'ok'
  | 'offline'
  | 'bad-answer'
  | 'not-cached';

const STATUS_MARK: Record<Exclude<MonthStatus, 'ok'>, string> = {
  loading: 'reading the month…',
  offline: 'offline · showing the last read',
  'bad-answer': 'bad answer · showing the last read',
  'not-cached': 'not cached · storage full',
};

const WEEKDAY_HEAD = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/**
 * The class every cell button carries. The grid's key handler finds the focused
 * cell by it and moves focus with it, so the markup and the selector read the
 * same constant: a rename cannot leave the arrow keys walking a class nobody
 * renders.
 */
export const MONTH_CELL_CLASS = 'month-cell-button';
const CELL_SELECTOR = `button.${MONTH_CELL_CLASS}`;

/** `3 Dec`, or the key itself when it is not a date. */
export function cellDateLabel(dayKey: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayKey);
  if (!match) return dayKey;
  const day = Number(match[3]);
  const short = new Intl.DateTimeFormat('en-GB', { month: 'short' }).format(
    new Date(Number(match[1]), Number(match[2]) - 1, day, 12),
  );
  return `${day} ${short}`;
}

/** What a cell is for someone who cannot see it. One sentence, all the facts. */
export function cellLabel(
  entry: MonthDay,
  options: { today: boolean; inMonth: boolean; before: boolean; inCurrentWeek: boolean },
): string {
  const parts: string[] = [`${cellDateLabel(entry.day)}`];
  if (!options.inMonth) parts.push('outside this month');

  if (options.before) {
    // Before the record begins is not a zero: there is no fact to report.
    parts.push('before the record begins');
  } else if (!entry.known) {
    parts.push('not read');
  } else {
    parts.push(
      `${formatDuration(entry.stats.plannedMinutes)} planned, ${formatDuration(entry.stats.workedMinutes)} worked`,
    );
    if (entry.stats.plannedMinutes > 0 && entry.stats.workedMinutes === 0) {
      parts.push('none worked yet');
    }
  }

  if (entry.slips > 0) {
    parts.push(entry.slips === 1 ? '1 slip' : `${entry.slips} slips`);
  }
  if (entry.sealed) parts.push('sealed');
  if (entry.hasNote) parts.push('has a note');
  if (options.today) parts.push('today');
  if (options.inCurrentWeek) parts.push('this week');
  parts.push('open the day and its note');
  return parts.join(', ');
}

export interface MonthBoardProps {
  /** The board surface, so a view switch can move focus into it. */
  boardRef?: Ref<HTMLElement>;
  month: MonthPayload;
  /** False when no read or cache has answered for this month yet. */
  hasRead: boolean;
  status: MonthStatus;
  /** The day key of today, from `dayOf` (midnight boundary). */
  today: string;
  /** The Monday of the current week, so its cells can be highlighted. */
  currentWeekStart: string;
  onPrevMonth: () => void;
  onNextMonth: () => void;
  onThisMonth: () => void;
  onBackToDay: () => void;
  onRetry: () => void;
  /** A cell was chosen: that day on the schedule, and its note open. */
  onOpenDay: (day: string) => void;
}

export function MonthBoard({
  boardRef,
  month,
  hasRead,
  status,
  today,
  currentWeekStart,
  onPrevMonth,
  onNextMonth,
  onThisMonth,
  onBackToDay,
  onRetry,
  onOpenDay,
}: MonthBoardProps) {
  const gridRef = useRef<HTMLTableElement | null>(null);
  const cells = monthCells(month.month);
  const weeks = monthWeeks(month.month);
  const scale = monthBarScale(month.days);
  const emptyMonth = hasRead && isMonthEmpty(month);

  /*
   * Arrow keys move between cells and Home/End jump to the month's edges. The
   * move itself is `moveCell` in the arithmetic module, so the grid and its
   * tests share one rule about where an arrow lands.
   */
  const onGridKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTableElement>) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const button = target.closest(CELL_SELECTOR);
      if (!(button instanceof HTMLButtonElement)) return;

      const day = button.dataset.day;
      if (!day) return;

      if (event.key === 'Enter' || event.key === ' ') return;

      if (
        event.key !== 'ArrowLeft' &&
        event.key !== 'ArrowRight' &&
        event.key !== 'ArrowUp' &&
        event.key !== 'ArrowDown' &&
        event.key !== 'Home' &&
        event.key !== 'End'
      ) {
        return;
      }

      const next = moveCell(cells, day, event.key, month.month);
      event.preventDefault();
      if (next === null) return;

      gridRef.current
        ?.querySelector<HTMLButtonElement>(`${CELL_SELECTOR}[data-day="${next}"]`)
        ?.focus();
    },
    [cells, month.month],
  );

  const mark =
    status === 'ok' || (status === 'loading' && hasRead)
      ? null
      : !hasRead && (status === 'offline' || status === 'bad-answer')
        ? status === 'offline'
          ? 'offline · nothing cached for this month'
          : 'bad answer · nothing cached for this month'
        : STATUS_MARK[status];

  return (
    <section className="month-board" ref={boardRef} tabIndex={-1} aria-label="Month">
      <div className="month-toolbar">
        <div className="month-nav" role="group" aria-label="Choose the month">
          <div className="month-nav-main">
            <button type="button" className="panel-button" onClick={onPrevMonth}>
              ‹ Previous
            </button>
            <h2 className="month-range">{monthLabel(month.month)}</h2>
            <button type="button" className="panel-button" onClick={onNextMonth}>
              Next ›
            </button>
          </div>
          <div className="month-nav-actions">
            <button type="button" className="panel-link" onClick={onThisMonth}>
              This month
            </button>
            <button
              type="button"
              className="panel-link month-back"
              onClick={onBackToDay}
              title="Back to the day (d)"
            >
              Back to the day
            </button>
          </div>
        </div>

        <p className="month-total mono" data-known={hasRead ? 'true' : 'false'}>
          <span>
            planned{' '}
            <span className="month-total-value">
              {hasRead ? formatDuration(month.stats.plannedMinutes) : '—'}
            </span>
          </span>
          <span>
            worked{' '}
            <span className="month-total-value">
              {hasRead ? formatDuration(month.stats.workedMinutes) : '—'}
            </span>
          </span>
          <span>
            days{' '}
            <span className="month-total-value">
              {/* A month of nothing and a month not read are different facts. */}
              {hasRead ? month.stats.plannedDays : '—'}
            </span>
          </span>
          <span>
            slips{' '}
            <span className="month-total-value">
              {hasRead ? month.stats.slips : '—'}
            </span>
          </span>
        </p>
      </div>

      {mark ? (
        <p className="panel-mark" role="status">
          <span className="status-dot" aria-hidden="true" />
          {mark}
        </p>
      ) : null}

      {status === 'offline' || status === 'bad-answer' ? (
        <button type="button" className="panel-button month-retry" onClick={onRetry}>
          Try again
        </button>
      ) : null}

      <p className="month-sentence" role="status" aria-live="polite">
        {emptyMonth
          ? `Nothing planned in ${monthLabel(month.month)} yet. A day gets a bar when it has blocks.`
          : ''}
      </p>

      <p className="month-range-note mono">{monthRangeLabel(month.month)}</p>

      <div className="month-scroll">
        <table className="month-grid" ref={gridRef} onKeyDown={onGridKeyDown}>
          <caption className="visually-hidden">
            {monthLabel(month.month)}. Each cell is one day; planned outline against worked
            fill. Select a day to open it and its note.
          </caption>
          <thead>
            <tr>
              {WEEKDAY_HEAD.map((label) => (
                <th key={label} scope="col" className="month-weekday-head">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {weeks.map((week) => (
              <tr key={week[0]} className="month-week">
                {week.map((day) => (
                  <MonthCell
                    key={day}
                    entry={monthDayOf(month, day)}
                    scale={scale}
                    inMonth={isInMonth(day, month.month)}
                    before={
                      month.firstRecordedDay !== null &&
                      hasRead &&
                      day < month.firstRecordedDay
                    }
                    today={day === today}
                    inCurrentWeek={week[0] === currentWeekStart}
                    onOpenDay={onOpenDay}
                  />
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <p className="month-legend mono">
        <span className="month-key" data-kind="planned" aria-hidden="true" /> planned
        <span className="month-key" data-kind="worked" aria-hidden="true" /> worked
        <span className="month-key" data-kind="slip" aria-hidden="true" /> slip
        <span className="month-key" data-kind="note" aria-hidden="true" /> note
        <span className="month-key" data-kind="sealed" aria-hidden="true" /> sealed
      </p>
    </section>
  );
}

function MonthCell({
  entry,
  scale,
  inMonth,
  before,
  today,
  inCurrentWeek,
  onOpenDay,
}: {
  entry: MonthDay;
  scale: number;
  inMonth: boolean;
  before: boolean;
  today: boolean;
  inCurrentWeek: boolean;
  onOpenDay: (day: string) => void;
}) {
  const bars = cellBarFractions(entry.stats, scale, entry.known);
  const dayNumber = entry.day.slice(8, 10).replace(/^0/, '');

  return (
    <td
      className="month-cell"
      data-day={entry.day}
      data-in-month={inMonth ? 'true' : 'false'}
      data-today={today ? 'true' : undefined}
      data-current-week={inCurrentWeek ? 'true' : undefined}
      data-sealed={entry.sealed ? 'true' : undefined}
      data-known={entry.known ? 'true' : 'false'}
      data-before={before ? 'true' : undefined}
      data-slip={entry.slips > 0 ? 'true' : undefined}
      data-note={entry.hasNote ? 'true' : undefined}
    >
      <button
        type="button"
        className={MONTH_CELL_CLASS}
        data-day={entry.day}
        aria-label={cellLabel(entry, { today, inMonth, before, inCurrentWeek })}
        onClick={() => onOpenDay(entry.day)}
      >
        <span className="month-cell-head">
          <span className="month-cell-day mono">{dayNumber}</span>
          {entry.slips > 0 ? (
            <span className="month-slip-dot" aria-hidden="true" />
          ) : null}
          {entry.sealed ? (
            <span className="month-cell-sealed" aria-hidden="true">
              sealed
            </span>
          ) : null}
          {entry.hasNote ? (
            <span
              className="month-cell-note"
              data-note-dot="true"
              aria-hidden="true"
              title="has a note"
            />
          ) : null}
        </span>

        {/* Planned is the outline, worked is the fill. Both share one scale, so
            a day that worked more than it planned reads longer instead of being
            capped at full. A day that was not read draws nothing at all. */}
        <span className="month-bars" aria-hidden="true">
          <span className="month-bar month-bar-planned" data-known={entry.known ? 'true' : 'false'}>
            <span
              style={{
                width: '100%',
                clipPath: `inset(0 ${100 - bars.plannedPct}% 0 0)`,
              }}
            />
          </span>
          <span className="month-bar month-bar-worked" data-known={entry.known ? 'true' : 'false'}>
            <span
              style={{
                width: '100%',
                clipPath: `inset(0 ${100 - bars.workedPct}% 0 0)`,
              }}
            />
          </span>
        </span>
      </button>
    </td>
  );
}
