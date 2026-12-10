import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { MonthDay, MonthPayload } from './api';
import {
  MONTH_CELL_CLASS,
  MonthBoard,
  cellDateLabel,
  cellLabel,
  type MonthBoardProps,
} from './MonthBoard';
import { monthCells, unknownMonthDay } from './month';

/**
 * Static markup is the first paint and the state surface: the grid must say what
 * is true before any effect has run. These tests read the empty, unread,
 * offline, sealed, noted, slipped and full states out of the HTML, and they
 * check the two marks that must never be confused: a day with nothing planned
 * and a day the page could not read.
 */

const DECEMBER = '2026-12';
const MONDAY = '2026-11-30';
const TODAY = '2026-12-04';
/** The Monday of the week containing 2026-12-04. */
const CURRENT_WEEK = MONDAY;

function cell(overrides: Partial<MonthDay> & { day: string }): MonthDay {
  return {
    known: true,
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
    currentWeekStart: CURRENT_WEEK,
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

describe('the month grid', () => {
  it('draws whole Monday-to-Sunday weeks around the month', () => {
    const html = render();
    expect(html).toContain('December 2026');
    // Seven weekday headings and a whole number of weeks of seven cells.
    for (const label of ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']) {
      expect(html).toContain(`>${label}</th>`);
    }
    expect(html.match(/month-cell-button/g)).toHaveLength(monthCells(DECEMBER).length);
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
    expect(html).toContain('1–31');
  });

  it('marks today and the current week, and nothing else', () => {
    const html = render();
    expect(html.match(/data-today="true"/g)).toHaveLength(1);
    // The week of 30 November is the current week: seven cells.
    expect(html.match(/data-current-week="true"/g)).toHaveLength(7);
    expect(html).toContain('today');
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
  });

  it('marks a sealed cell and a cell with a note', () => {
    const html = render({
      month: month({
        days: monthCells(DECEMBER).map((day) => {
          if (day === '2026-12-02') return cell({ day, sealed: true });
          if (day === '2026-12-03') return cell({ day, hasNote: true });
          return cell({ day });
        }),
      }),
    });
    expect(html.match(/data-sealed="true"/g)).toHaveLength(1);
    expect(html.match(/data-note="true"/g)).toHaveLength(1);
    expect(html).toContain('sealed, this week, open the day and its note');
    expect(html).toContain('has a note');
    // The note mark is a dot, not a word: one drawn mark, no text beside it.
    expect(html).toContain('class="month-cell-note"');
    expect(html).toContain('data-note-dot="true"');
    expect(html).not.toContain('>·</span>');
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
      // The muted cell is still a day: it keeps its button and its own label.
      expect(html).toContain(`data-day="${cell}"`);
      expect(html).toContain(cellDateLabel(cell));
    }
  });

  it('keeps the cells in grid order, so arrow keys have one path to follow', () => {
    const html = render();
    const days = [...html.matchAll(/class="month-cell-button" data-day="([^"]+)"/g)].map(
      (match) => match[1],
    );
    expect(days).toEqual(monthCells(DECEMBER));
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
        currentWeekStart: cells[0] ?? `${key}-01`,
      });
      expect(html.match(/month-cell-button/g)).toHaveLength(cells.length);
      expect(html.match(/data-in-month="true"/g)).toHaveLength(length);
      // The first column is always Monday: every seventh cell is a Monday.
      for (let index = 0; index < cells.length; index += 7) {
        expect(new Date(`${cells[index]}T12:00:00`).getDay()).toBe(1);
      }
      expect(new Date(`${cells[0]}T12:00:00`).getDay()).toBe(1);
    }
  });

  it('marks a day with a slip, once, however many blocks slipped', () => {
    const html = render({
      month: month({
        days: monthCells(DECEMBER).map((day) =>
          day === '2026-12-02' ? cell({ day, slips: 3, stats: { plannedMinutes: 60, workedMinutes: 5 } }) : cell({ day }),
        ),
      }),
    });
    expect(html.match(/class="month-slip-dot"/g)).toHaveLength(1);
    expect(html).toContain('3 slips');
    expect(html).toContain('data-slip="true"');
  });

  it('draws the weeks before the first recorded day as empty cells, not false zeros', () => {
    const html = render({
      month: month({
        firstRecordedDay: '2026-12-10',
        days: monthCells(DECEMBER).map((day) =>
          day === '2026-12-10'
            ? cell({ day, stats: { plannedMinutes: 60, workedMinutes: 30 } })
            : cell({ day, known: day >= '2026-12-10' }),
        ),
      }),
    });
    // The days before the record are marked as such and carry no bar track.
    expect(html).toContain('data-before="true"');
    expect(html).toContain('before the record begins');
    expect(html).not.toContain('0m planned, 0m worked, before the record');  });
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

describe('a cell is reachable and openable', () => {
  it('makes every cell a button, so the grid is walkable by keyboard', () => {
    const html = render();
    // The class is one constant: the arrow-key handler finds the focused cell by
    // exactly this name, so the markup and the selector cannot drift apart.
    expect(
      html.match(new RegExp(`<button type="button" class="${MONTH_CELL_CLASS}"`, 'g')),
    ).toHaveLength(monthCells(DECEMBER).length);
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
        inCurrentWeek: false,
      }),
    ).toContain('not read');

    expect(
      cellLabel(cell({ day: '2026-12-04' }), {
        today: false,
        inMonth: true,
        before: false,
        inCurrentWeek: false,
      }),
    ).toContain('0m planned, 0m worked');
  });

  it('says a neighbouring month is outside this month', () => {
    const label = cellLabel(cell({ day: '2026-11-30' }), {
      today: false,
      inMonth: false,
      before: false,
      inCurrentWeek: false,
    });
    expect(label).toContain('outside this month');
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
