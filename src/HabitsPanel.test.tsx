import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { HabitsPayload } from './api';
import { HabitsPanel, closeRetireDetails, type HabitsStatus } from './HabitsPanel';
import type { HabitWriteResult } from './habits';

/**
 * Static markup is the first paint and the state surface: every state the rail
 * can be in must be readable from the HTML, before any effect has run. That is
 * what makes the panel honest with the service down.
 */

function payload(overrides: Partial<HabitsPayload> = {}): HabitsPayload {
  return {
    today: '2026-12-10',
    window: { from: '2026-12-04', to: '2026-12-10' },
    habits: [
      { id: 'h1', title: 'Read 20 pages', order: 0, retiredAt: null, ticks: ['2026-12-09'] },
      { id: 'h2', title: 'Walk before nine', order: 1, retiredAt: null, ticks: [] },
      { id: 'h3', title: 'No phone at desk', order: 2, retiredAt: null, ticks: ['2026-12-10'] },
    ],
    days: [
      {
        day: '2026-12-09',
        scheduled: true,
        markedOff: false,
        sealed: true,
        clean: true,
        judged: true,
        misses: 0,
        ticks: { h1: true },
      },
      {
        day: '2026-12-10',
        scheduled: true,
        markedOff: false,
        sealed: false,
        clean: false,
        judged: false,
        misses: 0,
        ticks: { h3: true },
      },
    ],
    streak: { current: 4, best: 9 },
    lastJudgedDay: '2026-12-09',
    generatedAt: '2026-12-10T12:00:00.000Z',
    ...overrides,
  };
}

function noop(): Promise<HabitWriteResult> {
  return Promise.reject(new Error('not used in static markup'));
}

function render(
  data: HabitsPayload | null,
  status: HabitsStatus,
  unsavedDays: ReadonlySet<string> = new Set(),
  busy = false,
): string {
  return renderToStaticMarkup(
    <HabitsPanel
      payload={data}
      status={status}
      unsavedDays={unsavedDays}
      busy={busy}
      onTick={() => undefined}
      onCreate={noop}
      onRetire={noop}
      onRetry={() => undefined}
    />,
  );
}

function strip(html: string): string {
  return html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

describe('the habits rail states', () => {
  it('says it is reading when nothing has been read and nothing was cached', () => {
    const html = render(null, 'loading');
    expect(strip(html)).toContain('Reading habits…');
    expect(html).not.toContain('habits-grid');
  });

  it('says the service is down rather than showing an empty grid', () => {
    const html = render(null, 'offline');
    expect(strip(html)).toContain('The service is not answering');
    expect(strip(html)).not.toContain('No habits yet');
  });

  it('shows no habits yet when the last read had none', () => {
    const html = render(payload({ habits: [] }), 'ok');
    expect(strip(html)).toContain('No habits yet');
    expect(html).not.toContain('habits-grid');
  });

  it('shows one line and the add action, with no legend or streak prose, when no habit stands', () => {
    const html = render(payload({ habits: [] }), 'ok');
    const text = strip(html);
    expect(text).toContain('No habits yet');
    expect(text).toContain('Add habit');
    expect(html).not.toContain('habits-legend');
    expect(html).not.toContain('habits-best');
    expect(html).not.toContain('habits-streak-why');
    expect(html).not.toContain('habits-save');
    expect(text).not.toContain('An off day neither extends nor breaks the streak.');
    expect(text).not.toContain('clean days in a row');
    expect(text).not.toContain('best 9');

    // The legend and the streak facts return with the first standing habit.
    const withHabit = render(payload(), 'ok');
    expect(withHabit).toContain('habits-legend');
    expect(strip(withHabit)).toContain('off · no Blocks');
  });

  it('never hides an unsaved tick behind the empty state', () => {
    // Retiring the last habit must not swallow a refused tick's mark: while
    // unsavedDays holds the day, the save line stays and says Not saved.
    const html = render(payload({ habits: [] }), 'ok', new Set(['2026-12-10']));
    expect(html).toContain('habits-save');
    expect(html).toContain('data-saved="false"');
    expect(strip(html)).toContain('Not saved · waiting for the service');
    // Only the save line returns: the streak facts stay hidden.
    expect(html).not.toContain('habits-legend');
  });

  it('marks a bad answer without hiding the last good read', () => {
    const html = render(payload(), 'bad-answer');
    expect(strip(html)).toContain('bad answer · showing the last read');
    expect(html).toContain('habits-grid');
  });

  it('offers a retry when the service is away', () => {
    expect(render(payload(), 'offline')).toContain('Try again');
  });

  it('marks a surface that could not be cached', () => {
    const html = render(payload(), 'not-cached');
    expect(strip(html)).toContain('not cached · storage full');
  });
});

describe('the habits rail content', () => {
  it('draws the streak with its rule and the best run', () => {
    const html = render(payload(), 'ok');
    const text = strip(html);
    expect(text).toContain('4');
    expect(text).toContain('clean days in a row');
    expect(text).toContain('best 9');
    expect(text).not.toContain('last judged');
    // The save state is stated once, not once per fragment that shows it.
    expect(html.split('habits-save').length - 1).toBe(1);
  });

  it('says clean day, singular, for a streak of one', () => {
    const html = render(payload({ streak: { current: 1, best: 1 } }), 'ok');
    const unit = /class="habits-streak-unit">([^<]*)</.exec(html)?.[1];
    expect(unit).toBe('clean day in a row');
  });

  it('says why a zero streak is zero: the last judged day or none yet', () => {
    const broken = strip(
      render(payload({ streak: { current: 0, best: 9 } }), 'ok'),
    );
    expect(broken).toContain('0 clean days in a row');
    expect(broken).toContain('last judged 2026-12-09');

    const never = strip(
      render(
        payload({ streak: { current: 0, best: 0 }, lastJudgedDay: null }),
        'ok',
      ),
    );
    expect(never).toContain('no judged day yet');
  });

  it('draws clean, failed and off as three distinct day states', () => {
    const html = render(
      payload({
        days: [
          {
            day: '2026-12-08',
            scheduled: true,
            markedOff: false,
            sealed: true,
            clean: true,
            judged: true,
            misses: 0,
            ticks: {},
          },
          {
            day: '2026-12-09',
            scheduled: true,
            markedOff: false,
            sealed: true,
            clean: false,
            judged: true,
            misses: 1,
            ticks: {},
          },
          {
            day: '2026-12-10',
            scheduled: false,
            markedOff: false,
            sealed: true,
            clean: false,
            judged: true,
            misses: 1,
            ticks: {},
          },
        ],
      }),
      'ok',
    );

    expect(html).toContain('data-verdict="clean"');
    expect(html).toContain('data-verdict="failed"');
    expect(html).toContain('data-verdict="off"');
    expect(html).toContain('An off day neither extends nor breaks the streak.');
    expect(html).toContain('off · no Blocks');
    expect(html).not.toContain('off · neutral');
    // The day heading carries a glyph as well as a colour.
    expect(strip(html)).toContain('✓');
    expect(strip(html)).toContain('×');
    expect(strip(html)).toContain('–');
  });

  it('keeps the legend out of an empty panel', () => {
    const html = render(payload({ habits: [] }), 'ok');
    const text = strip(html);

    expect(text).toContain('No habits yet.');
    // Nothing on screen carries a verdict mark, so three keys and the
    // streak note would be a legend for a grid that does not exist.
    expect(html).not.toContain('habits-legend');
    expect(text).not.toContain('off · no Blocks');
    expect(text).not.toContain('An off day neither extends nor breaks the streak.');

    // With one habit the legend comes back with the grid.
    expect(render(payload(), 'ok')).toContain('habits-legend');
  });

  it('confirms a retire and says the ticks are kept', () => {
    const text = strip(render(payload(), 'ok'));
    expect(text).toContain('Retire “Read 20 pages”? Its ticks are kept');
    expect(text).toContain('Retire habit');
    expect(text).toContain('Keep habit');
    expect(text).not.toContain('Delete habit');
  });

  it('names the habit each retire control retires', () => {
    const html = render(payload(), 'ok');

    // Three rows, three "retire" controls: the visible word is the same for
    // every one, so the accessible name has to say which habit it acts on.
    expect(html).toContain('aria-label="Retire Read 20 pages"');
    expect(html).toContain('aria-label="Retire Walk before nine"');
    expect(html).toContain('aria-label="Retire No phone at desk"');
    expect(html).toContain('aria-label="Keep Read 20 pages"');
    // The summary that opens the confirmation and the button that performs the
    // retire are different controls: each needs its own accessible name. Six
    // identically named controls would be one name too many.
    expect(html).toContain('aria-label="Open retire confirmation for Read 20 pages"');
    expect(html).toContain('aria-label="Open retire confirmation for Walk before nine"');
    expect(html).toContain('aria-label="Open retire confirmation for No phone at desk"');
    expect(html.match(/aria-label="Open retire confirmation for [^"]+"/g)).toHaveLength(3);
    expect(html.match(/aria-label="Retire [^"]+"/g)).toHaveLength(3);
  });

  it('draws one column per day and one row per standing habit', () => {
    const html = render(payload(), 'ok');
    expect(html.match(/class="habits-row"/g)).toHaveLength(3);
    expect(html.match(/class="habits-day-head"/g)).toHaveLength(2);
  });

  it('renders every tick as a pressed button, keyboard reachable', () => {
    const html = render(payload(), 'ok');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('aria-pressed="false"');
    // A real button per cell, so Space and Enter press it as the platform says.
    expect(html.match(/<button[^>]*class="habits-tick"/g)).toHaveLength(6);
  });

  it('labels a cell with its habit and day, not with a symbol', () => {
    expect(render(payload(), 'ok')).toContain('Read 20 pages on 2026-12-09: ticked');
  });

  it('marks a sealed day read-only but still focusable, and leaves today live', () => {
    const html = render(payload(), 'ok');
    // The sealed column is the first. It is aria-disabled rather than disabled,
    // so arrow keys can still walk the whole week; today is not marked at all.
    expect(html).toMatch(
      /class="habits-tick" data-habit-index="0" data-day-index="0"[^>]*aria-pressed="true" aria-label="[^"]*sealed day" aria-disabled="true"/,
    );
    expect(html).toMatch(/data-habit-index="0" data-day-index="1"(?![^>]*aria-disabled)/);
    expect(html).not.toMatch(/class="habits-tick"[^>]*\sdisabled=/);
  });

  it('shows Saved, and Not saved while a tick is unconfirmed', () => {
    const saved = strip(render(payload(), 'ok'));
    expect(saved).toContain('Saved');
    expect(saved).not.toContain('Not saved');

    const html = render(payload(), 'ok', new Set(['2026-12-10']));
    expect(html).toContain('data-unsaved="true"');
    expect(strip(html)).toContain('Not saved');
  });

  it('names the verdict of every day in its heading', () => {
    const html = render(payload(), 'ok');
    expect(html).toContain('2026-12-09 · clean');
    expect(html).toContain('2026-12-10 · in progress');
  });

  it('returns focus to the retire summary when Keep closes the confirmation', () => {
    // The Keep button sits inside the details it closes: removing open
    // while it holds focus would drop focus to the body. The summary is the
    // control that stays on screen, so it takes the focus back.
    const calls: string[] = [];
    const summary = {
      focus: () => calls.push('focus summary'),
    };
    const details = {
      removeAttribute: (name: string) => calls.push('remove ' + name),
      querySelector: (selector: string) => (selector === 'summary' ? summary : null),
    } as unknown as HTMLElement;

    closeRetireDetails(details);

    expect(calls).toEqual(['remove open', 'focus summary']);
  });

  it('waits on every cell while a write is unconfirmed', () => {
    const html = render(payload(), 'ok', new Set(), true);
    expect(html).toMatch(/data-day-index="1"[^>]*aria-disabled="true"/);
  });
});

describe('the new-habit field', () => {
  it('is named by its label, not only by its placeholder', () => {
    const html = render(payload(), 'ok');
    expect(html).toMatch(/<label[^>]*for="habit-new-title"[^>]*>New habit<\/label>/);
    expect(html).toMatch(/<input[^>]*id="habit-new-title"/);

    const withoutPlaceholder = html.replace(/placeholder="[^"]*"/g, '');
    expect(withoutPlaceholder).toContain('for="habit-new-title"');
  });

  it('gives #habits-panel tabIndex=-1 so Escape stage one stays in the panel', () => {
    const html = render(payload(), 'ok');
    expect(html).toMatch(/<aside[^>]*id="habits-panel"[^>]*tabindex="-1"/);
  });
});

describe('the compact standalone habits card in the left rail', () => {
  function renderCompact(
    data: HabitsPayload | null,
    status: HabitsStatus = 'ok',
    unsavedDays: ReadonlySet<string> = new Set(),
  ): string {
    return renderToStaticMarkup(
      <HabitsPanel
        payload={data}
        status={status}
        unsavedDays={unsavedDays}
        busy={false}
        onTick={() => undefined}
        onCreate={noop}
        onRetire={noop}
        onRetry={() => undefined}
        compact
        hideHeading
      />,
    );
  }

  it('renders a bounded standalone summary card with zero inline habit rows regardless of habit count', () => {
    const fifteen = Array.from({ length: 15 }, (_, index) => ({
      id: `h${index}`,
      title: `Habit ${index + 1}`,
      order: index,
      retiredAt: null,
      ticks: index < 5 ? ['2026-12-10'] : [],
    }));
    const html = renderCompact(
      payload({
        habits: fifteen,
        days: [
          {
            day: '2026-12-10',
            scheduled: true,
            markedOff: false,
            sealed: false,
            clean: false,
            judged: false,
            misses: 0,
            ticks: Object.fromEntries(
              fifteen.slice(0, 5).map((h) => [h.id, true] as const),
            ),
          },
        ],
      }),
    );

    expect(html).toContain('habits-card');
    expect(html).not.toContain('habits-compact-row');
    expect(html).not.toContain('habits-legend');
    expect(strip(html)).toContain('15 habits');
    expect(strip(html)).toContain('5/15 today');
    expect(strip(html)).toContain('Open habits');
    expect(strip(html)).toContain('Add');
  });

  it('handles zero habits, offline without cache, and unsaved ticks cleanly', () => {
    const empty = renderCompact(payload({ habits: [] }));
    expect(empty).toContain('habits-card');
    expect(strip(empty)).toContain('0 habits');
    expect(strip(empty)).toContain('Manage habits');
    expect(empty).not.toContain('habits-card-bar');

    const offline = renderCompact(null, 'offline');
    expect(strip(offline)).toContain('offline · no cached habits');
    expect(strip(offline)).toContain('Try again');

    const unsaved = renderCompact(payload(), 'ok', new Set(['2026-12-10']));
    expect(strip(unsaved)).toContain('Not saved');
  });
});

describe('explicit Off days in the habits grid', () => {
  it('renders an explicit Off day as the neutral off verdict with a marked-off hook', () => {
    const html = render(
      payload({
        days: [
          {
            day: '2026-12-10',
            scheduled: false,
            markedOff: true,
            sealed: true,
            clean: false,
            judged: true,
            misses: 0,
            ticks: {},
          },
        ],
      }),
      'ok',
    );
    expect(html).toContain('data-verdict="off"');
    expect(html).toContain('data-marked-off="true"');
    expect(html).toContain('off day');
    // The neutral off cell is still the dashed off state, never pending.
    expect(html).toContain('class="habits-cell" data-verdict="off" data-marked-off="true"');
    expect(html).not.toContain('data-verdict="pending"');
  });
});
