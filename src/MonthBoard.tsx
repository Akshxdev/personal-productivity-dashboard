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
  monthWeeks,
  moveCell,
} from './month';

/**
 * The month grid: a month of honesty at a glance. One mark per fact, and
 * never two marks for one fact. Every mark is a shape as well as a colour,
 * so it reads in greyscale, and the legend at the foot of the grid lists
 * exactly the marks that exist, in the order they appear in a cell:
 *
 * | Fact                     | The one mark                                |
 * |--------------------------|---------------------------------------------|
 * | selected day             | the whole cell filled solid (`--ink`)       |
 * | today                    | a hollow ring around the day number only    |
 * | day has entries          | one small filled dot                        |
 * | planned minutes          | a hollow bar, length in proportion          |
 * | worked minutes           | a solid bar, length in proportion           |
 * | sealed                   | no mark added: text and fill are muted      |
 * | before the first record  | dimmed, no bars, not interactive            |
 * | neighbouring month       | dimmed, no marks at all, not interactive    |
 *
 * "Has entries" is one fact with one dot, however many of its kinds a day
 * holds: planned or worked minutes, a slip, or a note. The dot replaces the
 * old slip dot and note dot, which differed only in colour and so said one
 * shape in two vocabularies. The amounts still speak in words in the cell
 * label, where a slip count and a note can be said exactly.
 *
 * Sealed adds no glyph and no word: the day number, the dot and both bars
 * simply take the muted colour. `data-sealed` stays only as the selector
 * that applies that muting (and the test hook for it); nothing is drawn
 * from it but the muting itself. A muted sealed day is still a button with
 * its bars; a dimmed day before the record or outside the month has no
 * bars, no dot and no button at all.
 *
 * Every state is written: reading, a month with nothing planned, a full month,
 * the service down with and without a cached month, an unreadable answer,
 * storage full, a sealed cell, a cell before the first recorded day, and a cell
 * with planned but no worked minutes. Nothing here writes; the month is a read.
 *
 * Keyboard: the interactive cells are buttons in document order, arrows move
 * between them (skipping the dimmed, non-interactive cells at the edges),
 * Home and End go to the month's own first and last interactive day, and
 * Enter or click opens that day — the schedule and its note.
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
const WEEKDAY_COMPACT = [
  { short: 'M', full: 'Monday' },
  { short: 'T', full: 'Tuesday' },
  { short: 'W', full: 'Wednesday' },
  { short: 'T', full: 'Thursday' },
  { short: 'F', full: 'Friday' },
  { short: 'S', full: 'Saturday' },
  { short: 'S', full: 'Sunday' },
];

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

/**
 * "Has entries": the one fact the filled dot draws. A day has entries when
 * anything was recorded on it — planned or worked minutes, a slip, or a
 * note. An unread day has no fact to claim, so it never gets the dot: an
 * unknown day must not read as a day with entries.
 */
export function cellHasEntries(entry: MonthDay): boolean {
  return (
    entry.known &&
    (entry.stats.plannedMinutes > 0 ||
      entry.stats.workedMinutes > 0 ||
      entry.slips > 0 ||
      entry.hasNote)
  );
}

/** What a cell is for someone who cannot see it. One sentence, all the facts. */
export function cellLabel(
  entry: MonthDay,
  options: {
    today: boolean;
    inMonth: boolean;
    before: boolean;
    /** The day the Day surface is showing; spoken, never a second visual mark. */
    selected?: boolean;
    /** False for a dimmed cell (before the record, outside the month): it opens nothing. */
    interactive?: boolean;
  },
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
  if (entry.markedOff) parts.push('off day');
  if (entry.hasNote) parts.push('has a note');
  if (options.today) parts.push('today');
  if (options.selected) parts.push('selected');
  if (options.interactive !== false) parts.push('open the day and its note');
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
  /**
   * The day currently selected (the day the Day surface shows), or null when
   * none is. It draws as one solid-filled cell, distinct from today's ring.
   * A selected day outside the month, or before the record, draws nothing:
   * dimmed cells carry no marks.
   */
  selectedDay?: string | null;
  onPrevMonth: () => void;
  onNextMonth: () => void;
  onThisMonth: () => void;
  onBackToDay: () => void;
  onRetry: () => void;
  /** Compact Stitch rail mode: single-row header, borderless cells, active week band. */
  compact?: boolean;
  /** Suppress per-panel offline/bad-answer marks when unified in the shell header. */
  hideOfflineMark?: boolean;
  /** A cell was chosen: that day on the schedule. */
  onOpenDay: (day: string) => void;
}

export function MonthBoard({
  boardRef,
  month,
  hasRead,
  status,
  today,
  selectedDay,
  onPrevMonth,
  onNextMonth,
  onThisMonth,
  onBackToDay,
  onRetry,
  compact = false,
  hideOfflineMark = false,
  onOpenDay,
}: MonthBoardProps) {
  const gridRef = useRef<HTMLTableElement | null>(null);
  const cells = monthCells(month.month);
  const weeks = monthWeeks(month.month);
  const scale = monthBarScale(month.days);
  const emptyMonth = hasRead && isMonthEmpty(month);
  const isBeforeRecord = useCallback(
    (day: string) =>
      month.firstRecordedDay !== null &&
      hasRead &&
      day < month.firstRecordedDay &&
      day < today,
    [hasRead, month.firstRecordedDay, today],
  );
  /*
   * The days a keyboard user can land on: in this month and not before the
   * record. The dimmed cells are a prefix and a suffix of the grid, so the
   * interactive days stay one run of consecutive days and a step of seven
   * down the filtered list is still one row down in the same column.
   */
  const interactiveDays = cells.filter(
    (day) => isInMonth(day, month.month) && !isBeforeRecord(day),
  );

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

      const next = moveCell(interactiveDays, day, event.key, month.month);
      event.preventDefault();
      if (next === null) return;

      gridRef.current
        ?.querySelector<HTMLButtonElement>(`${CELL_SELECTOR}[data-day="${next}"]`)
        ?.focus();
    },
    [interactiveDays, month.month],
  );

  const suppressOffline =
    hideOfflineMark &&
    (status === 'offline' || status === 'bad-answer' || status === 'not-cached');

  const mark =
    suppressOffline || status === 'ok' || (status === 'loading' && hasRead)
      ? null
      : !hasRead && (status === 'offline' || status === 'bad-answer')
        ? status === 'offline'
          ? 'offline · nothing cached for this month'
          : 'bad answer · nothing cached for this month'
        : STATUS_MARK[status];

  const activeAnchor = selectedDay ?? today;
  const isCurrentMonth = month.month === today.slice(0, 7);

  return (
    <section
      className={compact ? 'month-board month-board-compact' : 'month-board'}
      ref={boardRef}
      tabIndex={-1}
      aria-label="Month"
    >
      <div className="month-toolbar">
        {compact ? (
          <div className="month-compact-head" role="group" aria-label="Choose the month">
            <h2 className="month-range">{monthLabel(month.month)}</h2>
            <div className="month-compact-nav">
              {!isCurrentMonth ? (
                <button
                  type="button"
                  className="month-today-pill motion-press"
                  onClick={onThisMonth}
                  title="Jump to this month"
                >
                  This month
                </button>
              ) : null}
              <button
                type="button"
                className="month-icon-btn motion-press"
                onClick={onPrevMonth}
                aria-label="Previous month"
                title="Previous month"
              >
                ‹
              </button>
              <button
                type="button"
                className="month-icon-btn motion-press"
                onClick={onNextMonth}
                aria-label="Next month"
                title="Next month"
              >
                ›
              </button>
            </div>
          </div>
        ) : (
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
        )}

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

      {!suppressOffline && (status === 'offline' || status === 'bad-answer') ? (
        <button type="button" className="panel-button month-retry" onClick={onRetry}>
          Try again
        </button>
      ) : null}

      {/* The sentence line exists only for an empty month: held empty, it
          was a 17px gap under the toolbar on every other month. */}
      {emptyMonth ? (
        <p className="month-sentence" role="status" aria-live="polite">
          {`Nothing planned in ${monthLabel(month.month)} yet. A day gets a dot when it has entries.`}
        </p>
      ) : null}

      {/* No range note under the toolbar: it restated the month the heading
          already names («December 2026 · 1–31») above a grid whose first
          and last cells are those very days. The rail month never showed
          it either. */}

      <div className="month-scroll">
        <table className="month-grid" ref={gridRef} onKeyDown={onGridKeyDown}>
          <caption className="visually-hidden">
            {monthLabel(month.month)}. Each cell is one day: a filled cell is the
            selected day, a ring around the number is today, one dot means the day
            has entries, and the hollow bar against the solid bar is planned
            against worked. Select a day to open it and its note.
          </caption>
          <thead>
            <tr>
              {compact
                ? WEEKDAY_COMPACT.map((day) => (
                    <th key={day.full} scope="col" className="month-weekday-head">
                      <abbr title={day.full}>{day.short}</abbr>
                    </th>
                  ))
                : WEEKDAY_HEAD.map((label) => (
                    <th key={label} scope="col" className="month-weekday-head">
                      {label}
                    </th>
                  ))}
            </tr>
          </thead>
          <tbody>
            {weeks.map((week) => (
              <tr
                key={week[0]}
                className="month-week"
                data-active-week={week.includes(activeAnchor) ? 'true' : undefined}
              >
                {week.map((day) => (
                  <MonthCell
                    key={day}
                    entry={monthDayOf(month, day)}
                    scale={scale}
                    inMonth={isInMonth(day, month.month)}
                    before={isBeforeRecord(day)}
                    today={day === today}
                    selected={selectedDay != null && day === selectedDay}
                    onOpenDay={onOpenDay}
                  />
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Exactly the marks that exist, in grid order: the cell's fill
          (selected), the ring on its number (today), the dot in its head
          row (has entries), then its two bars (planned, worked). Sealed
          has no glyph to list — it only mutes — and a dimmed cell is the
          absence of marks, not a mark. */}
      {compact ? (
        <div className="month-compact-legend" aria-hidden="true">
          <span className="month-compact-legend-item">
            <span className="month-compact-swatch-day" />
            <span>Active day</span>
          </span>
          <span className="month-compact-legend-item">
            <span className="month-compact-swatch-week" />
            <span>Current week</span>
          </span>
        </div>
      ) : (
        <p className="month-legend mono">
          <span className="month-key" data-kind="selected" aria-hidden="true" /> selected
          <span className="month-key" data-kind="today" aria-hidden="true" /> today
          <span className="month-key" data-kind="entries" aria-hidden="true" /> has entries
          <span className="month-key" data-kind="planned" aria-hidden="true" /> planned
          <span className="month-key" data-kind="worked" aria-hidden="true" /> worked
        </p>
      )}
    </section>
  );
}

function MonthCell({
  entry,
  scale,
  inMonth,
  before,
  today,
  selected,
  onOpenDay,
}: {
  entry: MonthDay;
  scale: number;
  inMonth: boolean;
  before: boolean;
  today: boolean;
  selected: boolean;
  onOpenDay: (day: string) => void;
}) {
  const bars = cellBarFractions(entry.stats, scale, entry.known);
  const dayNumber = entry.day.slice(8, 10).replace(/^0/, '');

  /*
   * One mark per fact, applied everywhere the fact can appear. A cell that
   * is not interactive — outside this month, or before the first recorded
   * day — is dimmed and carries no marks at all: no ring, no fill, no dot,
   * no bars, whatever its payload says. Today and selected are therefore
   * only ever drawn on an interactive cell.
   */
  const interactive = inMonth && !before;
  const showToday = today && interactive;
  const showSelected = selected && interactive;
  const label = cellLabel(entry, {
    today: showToday,
    inMonth,
    before,
    selected: showSelected,
    interactive,
  });

  const head = (
    <span className="month-cell-head">
      <span className="month-cell-day mono">{dayNumber}</span>
      {interactive && entry.markedOff ? (
        <span className="month-off-mark" aria-hidden="true" />
      ) : null}
      {interactive && cellHasEntries(entry) ? (
        <span className="month-entries-dot" aria-hidden="true" />
      ) : null}
    </span>
  );

  return (
    <td
      className="month-cell"
      data-day={entry.day}
      data-in-month={inMonth ? 'true' : 'false'}
      data-today={showToday ? 'true' : undefined}
      data-selected={showSelected ? 'true' : undefined}
      data-sealed={interactive && entry.sealed ? 'true' : undefined}
      data-off={entry.markedOff ? 'true' : undefined}
      data-known={entry.known ? 'true' : 'false'}
      data-has-planned={entry.known && entry.stats.plannedMinutes > 0 ? 'true' : undefined}
      data-has-worked={entry.known && entry.stats.workedMinutes > 0 ? 'true' : undefined}
      data-before={before ? 'true' : undefined}
    >
      {interactive ? (
        <button
          type="button"
          className={MONTH_CELL_CLASS}
          data-day={entry.day}
          aria-label={label}
          aria-current={showSelected ? 'true' : undefined}
          onClick={() => onOpenDay(entry.day)}
        >
          {head}

          {/* Planned is the hollow bar, worked is the solid bar. Both share
              one scale, so a day that worked more than it planned reads
              longer instead of being capped at full. A day that was not
              read draws no bar fill at all. */}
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
      ) : (
        /* Dimmed and not interactive: no button to land on or open. The
           words a button would have carried stay for a reader browsing
           the grid, hidden but spoken. */
        <span className="month-cell-static">
          {head}
          <span className="visually-hidden">{label}</span>
        </span>
      )}
    </td>
  );
}
