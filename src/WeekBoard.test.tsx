import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { BacklogItem, DayBlock, Idea, WeekDay, WeekPayload } from './api';
import { copyPlanRefusal } from './week';
import {
  CopyPlanConfirm,
  WeekBoard,
  type CopyPlanConfirmProps,
  type WeekBoardProps,
} from './WeekBoard';

/**
 * Static markup is the first paint and the state surface: the board must say
 * what is true before any effect has run. These tests read the empty, loading,
 * offline, sealed, full and refused states out of the HTML, and they check the
 * two refusals the copy form answers without a round trip.
 */

const MONDAY = '2026-11-30';
const TUESDAY = '2026-12-01';
const WEDNESDAY = '2026-12-02';

function block(overrides: Partial<DayBlock> = {}): DayBlock {
  const startMin = overrides.startMin ?? 540;
  const endMin = overrides.endMin ?? 600;
  return {
    id: 'block-a',
    taskId: null,
    ideaId: null,
    day: WEDNESDAY,
    startMin,
    endMin,
    title: 'Deep work',
    conflict: false,
    plannedMinutes: endMin - startMin,
    workedMinutes: 0,
    coverage: 0,
    outcome: 'missed',
    ...overrides,
  };
}

function day(overrides: Partial<WeekDay> & { day: string }): WeekDay {
  return {
    markedOff: false,
    sealed: false,
    blocks: [],
    stats: { plannedMinutes: 0, workedMinutes: 0 },
    ...overrides,
  };
}

function week(days: WeekDay[]): WeekPayload {
  return {
    start: days[0]?.day ?? MONDAY,
    end: days[days.length - 1]?.day ?? '2026-12-06',
    days,
    stats: { plannedMinutes: 0, workedMinutes: 0 },
    generatedAt: '2026-12-04T20:00:00.000Z',
  };
}

const emptyWeek = week([
  '2026-11-30',
  '2026-12-01',
  '2026-12-02',
  '2026-12-03',
  '2026-12-04',
  '2026-12-05',
  '2026-12-06',
].map((entry) => day({ day: entry })));

function props(overrides: Partial<WeekBoardProps> = {}): WeekBoardProps {
  return {
    week: emptyWeek,
    hasRead: true,
    status: 'ok',
    today: WEDNESDAY,
    now: new Date(2026, 11, 2, 12, 0, 0),
    ideas: [] as Idea[],
    ideasStatus: 'ok',
    backlog: [] as BacklogItem[],
    backlogStatus: 'ok',
    onBackToDay: () => undefined,
    onOpenDay: () => undefined,
    onPrevWeek: () => undefined,
    onNextWeek: () => undefined,
    onThisWeek: () => undefined,
    onRetry: () => undefined,
    onMoveBlock: async () => ({ ok: true }),
    onCopyPlan: async () => ({ ok: true, copied: 0 }),
    onRescheduleBacklog: async () => {
      throw new Error('not used');
    },
    onRetryBacklog: () => undefined,
    onPickIdea: async () => {
      throw new Error('not used');
    },
    ...overrides,
  };
}

function render(overrides: Partial<WeekBoardProps> = {}): string {
  return renderToStaticMarkup(<WeekBoard {...props(overrides)} />);
}

describe('the week board, before anything is read', () => {
  it('draws seven columns and says the week was not read', () => {
    const html = render({ hasRead: false, status: 'loading', week: emptyWeek });

    // Seven columns, Monday first, each labelled by its day key.
    expect(html).toContain('data-week-day="2026-11-30"');
    expect(html).toContain('data-week-day="2026-12-06"');
    expect(html.match(/data-week-day=/g)).toHaveLength(7);
    expect(html).toContain('Mon');
    expect(html).toContain('Sun');
    // It does not claim an empty week, it says it has not read one.
    expect(html).toContain('not read');
    expect(html).not.toContain('Nothing planned this week yet');
    // Nor does it claim a total.
    expect(html).toContain('—');
  });

  it('says what offline means with and without a cached week', () => {
    const nothing = render({ hasRead: false, status: 'offline' });
    expect(nothing).toContain('offline · nothing cached for this week');

    const cached = render({ hasRead: true, status: 'offline' });
    expect(cached).toContain('offline · showing the last read');
  });

  it('says a bad answer is a bad answer, not an empty week', () => {
    expect(render({ hasRead: false, status: 'bad-answer' })).toContain(
      'bad answer · nothing cached for this week',
    );
    expect(render({ hasRead: true, status: 'bad-answer' })).toContain(
      'bad answer · showing the last read',
    );
  });

  it('says storage refused the cache rather than pretending it saved', () => {
    expect(render({ hasRead: true, status: 'not-cached' })).toContain(
      'not cached · storage full',
    );
  });
});

describe('the week board, with a read', () => {
  it('writes the empty state as a sentence, not a spinner', () => {
    const html = render({ week: emptyWeek, hasRead: true, status: 'ok' });
    expect(html).toContain('Nothing planned this week yet');
    // An empty week draws two empty bars and a zero figure, never "not read".
    expect(html).toContain('0m planned');
    expect(html).toContain('0m worked');
    expect(html).not.toContain('not read');
  });

  it('draws the twin bars and the planned-against-worked figures', () => {
    const planned = week([
      day({
        day: WEDNESDAY,
        blocks: [block()],
        stats: { plannedMinutes: 60, workedMinutes: 30 },
      }),
    ]);
    const html = render({ week: planned, hasRead: true, status: 'ok' });

    expect(html).toContain('week-bar-planned');
    expect(html).toContain('week-bar-worked');
    expect(html).toContain('1h planned');
    expect(html).toContain('30m worked');
    expect(html).toContain('Deep work');
    // A week with something in it and nothing to report holds no sentence
    // line at all: the empty live region used to reserve its height.
    expect(html).not.toContain('week-sentence');
    // The drop target is a column, and the block names its day.
    expect(html).toContain('Alt left or right moves it to another day');
  });

  it('marks a sealed column and refuses to invite a change there', () => {
    const sealed = week([
      day({ day: WEDNESDAY, sealed: true, blocks: [block()] }),
      day({ day: TUESDAY }),
    ]);
    const html = render({ week: sealed, hasRead: true, status: 'ok' });

    expect(html).toContain('data-sealed="true"');
    expect(html).toContain('sealed</span>');
    expect(html).toContain(', sealed.');
  });

  it('hides interrupted blocks sent to backlog from the column while keeping worked minutes (#107)', () => {
    const withInterrupted = week([
      day({
        day: WEDNESDAY,
        blocks: [
          block({ id: 'ghost', title: 'Interrupted ghost', interrupted: true }),
          block({ id: 'live', title: 'Active block', startMin: 540, endMin: 600 }),
        ],
        stats: { plannedMinutes: 60, workedMinutes: 20 },
      }),
    ]);
    const html = render({ week: withInterrupted, hasRead: true, status: 'ok' });

    expect(html).toContain('Active block');
    expect(html).not.toContain('Interrupted ghost');
    expect(html).toContain('1h planned');
    expect(html).toContain('20m worked');
  });

  it('names the backlog by cause and age, oldest first', () => {
    const backlog = [
      {
        id: 'newer',
        blockId: 'b1',
        cause: 'missed',
        note: '',
        status: 'open',
        day: MONDAY,
        startMin: 540,
        endMin: 600,
        title: 'Newer slip',
        enteredAt: new Date(2026, 11, 2, 9, 0, 0).toISOString(),
        updatedAt: new Date(2026, 11, 2, 9, 0, 0).toISOString(),
        resolvedAt: null,
        rescheduledBlockId: null,
        rescheduledDay: null,
        late: false,
        dropReason: '',
      },
      {
        id: 'older',
        blockId: 'b2',
        cause: 'interrupted',
        note: '',
        status: 'open',
        day: MONDAY,
        startMin: 660,
        endMin: 720,
        title: 'Older slip',
        enteredAt: new Date(2026, 11, 1, 9, 0, 0).toISOString(),
        updatedAt: new Date(2026, 11, 1, 9, 0, 0).toISOString(),
        resolvedAt: null,
        rescheduledBlockId: null,
        rescheduledDay: null,
        late: false,
        dropReason: '',
      },
    ] as BacklogItem[];
    const html = render({ backlog, backlogStatus: 'ok' });

    // No «2 open» beside the Backlog heading: the strip below lists exactly
    // those two open items, oldest first, cause and age on each.
    expect(html).not.toContain('2 open');
    expect(html).not.toContain('week-backlog-count');
    expect(html.indexOf('Older slip')).toBeLessThan(html.indexOf('Newer slip'));
    expect(html).toContain('interrupted');
    expect(html).toContain('missed');
    // The age is derived from enteredAt against the board's local clock. Both
    // fixtures use local times so the delta is 27 hours (1d) for the older
    // row and 3 hours (today) for the newer one in every timezone.
    expect(html).toContain('1d');
    expect(html).toContain('today');
  });

  it('says an empty backlog is empty, not broken', () => {
    expect(render({ backlog: [], backlogStatus: 'ok' })).toContain('Nothing waiting');
  });

  it('writes the backlog error states', () => {
    expect(render({ backlog: null, backlogStatus: 'loading' })).toContain(
      'Reading the backlog…',
    );
    expect(render({ backlog: null, backlogStatus: 'offline' })).toContain(
      'The service is not answering and nothing is cached',
    );
    expect(render({ backlog: null, backlogStatus: 'bad-answer' })).toContain(
      'The queue answer could not be read',
    );
  });
});

describe('the copy form refuses before the round trip', () => {
  it('keeps the copy form collapsed behind a Copy day popover trigger', () => {
    const html = render({ week: emptyWeek, hasRead: true, status: 'ok' });
    // Both selects start on Monday and Tuesday, so the default is a valid copy.
    // The form is on demand now: the trigger is collapsed on first paint.
    expect(html).toContain('Copy day');
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('Pull idea');
    expect(html).not.toContain('Copy plan');
    expect(html).not.toContain('id="week-copy-from"');
    expect(html).not.toContain('id="week-copy-to"');
    expect(html).not.toContain('The plan is already on');
  });

  it('offers the way back to the day beside the columns', () => {
    const html = render();
    expect(html).toContain('Back to the day');
    expect(html).toContain('aria-keyshortcuts="w"');
  });

  it('labels the compact week navigation controls', () => {
    const html = render();
    expect(html).toContain('aria-label="Previous week"');
    expect(html).toContain('title="Previous week"');
    expect(html).toContain('aria-label="Next week"');
    expect(html).toContain('title="Next week"');
    expect(html).toContain('week-actions');
    expect(html).toContain('week-range');
    expect(html).toContain('week-span-group');
    expect(html).toContain('week-total');
  });

  it('wires Copy day as a controlled popover with a confirmed submit path', () => {
    expect(weekBoardSource).toContain('open={copyOpen}');
    expect(weekBoardSource).toContain('onOpenChange={setCopyOpen}');
    expect(weekBoardSource).toContain('className="week-copy-popover"');
    expect(weekBoardSource).toContain('id="week-copy-from"');
    expect(weekBoardSource).toContain('id="week-copy-to"');
    expect(weekBoardSource).toContain('id="week-copy-keys"');
    expect(weekBoardSource).toContain('{copyRefusal ?');
    expect(weekBoardSource).toContain('<PopoverClose');
    expect(weekBoardSource).toContain('Cancel');
    // Opening the confirm closes the popover so the two popups never overlap.
    const submit = weekBoardSource.slice(
      weekBoardSource.indexOf('const submitCopy'),
      weekBoardSource.indexOf('const runCopy'),
    );
    expect(submit).toContain('setConfirmCopy(preview);');
    expect(submit).toContain('setCopyOpen(false);');
    expect(submit.indexOf('setConfirmCopy(preview);')).toBeLessThan(
      submit.indexOf('setCopyOpen(false);'),
    );
  });

  it('advertises the keyboard path for moving a block between days', () => {
    const planned = week([
      day({
        day: WEDNESDAY,
        blocks: [block()],
        stats: { plannedMinutes: 60, workedMinutes: 0 },
      }),
    ]);
    const html = render({ week: planned });
    expect(html).toContain('aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight"');
    expect(html).toContain('tabindex="0"');
  });
});

/**
 * Ticket #51: the week board's only way into a day was Back to the day, which
 * lands on the selected day, never on a column you are looking at. Each
 * column heading is now a real button — a native button, so Tab, Enter and
 * Space come from the element, not a role written by hand — naming the day
 * it opens and the Day view it opens it in.
 */
describe('ticket 51: a column heading opens its day in the Day view', () => {
  it('makes every day heading a button that names its day and the Day view', () => {
    const html = render({ week: emptyWeek, hasRead: true, status: 'ok' });

    // One heading button per column, Wednesday's included.
    expect(html.match(/class="week-column-open"/g)).toHaveLength(7);
    expect(html).toContain('aria-label="Open Wed 2 Dec in the Day view"');
    expect(html).toContain('aria-label="Open Mon 30 Nov in the Day view"');
    expect(html).toContain('aria-label="Open Sun 6 Dec in the Day view"');
    // A native button: reachable and activatable by keyboard with no
    // hand-rolled role or key handler.
    expect(html).toMatch(
      /<button[^>]*type="button"[^>]*class="week-column-open"/,
    );
    // The mouse hint is the visible words, not only a tooltip.
    expect(html).toContain('title="Open Wed 2 Dec in the Day view"');
    // No «Open in Day view» line repeats that under every date: the
    // button's own label and title name the destination, and the date
    // underlines on hover (ticket 53, second slice).
    expect(html).not.toContain('Open in Day view');
    expect(html).not.toContain('week-column-open-hint');
  });

  it('still opens a sealed day to look at: sealed bars writes, not viewing', () => {
    const sealed = week([day({ day: WEDNESDAY, sealed: true, blocks: [block()] })]);
    const html = render({ week: sealed, hasRead: true, status: 'ok' });
    expect(html).toContain('aria-label="Open Wed 2 Dec in the Day view"');
    expect(html).not.toMatch(/<button[^>]*class="week-column-open"[^>]*disabled/);
  });

  it('wires the heading button to opening that column day', () => {
    expect(weekBoardSource).toContain('onClick={() => onOpenDay(day.day)}');
    expect(weekBoardSource).toContain('onOpenDay={onOpenDay}');
  });

  it('gives the heading button a visible focus and no hint line to keep in sync', () => {
    const focusAt = stylesSource.indexOf('.week-column-open:focus-visible');
    expect(focusAt).toBeGreaterThanOrEqual(0);
    const focusRule = stylesSource.slice(focusAt, stylesSource.indexOf('}', focusAt));
    expect(focusRule).toContain('outline:');
    expect(focusRule).toContain('var(--accent)');
    expect(stylesSource).not.toContain('.week-column-open-hint');
  });
});

/**
 * The confirm stands between the copy form and the service. A copy creates one
 * block per event and replaces nothing, so the dialog says both facts and lists
 * every minute range the copy would land on top of. These tests read the dialog
 * as markup: it is the state a person sees before confirming.
 */
describe('the copy confirm', () => {
  function confirm(preview: CopyPlanConfirmProps['preview'], busy = false) {
    return renderToStaticMarkup(
      <CopyPlanConfirm
        preview={preview}
        busy={busy}
        onConfirm={() => undefined}
        onCancel={() => undefined}
      />,
    );
  }

  it('is not on screen until a copy is asked for', () => {
    const html = render();
    expect(html).not.toContain('Copy Mon 30 Nov onto');
    expect(html).not.toContain('data-copy-collisions');
  });

  it('names the copy, its event count and the collision it would create', () => {
    const html = confirm({
      from: MONDAY,
      to: TUESDAY,
      blocks: [
        block({ id: 'copy-a', day: MONDAY, startMin: 540, endMin: 600, title: 'Deep work' }),
        block({ id: 'copy-b', day: MONDAY, startMin: 660, endMin: 720, title: 'Calls' }),
      ],
      collisions: [
        {
          incoming: block({ id: 'copy-a', day: MONDAY, startMin: 540, endMin: 600, title: 'Deep work' }),
          existing: block({ id: 'there', day: TUESDAY, startMin: 570, endMin: 630, title: 'Review' }),
          overlapMinutes: 30,
        },
      ],
    });

    expect(html).toContain('Copy Mon 30 Nov onto Tue 1 Dec?');
    // A copy is one event per block, never one bulk write.
    expect(html).toContain('2 block.created events');
    expect(html).toContain('data-copy-collisions="1"');
    expect(html).toContain(
      'Deep work 09:00–10:00 would overlap Review 09:30–10:30 (30m).',
    );
    // The promise the confirm makes: nothing already planned is replaced.
    expect(html).toContain('Nothing is replaced');
    expect(html).toContain('Copy 2 blocks');
  });

  it('says a copy with no collision replaces nothing', () => {
    const html = confirm({
      from: MONDAY,
      to: TUESDAY,
      blocks: [block({ id: 'copy-a', day: MONDAY, title: 'Deep work' })],
      collisions: [],
    });

    expect(html).toContain('data-copy-collisions="0"');
    expect(html).toContain('Nothing on Tue 1 Dec overlaps what is being copied. No block is replaced.');
    expect(html).toContain('one block.created event');
    expect(html).toContain('Copy 1 block');
  });

  it('cannot be answered twice while the copy is in flight', () => {
    const html = confirm(
      {
        from: MONDAY,
        to: TUESDAY,
        blocks: [block({ id: 'copy-a', day: MONDAY, title: 'Deep work' })],
        collisions: [],
      },
      true,
    );

    expect(html).toContain('Copying…');
    expect(html).toMatch(/class="sheet-submit"[^>]*disabled/);
    expect(html).toMatch(/class="sheet-cancel"[^>]*disabled/);
  });
});

describe('explicit Off days on the week board', () => {
  it('draws a subtle Off column with Off day instead of No blocks', () => {
    const offWeek = week([
      day({ day: MONDAY }),
      day({ day: TUESDAY }),
      day({ day: WEDNESDAY, markedOff: true }),
      day({ day: '2026-12-03' }),
      day({ day: '2026-12-04' }),
      day({ day: '2026-12-05' }),
      day({ day: '2026-12-06' }),
    ]);
    const html = render({ week: offWeek, hasRead: true, status: 'ok' });

    expect(html).toContain('data-marked-off="true"');
    expect(html.match(/data-marked-off="true"/g)).toHaveLength(1);
    expect(html).toContain('class="week-off">off</span>');
    expect(html).toContain('Off day.');
    // Only the Off column says Off day; the other empty columns keep No blocks.
    expect(html.match(/Off day\./g)).toHaveLength(1);
    expect(html).toContain('No blocks.');
  });

  it('labels a planned block on an Off column as read-only until resumed', () => {
    const offWeek = week([
      day({
        day: WEDNESDAY,
        markedOff: true,
        blocks: [block()],
        stats: { plannedMinutes: 60, workedMinutes: 0 },
      }),
    ]);
    const html = render({ week: offWeek, hasRead: true, status: 'ok' });
    expect(html).toContain(', off day. Resume the day before scheduling blocks on it');
    expect(html).not.toContain('Alt left or right moves it to another day');
  });

  it('refuses copying a plan onto an Off column before the round trip', () => {
    const days = [
      day({ day: MONDAY, blocks: [block({ day: MONDAY })] }),
      day({ day: TUESDAY, markedOff: true }),
    ];
    expect(copyPlanRefusal(MONDAY, TUESDAY, days)).toBe(
      'Tue 1 Dec is off. Resume the day before scheduling blocks on it.',
    );
  });
});

/**
 * The busy guard, read out of the source the way writes.test.ts reads the
 * workspace handlers: the keyboard move, the drag end and the backlog row
 * are component closures with no DOM to drive them in this suite, so the
 * wiring is asserted where it lives. Each dispatch must check the
 * synchronous busy ref before it writes.
 */
const weekBoardSource =
  (import.meta.glob('./WeekBoard.tsx', {
    query: '?raw',
    import: 'default',
    eager: true,
  }) as Record<string, string>)['./WeekBoard.tsx'] ?? '';

const stylesSource =
  (import.meta.glob('./styles.css', {
    query: '?raw',
    import: 'default',
    eager: true,
  }) as Record<string, string>)['./styles.css'] ?? '';

describe('the busy guard covers every week write', () => {
  it('refuses a keyboard block move while another write is in flight', () => {
    const start = weekBoardSource.indexOf('const onBlockKeyDown');
    expect(start).toBeGreaterThanOrEqual(0);
    const body = weekBoardSource.slice(start, weekBoardSource.indexOf('copyPlanRefusal', start));
    const guard = body.indexOf('busyRef.current');
    const dispatch = body.indexOf('onMoveBlock(block.id');
    expect(guard).toBeGreaterThanOrEqual(0);
    expect(dispatch).toBeGreaterThan(guard);
  });

  it('refuses a drag-end move while another write is in flight', () => {
    const start = weekBoardSource.indexOf('onEnd:');
    expect(start).toBeGreaterThanOrEqual(0);
    const body = weekBoardSource.slice(start, weekBoardSource.indexOf('const onBlockKeyDown', start));
    const guard = body.indexOf('busyRef.current');
    const dispatch = body.indexOf('setBusyGuarded(true)');
    expect(guard).toBeGreaterThanOrEqual(0);
    expect(dispatch).toBeGreaterThan(guard);
  });

  it('sends the backlog row through the guarded setter, not the bare state', () => {
    expect(weekBoardSource).toContain('onBusy={setBusyGuarded}');
    expect(weekBoardSource).not.toContain('onBusy={setBusy}');
  });
});

