import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { HabitsPayload } from './api';
import { HabitsPanel, type HabitsStatus } from './HabitsPanel';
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
        sealed: true,
        clean: true,
        judged: true,
        misses: 0,
        ticks: { h1: true },
      },
      {
        day: '2026-12-10',
        scheduled: true,
        sealed: false,
        clean: false,
        judged: false,
        misses: 0,
        ticks: { h3: true },
      },
    ],
    streak: { current: 4, best: 9 },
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
  return html.replace(/<[^>]*>/g, ' ');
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
  it('draws the streak, its unit and the best run', () => {
    const text = strip(render(payload(), 'ok'));
    expect(text).toContain('4');
    expect(text).toContain('days');
    expect(text).toContain('best 9');
  });

  it('says day, singular, for a streak of one', () => {
    const html = render(payload({ streak: { current: 1, best: 1 } }), 'ok');
    const unit = /class="habits-streak-unit">([^<]*)</.exec(html)?.[1];
    expect(unit).toBe('day');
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

  it('marks an unconfirmed tick as unsaved without losing it', () => {
    const html = render(payload(), 'ok', new Set(['2026-12-10']));
    expect(html).toContain('data-unsaved="true"');
  });

  it('names the verdict of every day in its heading', () => {
    const html = render(payload(), 'ok');
    expect(html).toContain('2026-12-09 · clean');
    expect(html).toContain('2026-12-10 · in progress');
  });

  it('waits on every cell while a write is unconfirmed', () => {
    const html = render(payload(), 'ok', new Set(), true);
    expect(html).toMatch(/data-day-index="1"[^>]*aria-disabled="true"/);
  });
});
