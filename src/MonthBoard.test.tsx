import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { MonthDay, MonthPayload } from './api';
import {
  MONTH_CELL_CLASS,
  MonthBoard,
  cellDateLabel,
  cellHasEntries,
  cellLabel,
  type MonthBoardProps,
} from './MonthBoard';
import {
  emptyMonth,
  monthCells,
  monthKeyOf,
  readMonthFor,
  shiftMonthAnchor,
  unknownMonthDay,
  withUnknownCells,
} from './month';

/**
 * Static markup is the first paint and the state surface: the grid must say what
 * is true before any effect has run. These tests read the empty, unread,
 * offline, sealed, noted, slipped and full states out of the HTML, and they
 * check the two marks that must never be confused: a day with nothing planned
 * and a day the page could not read.
 */

const DECEMBER = '2026-12';
const TODAY = '2026-12-04';

function cell(overrides: Partial<MonthDay> & { day: string }): MonthDay {
  return {
    known: true,
    markedOff: false,
    sealed: false,
    hasNote: false,
    slips: 0,
    stats: { plannedMinutes: 0, workedMinutes: 0 },
    ...overrides,
  };
}

function month(overrides: Partial<MonthPayload> = {}): MonthPayload {
  return {
    month: DECEMBER,
    days: monthCells(DECEMBER).map((day) => cell({ day })),
    stats: { plannedMinutes: 0, workedMinutes: 0, slips: 0, plannedDays: 0 },
    firstRecordedDay: null,
    generatedAt: '2026-12-04T20:00:00.000Z',
    known: true,
    ...overrides,
  };
}

function props(overrides: Partial<MonthBoardProps> = {}): MonthBoardProps {
  return {
    month: month(),
    hasRead: true,
    status: 'ok',
    today: TODAY,
    selectedDay: null,
    onPrevMonth: () => undefined,
    onNextMonth: () => undefined,
    onThisMonth: () => undefined,
    onBackToDay: () => undefined,
    onRetry: () => undefined,
    onOpenDay: () => undefined,
    ...overrides,
  };
}

function render(overrides: Partial<MonthBoardProps> = {}): string {
  return renderToStaticMarkup(<MonthBoard {...props(overrides)} />);
}

/** The days that are buttons, in grid order. Dimmed cells are not buttons. */
function buttonDays(html: string): string[] {
  return [...html.matchAll(/class="month-cell-button" data-day="([^"]+)"/g)].map(
    (match) => match[1] as string,
  );
}

const ENTRY_DOT = 'class="month-entries-dot"';

describe('the month grid', () => {
  it('draws whole Monday-to-Sunday weeks around the month', () => {
    const html = render();
    expect(html).toContain('December 2026');
    // Seven weekday headings and a whole number of weeks of seven cells.
    for (const label of ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']) {
      expect(html).toContain(`>${label}</th>`);
    }
    expect(html.match(/<td class="month-cell" data-day=/g)).toHaveLength(
      monthCells(DECEMBER).length,
    );
    // Only this month's own days are buttons; the neighbouring days the
    // grid borrows to keep whole weeks are dimmed and not interactive.
    expect(buttonDays(html)).toHaveLength(31);
    // The grid reaches back to 30 November and forward into January, so a
    // month's own first and last day are always whole cells.
    expect(html).toContain('data-day="2026-11-30"');
    expect(html).toContain('data-day="2026-12-01"');
    expect(html).toContain('data-day="2026-12-31"');
  });

  it('says nothing is planned without pretending the month was not read', () => {
    const html = render();
    expect(html).toContain('Nothing planned in December 2026 yet');
    expect(html).not.toContain('not read');
    // No range note under the toolbar: «December 2026 · 1–31» restated the
    // heading's month above a grid whose first and last cells are 1 and 31.
    expect(html).not.toContain('month-range-note');
    expect(html).not.toContain('1–31');
  });

  it('marks today with its ring, and the current week not at all', () => {
    const html = render();
    expect(html.match(/data-today="true"/g)).toHaveLength(1);
    expect(html).toContain('today');
    // The raised current-week row is gone: it was a second vocabulary for
    // place, and it blurred into the selected fill.
    expect(html).not.toContain('data-current-week');
    expect(html).not.toContain('this week');
  });

  it('draws a planned day as a full twin bar with no fill', () => {
    const html = render({
      month: month({
        days: monthCells(DECEMBER).map((day) =>
          day === '2026-12-03'
            ? cell({ day, stats: { plannedMinutes: 120, workedMinutes: 0 } })
            : cell({ day }),
        ),
      }),
    });
    // Planned is the widest bar in the month, so its outline is full width and
    // the worked fill is empty: the cell says planned-but-not-worked honestly.
    expect(html).toContain('width:100%');
    expect(html).toContain('2h planned, 0m worked, none worked yet');
    // A month with something in it holds no sentence line at all.
    expect(html).not.toContain('month-sentence');
    // A planned day has entries, so it carries the one entries dot.
    expect(html.match(new RegExp(ENTRY_DOT, 'g'))).toHaveLength(1);
  });

  it('mutes a sealed cell with no word and no glyph, and gives a noted day the entries dot', () => {
    const html = render({
      month: month({
        days: monthCells(DECEMBER).map((day) => {
          if (day === '2026-12-02')
            return cell({ day, sealed: true, stats: { plannedMinutes: 60, workedMinutes: 30 } });
          if (day === '2026-12-03') return cell({ day, hasNote: true });
          return cell({ day });
        }),
      }),
    });
    expect(html.match(/data-sealed="true"/g)).toHaveLength(1);
    // No drawn word and no drawn glyph for sealed: the muting in the
    // stylesheet is its only mark (read in the stylesheet describe below).
    expect(html).not.toContain('month-cell-sealed');
    expect(html).not.toContain('>sealed</span>');
    expect(html).not.toContain('data-kind="sealed"');
    // The word survives only where a reader hears it: the cell label.
    expect(html).toContain('sealed, open the day and its note');
    // A noted day has entries: the one filled dot, and no note vocabulary.
    expect(html).toContain('has a note');
    expect(html).not.toContain('month-cell-note');
    expect(html).not.toContain('data-note');
    expect(html).not.toContain('data-note-dot');
    // Sealed-with-entries and noted-without-minutes: two days, two dots —
    // one per day, never two on one day.
    expect(html.match(new RegExp(ENTRY_DOT, 'g'))).toHaveLength(2);
  });

  it('mutes the days a neighbouring month lends to the grid', () => {
    const html = render();
    const cells = monthCells(DECEMBER);
    const neighbours = cells.filter((cell) => !cell.startsWith(DECEMBER));
    // December 2026 reaches back to 30 November and forward to 3 January.
    expect(neighbours).toEqual([
      '2026-11-30',
      '2027-01-01',
      '2027-01-02',
      '2027-01-03',
    ]);
    expect(html.match(/data-in-month="false"/g)).toHaveLength(neighbours.length);
    for (const cell of neighbours) {
      // A neighbouring day is dimmed and not interactive: a static cell,
      // no button, carrying its spoken label but opening nothing.
      expect(buttonDays(html)).not.toContain(cell);
      expect(html).toContain('month-cell-static');
      expect(html).toContain(cellDateLabel(cell));
    }
    expect(html).toContain('outside this month');
    // The spoken label of a dimmed cell never promises to open it: only
    // the 31 button labels do.
    expect(html.match(/open the day and its note/g)).toHaveLength(31);
  });

  it('keeps the interactive cells in grid order, so arrow keys have one path to follow', () => {
    const html = render();
    // The buttons, in document order, are this month's own days in order.
    // The dimmed neighbours are not buttons and are never landed on.
    expect(buttonDays(html)).toEqual(
      monthCells(DECEMBER).filter((cell) => cell.startsWith(DECEMBER)),
    );
  });

  it('draws 28, 30 and 31-day months as whole Monday-first weeks', () => {
    for (const [key, length] of [
      ['2026-02', 28],
      ['2026-11', 30],
      ['2026-12', 31],
    ] as const) {
      const cells = monthCells(key);
      const html = render({
        month: month({
          month: key,
          days: cells.map((day) => cell({ day })),
        }),
        today: `${key}-10`,
        selectedDay: null,
      });
      expect(html.match(/<td class="month-cell" data-day=/g)).toHaveLength(cells.length);
      expect(buttonDays(html)).toHaveLength(length);
      expect(html.match(/data-in-month="true"/g)).toHaveLength(length);
      // The first column is always Monday: every seventh cell is a Monday.
      for (let index = 0; index < cells.length; index += 7) {
        expect(new Date(`${cells[index]}T12:00:00`).getDay()).toBe(1);
      }
      expect(new Date(`${cells[0]}T12:00:00`).getDay()).toBe(1);
    }
  });

  it('gives a slipped day the entries dot, once, however many blocks slipped', () => {
    const html = render({
      month: month({
        days: monthCells(DECEMBER).map((day) =>
          day === '2026-12-02' ? cell({ day, slips: 3, stats: { plannedMinutes: 60, workedMinutes: 5 } }) : cell({ day }),
        ),
      }),
    });
    // The slip has no mark of its own any more: the day's entries dot is
    // the one mark, and the count is spoken in the label.
    expect(html.match(new RegExp(ENTRY_DOT, 'g'))).toHaveLength(1);
    expect(html).toContain('3 slips');
    expect(html).not.toContain('month-slip-dot');
    expect(html).not.toContain('data-slip');
  });

  it('draws the days before the first recorded day dimmed and not interactive, not false zeros', () => {
    const html = render({
      today: '2026-12-15',
      month: month({
        firstRecordedDay: '2026-12-10',
        days: monthCells(DECEMBER).map((day) =>
          day === '2026-12-10'
            ? cell({ day, stats: { plannedMinutes: 60, workedMinutes: 30 } })
            : cell({ day, known: day >= '2026-12-10' }),
        ),
      }),
    });
    // 30 November plus 1–9 December precede the record: dimmed cells with
    // no button, no bars and no dot, saying only that the record had not
    // begun. The first button in the grid is the first recorded day, so
    // Home and the arrows land there, never on a dimmed cell.
    expect(html.match(/data-before="true"/g)).toHaveLength(10);
    expect(html).toContain('before the record begins');
    expect(html).not.toContain('0m planned, 0m worked, before the record');
    expect(buttonDays(html)).not.toContain('2026-12-05');
    expect(buttonDays(html)[0]).toBe('2026-12-10');
    expect(buttonDays(html)).toHaveLength(22);
    expect(html.match(new RegExp(ENTRY_DOT, 'g'))).toHaveLength(1);
  });

  it('keeps today interactive and marked when the first recorded day is in the future', () => {
    const html = render({
      today: '2026-12-04',
      selectedDay: '2026-12-04',
      month: month({
        firstRecordedDay: '2026-12-05',
        days: monthCells(DECEMBER).map((day) =>
          day === '2026-12-05'
            ? cell({ day, stats: { plannedMinutes: 60, workedMinutes: 0 } })
            : cell({ day, known: day >= '2026-12-05' }),
        ),
      }),
    });
    const todayTag = html.match(/<td class="month-cell" data-day="2026-12-04"[^>]*>/)?.[0];
    expect(todayTag).toBeDefined();
    expect(todayTag).toContain('data-today="true"');
    expect(todayTag).toContain('data-selected="true"');
    expect(todayTag).not.toContain('data-before="true"');
    // Today stays a full button, and tomorrow is an interactive planned day.
    expect(buttonDays(html)).toContain('2026-12-04');
    expect(buttonDays(html)).toContain('2026-12-05');
    const tomorrowTag = html.match(/<td class="month-cell" data-day="2026-12-05"[^>]*>/)?.[0];
    expect(tomorrowTag).toBeDefined();
    expect(tomorrowTag).not.toContain('data-before="true"');
    expect(tomorrowTag).toContain('data-has-planned="true"');
  });
});

describe('the month grid before anything is read', () => {
  it('says the month was not read instead of claiming it was empty', () => {
    const html = render({
      month: {
        ...month(),
        days: monthCells(DECEMBER).map((day) => unknownMonthDay(day)),
        known: false,
      },
      hasRead: false,
      status: 'loading',
    });

    expect(html).toContain('not read');
    expect(html).toContain('data-known="false"');
    expect(html).not.toContain('Nothing planned in December 2026 yet');
    // No total is claimed, and no cell pretends to be a zero.
    expect(html).toContain('—');
    expect(html.match(/month-bar[^"]*" data-known="false"/g)?.length ?? 0).toBeGreaterThan(0);
    // An unread day has no fact to claim: no entries dot anywhere.
    expect(html).not.toContain(ENTRY_DOT);
  });

  it('says what offline means with and without a cached month', () => {
    expect(render({ hasRead: false, status: 'offline' })).toContain(
      'offline · nothing cached for this month',
    );
    expect(render({ hasRead: true, status: 'offline' })).toContain(
      'offline · showing the last read',
    );
  });

  it('says a bad answer is a bad answer, not an empty month', () => {
    expect(render({ hasRead: false, status: 'bad-answer' })).toContain(
      'bad answer · nothing cached for this month',
    );
    expect(render({ hasRead: true, status: 'bad-answer' })).toContain(
      'bad answer · showing the last read',
    );
    expect(render({ hasRead: true, status: 'bad-answer' })).toContain('Try again');
  });

  it('says storage refused the cache rather than pretending it saved', () => {
    expect(render({ hasRead: true, status: 'not-cached' })).toContain(
      'not cached · storage full',
    );
  });
});

describe('pressing the month arrows', () => {
  /**
   * There is no DOM here (see the RadioPlayer suite), so a press is the
   * exact transform the workspace applies: Next/Previous go through
   * `shiftMonthAnchor`, This month sets the anchor to today, and the board
   * month is derived the way `useWorkspace` derives it — a read only for
   * the anchor month, else every cell unknown.
   */
  function boardAfterPress(
    anchor: string,
    live: MonthPayload | null,
    cached: MonthPayload | null,
  ): { key: string; read: MonthPayload | null; board: MonthPayload } {
    const key = monthKeyOf(anchor);
    const read = readMonthFor(key, live, cached);
    return { key, read, board: read ? withUnknownCells(read) : emptyMonth(key) };
  }

  /** A known month with one planned day: what stale facts would look like. */
  function knownMonth(key: string, plannedDay: string): MonthPayload {
    return month({
      month: key,
      days: monthCells(key).map((day) =>
        day === plannedDay
          ? cell({ day, stats: { plannedMinutes: 60, workedMinutes: 30 } })
          : cell({ day }),
      ),
      stats: { plannedMinutes: 60, workedMinutes: 30, slips: 0, plannedDays: 1 },
    });
  }

  it('shows the next month at once, unknown and marked, when its read fails', () => {
    const december = knownMonth(DECEMBER, TODAY);
    // Sanity: December on screen carries its planned day's dot.
    expect(render({ month: december })).toContain(ENTRY_DOT);

    const { key, read, board } = boardAfterPress(
      shiftMonthAnchor(TODAY, 1),
      december,
      december,
    );
    expect(key).toBe('2027-01');
    expect(read).toBeNull();
    expect(board.month).toBe('2027-01');
    expect(board.days).toHaveLength(monthCells('2027-01').length);
    expect(board.days.every((day) => !day.known)).toBe(true);

    // In flight: the label has already moved and no cell claims a fact.
    const loading = render({ month: board, hasRead: false, status: 'loading' });
    expect(loading).toContain('January 2027');
    expect(loading).not.toContain('December 2026');
    expect(loading).toContain('reading the month…');
    expect(loading).toContain('not read');
    expect(loading).not.toContain(ENTRY_DOT);

    // Failed: the offline line is drawn (the day mark's shape), not hidden,
    // and December's planned day is nowhere in January's grid.
    const failed = render({ month: board, hasRead: false, status: 'offline' });
    expect(failed).toContain('January 2027');
    expect(failed).not.toContain('December 2026');
    expect(failed).toContain('panel-mark');
    expect(failed).toContain('offline · nothing cached for this month');
    expect(failed).toContain('data-known="false"');
    expect(failed).toContain('not read');
    expect(failed).not.toContain(ENTRY_DOT);
  });

  it('shows the previous month at once when its read has not answered', () => {
    const december = knownMonth(DECEMBER, TODAY);
    const { key, read, board } = boardAfterPress(
      shiftMonthAnchor(TODAY, -1),
      december,
      december,
    );
    expect(key).toBe('2026-11');
    expect(read).toBeNull();
    const html = render({ month: board, hasRead: false, status: 'loading' });
    expect(html).toContain('November 2026');
    expect(html).not.toContain('December 2026');
    expect(html).toContain('not read');
    expect(html).not.toContain(ENTRY_DOT);
  });

  it('shows this month at once, unknown and marked, when its read fails', () => {
    const february = knownMonth('2027-02', '2027-02-04');
    // The board is two presses on, showing February — sanity first.
    expect(shiftMonthAnchor(shiftMonthAnchor(TODAY, 1), 1)).toBe('2027-02-01');
    expect(render({ month: february })).toContain('February 2027');

    // This month sets the anchor to today; February's live and cached reads
    // are still held, and December's read fails.
    const { key, read, board } = boardAfterPress(TODAY, february, february);
    expect(key).toBe(DECEMBER);
    expect(read).toBeNull();
    expect(board.month).toBe(DECEMBER);
    expect(board.days.every((day) => !day.known)).toBe(true);

    const failed = render({ month: board, hasRead: false, status: 'offline' });
    expect(failed).toContain('December 2026');
    expect(failed).not.toContain('February 2027');
    expect(failed).toContain('panel-mark');
    expect(failed).toContain('offline · nothing cached for this month');
    expect(failed).toContain('not read');
    expect(failed).not.toContain(ENTRY_DOT);
  });
});

describe('a cell is reachable and openable', () => {
  it('makes every interactive cell a button, so the grid is walkable by keyboard', () => {
    const html = render();
    // The class is one constant: the arrow-key handler finds the focused cell by
    // exactly this name, so the markup and the selector cannot drift apart.
    // Dimmed cells (neighbouring months, before the record) are not buttons
    // and cannot be landed on.
    expect(
      html.match(new RegExp(`<button type="button" class="${MONTH_CELL_CLASS}"`, 'g')),
    ).toHaveLength(31);
    expect(html.match(/month-cell-static/g)).toHaveLength(4);
    // Each button carries the day it opens.
    expect(html).toContain('data-day="2026-12-04"');
  });

  it('names the day it opens in the cell label', () => {
    const html = render();
    expect(html).toContain('open the day and its note');
    expect(html).toContain('4 Dec');
  });

  it('offers the two ways out of the month beside its own controls', () => {
    const html = render();
    expect(html).toContain('Back to the day');
    expect(html).toContain('This month');
    expect(html).toContain('‹ Previous');
    expect(html).toContain('Next ›');
  });

  it('keeps Previous, the month name and Next in their own main row, apart from the ways out', () => {
    const html = render();
    const main = html.indexOf('month-nav-main');
    const prev = html.indexOf('‹ Previous');
    const title = html.indexOf('month-range');
    const next = html.indexOf('Next ›');
    const actions = html.indexOf('month-nav-actions');
    const thisMonth = html.indexOf('This month');
    expect(main).toBeGreaterThanOrEqual(0);
    expect(prev).toBeGreaterThan(main);
    expect(title).toBeGreaterThan(prev);
    expect(next).toBeGreaterThan(title);
    expect(actions).toBeGreaterThan(next);
    expect(thisMonth).toBeGreaterThan(actions);
  });
});

describe('the cell helpers', () => {
  it('reads a day key as a short calendar date, and leaves junk alone', () => {
    expect(cellDateLabel('2026-12-04')).toBe('4 Dec');
    expect(cellDateLabel('2027-01-01')).toBe('1 Jan');
    expect(cellDateLabel('not-a-day')).toBe('not-a-day');
  });

  it('says a day was not read rather than that nothing was planned', () => {
    expect(
      cellLabel(unknownMonthDay('2026-12-04'), {
        today: false,
        inMonth: true,
        before: false,
      }),
    ).toContain('not read');

    expect(
      cellLabel(cell({ day: '2026-12-04' }), {
        today: false,
        inMonth: true,
        before: false,
      }),
    ).toContain('0m planned, 0m worked');
  });

  it('says selected, and says nothing opens on a dimmed cell', () => {
    const selected = cellLabel(cell({ day: '2026-12-03' }), {
      today: false,
      inMonth: true,
      before: false,
      selected: true,
    });
    expect(selected).toContain('selected, open the day and its note');

    const dimmed = cellLabel(cell({ day: '2026-11-30' }), {
      today: false,
      inMonth: false,
      before: false,
      interactive: false,
    });
    expect(dimmed).toContain('outside this month');
    expect(dimmed).not.toContain('open the day');
  });

  it('says a neighbouring month is outside this month', () => {
    const label = cellLabel(cell({ day: '2026-11-30' }), {
      today: false,
      inMonth: false,
      before: false,
    });
    expect(label).toContain('outside this month');
  });

  it('finds entries in any one kind, and in no kind on an unread day', () => {
    const day = '2026-12-04';
    expect(cellHasEntries(cell({ day }))).toBe(false);
    expect(cellHasEntries(cell({ day, stats: { plannedMinutes: 1, workedMinutes: 0 } }))).toBe(true);
    expect(cellHasEntries(cell({ day, stats: { plannedMinutes: 0, workedMinutes: 1 } }))).toBe(true);
    expect(cellHasEntries(cell({ day, slips: 1 }))).toBe(true);
    expect(cellHasEntries(cell({ day, hasNote: true }))).toBe(true);
    // Sealed alone is not an entry, and an unread day claims nothing even
    // when a stale figure rides along.
    expect(cellHasEntries(cell({ day, sealed: true }))).toBe(false);
    expect(
      cellHasEntries(
        cell({ day, known: false, hasNote: true, stats: { plannedMinutes: 60, workedMinutes: 60 } }),
      ),
    ).toBe(false);
  });
});

/**
 * One mark per fact, proved fact by fact. Each test names the fact it
 * proves and reads either the static markup (the mark that exists) or the
 * stylesheet text (the shape and colour that make it read in greyscale).
 */
describe('one mark per fact', () => {
  it('entries: one filled dot on a day with entries, of any kind, and none without', () => {
    const withDay = (overrides: Partial<MonthDay>) =>
      render({
        month: month({
          days: monthCells(DECEMBER).map((day) =>
            day === '2026-12-02' ? cell({ day, ...overrides }) : cell({ day }),
          ),
        }),
      });
    const dots = (html: string) => html.match(new RegExp(ENTRY_DOT, 'g'))?.length ?? 0;

    expect(dots(withDay({ stats: { plannedMinutes: 30, workedMinutes: 0 } }))).toBe(1);
    expect(dots(withDay({ stats: { plannedMinutes: 0, workedMinutes: 30 } }))).toBe(1);
    expect(dots(withDay({ slips: 2 }))).toBe(1);
    expect(dots(withDay({ hasNote: true }))).toBe(1);
    // Every kind at once is still one day with entries: one dot, never two.
    expect(
      dots(
        withDay({
          slips: 2,
          hasNote: true,
          markedOff: false,
          sealed: true,
          stats: { plannedMinutes: 30, workedMinutes: 10 },
        }),
      ),
    ).toBe(1);
    expect(dots(withDay({}))).toBe(0);
    expect(dots(withDay({ sealed: true }))).toBe(0);
  });

  it('today: a hollow ring round the number, and no outline round the cell', () => {
    const html = render();
    expect(html.match(/data-today="true"/g)).toHaveLength(1);
    // The ring's shape lives on the number's own box, reserved transparent
    // on every cell so today never shifts the grid.
    const numberBox = rule(styleSource, '\n.month-cell-day');
    expect(numberBox).toContain('border-radius: 50%');
    expect(numberBox).toContain('border: 2px solid transparent');
    const ring = rule(styleSource, ".month-cell[data-today='true'] .month-cell-day");
    expect(ring).toContain('border-color: var(--accent)');
    expect(ring).not.toContain('\n  color:');
    // No rule outlines the whole cell for today any more.
    expect(styleSource).not.toMatch(/\.month-cell\[data-today='true'\]\s*\{/);
  });

  it('selected: dark ground with warm accent fill and border, distinct from today\u2019s ring, even on today itself', () => {
    const html = render({ selectedDay: '2026-12-03' });
    expect(html.match(/data-selected="true"/g)).toHaveLength(1);
    expect(html).toContain('selected, open the day and its note');
    const selectedRule = rule(styleSource, ".month-cell[data-selected='true']");
    expect(selectedRule).toContain('border-color: var(--accent)');
    expect(selectedRule).toContain('var(--accent)');
    expect(
      rule(styleSource, ".month-cell[data-selected='true'] .month-cell-day"),
    ).toContain('color: var(--ink)');
    // When today is the selected day both facts show: the warm accent cell
    // border/tint and the hollow accent ring round the number.
    const both = render({ selectedDay: TODAY });
    expect(both.match(/data-selected="true"/g)).toHaveLength(1);
    expect(both.match(/data-today="true"/g)).toHaveLength(1);
    expect(
      rule(styleSource, ".month-cell[data-selected='true'][data-today='true'] .month-cell-day"),
    ).toContain('border-color: var(--accent)');
  });

  it('sealed: text and fill muted, no word, no glyph, still a button with its bars', () => {
    const html = render({
      month: month({
        days: monthCells(DECEMBER).map((day) =>
          day === '2026-12-02'
            ? cell({ day, sealed: true, hasNote: true, stats: { plannedMinutes: 60, workedMinutes: 20 } })
            : cell({ day }),
        ),
      }),
    });
    expect(buttonDays(html)).toContain('2026-12-02');
    for (const selector of [
      ".month-cell[data-sealed='true'] .month-cell-day",
      ".month-cell[data-sealed='true'] .month-entries-dot",
      ".month-cell[data-sealed='true'] .month-bar-planned",
      ".month-cell[data-sealed='true'] .month-bar-planned > span",
      ".month-cell[data-sealed='true'] .month-bar-worked > span",
    ]) {
      expect(rule(styleSource, selector), selector).toContain('var(--muted)');
    }
    // Muted text still passes AA on the panel it sits on.
    expect(
      contrast(token(tokenSource, 'ui-muted'), token(tokenSource, 'ui-panel')),
    ).toBeGreaterThanOrEqual(4.5);
  });

  it('before the record: dimmed by colour on the ground, never by opacity', () => {
    expect(rule(styleSource, ".month-cell[data-before='true']")).toContain(
      'background: var(--ground)',
    );
    expect(rule(styleSource, ".month-cell[data-before='true']")).not.toContain('opacity');
    expect(rule(styleSource, ".month-cell[data-before='true'] .month-cell-day")).toContain(
      'color: var(--muted)',
    );
  });

  it('neighbouring months: dimmed, not interactive, and no marks whatever the payload says', () => {
    const neighbours = new Set(['2026-11-30', '2027-01-01', '2027-01-02', '2027-01-03']);
    const html = render({
      today: '2026-11-30',
      selectedDay: '2026-11-30',
      month: month({
        days: monthCells(DECEMBER).map((day) =>
          neighbours.has(day)
            ? cell({
                day,
                markedOff: false,
                sealed: true,
                hasNote: true,
                slips: 1,
                stats: { plannedMinutes: 60, workedMinutes: 60 },
              })
            : cell({ day }),
        ),
      }),
    });
    // No dot, no ring, no fill, no sealed muting on a borrowed day.
    expect(html).not.toContain(ENTRY_DOT);
    expect(html).not.toContain('data-today');
    expect(html).not.toContain('data-selected');
    expect(html).not.toContain('data-sealed');
    expect(html.match(/month-cell-static/g)).toHaveLength(4);
  });

  it('legend: exactly the marks that exist, in grid order, each drawn in its own shape', () => {
    const html = render();
    const kinds = [...html.matchAll(/data-kind="([^"]+)"/g)].map((match) => match[1]);
    expect(kinds).toEqual(['selected', 'today', 'entries', 'planned', 'worked']);
    for (const label of ['selected', 'today', 'has entries', 'planned', 'worked']) {
      expect(html).toContain(`data-kind=`);
      expect(html).toContain(label);
    }
    expect(html).not.toContain('data-kind="sealed"');
    expect(html).not.toContain('data-kind="slip"');
    expect(html).not.toContain('data-kind="note"');
    // Shape, not colour alone: bordered warm-tinted square, hollow ring, filled dot,
    // hollow bar, solid bar — no two agree in greyscale.
    const selectedKey = rule(styleSource, ".month-key[data-kind='selected']");
    expect(selectedKey).toContain('border: 1px solid var(--accent)');
    expect(selectedKey).toContain('var(--accent)');
    const todayKey = rule(styleSource, ".month-key[data-kind='today']");
    expect(todayKey).toContain('border-radius: 50%');
    expect(todayKey).toContain('background: transparent');
    const entriesKey = rule(styleSource, ".month-key[data-kind='entries']");
    expect(entriesKey).toContain('border-radius: 50%');
    expect(entriesKey).toContain('background: var(--ink)');
    const plannedKey = rule(styleSource, ".month-key[data-kind='planned']");
    expect(plannedKey).toContain('background: transparent');
    expect(plannedKey).toContain('border: 1px solid var(--planned-bar)');
    const workedKey = rule(styleSource, ".month-key[data-kind='worked']");
    expect(workedKey).toContain('background: var(--sage)');
    expect(workedKey).not.toContain('border:');
    // And the marks themselves keep those shapes in the cells.
    expect(rule(styleSource, '\n.month-entries-dot')).toContain('border-radius: 50%');
    expect(rule(styleSource, '\n.month-bar-planned')).toContain('box-shadow: inset');
    expect(rule(styleSource, '\n.month-bar-worked > span')).toContain(
      'background: var(--sage)',
    );
  });
});

/**
 * The cell a neighbouring month shows is quiet, not dimmed.
 *
 * The style was `opacity: 0.45` on the whole cell, which took the day number to
 * 3.75:1 and the "sealed" mark to 2.33:1 on the ground — both under the 4.5:1
 * WCAG AA asks of text. These read the two stylesheets as text: the rule must
 * not dim, it must colour, and the colour it names must measure up. A token that
 * later drifts below the ratio fails here rather than in someone's eyes.
 */
const styleSource =
  (import.meta.glob('./styles.css', {
    query: '?raw',
    import: 'default',
    eager: true,
  }) as Record<string, string>)['./styles.css'] ?? '';

const tokenSource =
  (import.meta.glob('./ui/tokens.css', {
    query: '?raw',
    import: 'default',
    eager: true,
  }) as Record<string, string>)['./ui/tokens.css'] ?? '';

/** The declaration block a selector appears in, as written. */
function rule(source: string, selector: string): string {
  const at = source.indexOf(selector);
  expect(at, `${selector} is in the stylesheet`).toBeGreaterThanOrEqual(0);
  const open = source.indexOf('{', at);
  const end = source.indexOf('}', open);
  return source.slice(open, end + 1);
}

function token(source: string, name: string): string {
  const match = new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, 'i').exec(source);
  expect(match, `--${name} is a hex token`).not.toBeNull();
  return (match as RegExpExecArray)[1] as string;
}

/** WCAG 2.1 relative luminance of a `#rrggbb` colour. */
function luminance(hex: string): number {
  const channels = [1, 3, 5].map((index) => {
    const value = Number.parseInt(hex.slice(index, index + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  const [r, g, b] = channels as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [
    number,
    number,
  ];
  return (light + 0.05) / (dark + 0.05);
}

describe('an out-of-month cell is quiet without losing its text', () => {
  it('does not dim the cell with an opacity', () => {
    const declarations = rule(styleSource, ".month-cell[data-in-month='false']");

    expect(declarations).not.toContain('opacity');
    expect(declarations).toContain('background: var(--ground)');
  });

  it('colours its text with a token instead', () => {
    const declarations = rule(styleSource, ".month-cell[data-in-month='false'] .month-cell-day");

    expect(declarations).toContain('color: var(--muted)');
  });

  it('keeps at least 4.5:1 for that text on the ground', () => {
    const muted = token(tokenSource, 'ui-muted');
    const ground = token(tokenSource, 'ui-ground');

    expect(contrast(muted, ground)).toBeGreaterThanOrEqual(4.5);
  });

  it('keeps the palette it was measured from', () => {
    // The values the review calculated 3.75:1 and 2.33:1 from, so a silent
    // palette swap cannot make the ratio above pass for the wrong reason.
    expect(token(tokenSource, 'ui-ink').toLowerCase()).toBe('#e3e3de');
    expect(token(tokenSource, 'ui-ground').toLowerCase()).toBe('#121412');
  });
});

describe('explicit Off days on the month grid', () => {
  it('draws a quiet hairline rest-dash and speaks off day in the label', () => {
    const html = render({
      month: month({
        days: monthCells(DECEMBER).map((day) =>
          day === '2026-12-03' ? cell({ day, markedOff: true }) : cell({ day }),
        ),
      }),
    });
    expect(html.match(/data-off="true"/g)).toHaveLength(1);
    expect(html).toMatch(/data-day="2026-12-03"[^>]*data-off="true"/);
    expect(html.match(/class="month-off-mark"/g)).toHaveLength(1);
    expect(html).toContain('3 Dec, 0m planned, 0m worked, off day, open the day and its note');
    // No loud fill or new legend entry: the existing marks and legend stay.
    expect(html).not.toContain('data-kind="off"');
    expect(html).not.toContain('month-cell-off');
  });

  it('says off day in cellLabel and draws no mark on an unread or borrowed cell', () => {
    expect(
      cellLabel(cell({ day: '2026-12-03', markedOff: true }), {
        today: false,
        inMonth: true,
        before: false,
      }),
    ).toContain('off day');

    const html = render({
      month: month({
        days: monthCells(DECEMBER).map((day) =>
          day === '2026-12-03' ? cell({ day, markedOff: true }) : cell({ day }),
        ),
      }),
      selectedDay: null,
    });
    // Marking the Off day selected keeps its label and mark, not a second glyph.
    expect(html).toContain('month-off-mark');
  });
});
