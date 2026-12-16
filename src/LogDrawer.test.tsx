import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DayLogPayload } from './api';
import { LogDrawer, shouldCancelAnnotationOnEscape } from './LogDrawer';
import { LOG_PAGE_SIZE } from './log';
import { LOG_SNAPSHOT_KEY } from './cache';
import { dayOf } from '../service/day.mjs';

/**
 * A render smoke test for the drawer's shell and its rows. Effects do not run
 * in static markup, so the snapshot is the first paint: the data store is down,
 * the last confirmed read is on screen, and no spinner is needed.
 *
 * This file can only prove the first paint. Everything a person does — moving
 * the day, filtering, opening and saving a note, Escape — is proven in a real
 * browser by `tests/e2e/log.spec.ts`; the pure rules behind those rows are in
 * `log.test.ts`.
 *
 * The annotation is proven to be a new event at three levels: the service
 * suite shows that `POST /api/events/:id/annotation` appends a row and leaves
 * the target untouched, `api.test.ts` shows the drawer's transport posts and
 * never patches, and this file shows the two rows on screen with no edit or
 * delete control offered.
 */

/** The day the app is on, so "today" means what the drawer means by it. */
const DAY = dayOf(new Date());

/** An instant on the app's day, on this machine's clock. */
function at(hours: number, minutes = 0, dayOffset = 0): string {
  const [year, month, day] = DAY.split('-').map(Number);
  return new Date(year!, month! - 1, day! + dayOffset, hours, minutes, 0, 0).toISOString();
}

function clock(hours: number, minutes = 0): string {
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

const base: DayLogPayload = {
  date: DAY,
  dayStart: new Date(at(0, 0)).toISOString(),
  dayEnd: new Date(at(0, 0, 1)).toISOString(),
  sealed: false,
  entries: [
    {
      id: 'event-1',
      at: at(9, 0),
      day: DAY,
      type: 'block_created',
      kind: 'system',
      timeLabel: clock(9, 0),
      afterMidnight: false,
      outOfDay: false,
      sentence: 'Created "Deep work", 09:00–10:00',
      subject: { kind: 'block', label: 'Deep work' },
      annotation: {
        id: 'event-2',
        at: at(9, 5),
        text: 'The hard part',
        timeLabel: clock(9, 5),
        afterMidnight: false,
        outOfDay: false,
      },
      target: null,
    },
    {
      id: 'event-2',
      at: at(9, 5),
      day: DAY,
      type: 'event_annotated',
      kind: 'annotation',
      timeLabel: clock(9, 5),
      afterMidnight: false,
      outOfDay: false,
      sentence: 'The hard part',
      subject: null,
      annotation: null,
      target: {
        id: 'event-1',
        timeLabel: clock(9, 0),
        sentence: 'Created "Deep work", 09:00–10:00',
      },
    },
    {
      id: 'event-3',
      at: at(11, 20),
      day: DAY,
      type: 'habit_ticked',
      kind: 'system',
      timeLabel: clock(11, 20),
      afterMidnight: false,
      outOfDay: false,
      sentence: 'Ticked "Read 20 pages"',
      subject: { kind: 'habit', label: 'Read 20 pages' },
      annotation: null,
      target: null,
    },
    {
      id: 'event-4',
      at: at(0, 12, 1),
      day: DAY,
      type: 'session_stopped',
      kind: 'system',
      timeLabel: clock(0, 12),
      afterMidnight: true,
      outOfDay: false,
      sentence: 'Stopped "Deep work" after 22m',
      subject: { kind: 'block', label: 'Deep work' },
      annotation: null,
      target: null,
    },
  ],
  generatedAt: at(20, 0),
};

function fakeStorage(initial: Record<string, string> = {}): Storage {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
    clear: () => {
      data.clear();
    },
    key: (index) => Array.from(data.keys())[index] ?? null,
    get length() {
      return data.size;
    },
  };
}

function mountLog(payload: DayLogPayload): void {
  vi.stubGlobal('window', {
    localStorage: fakeStorage({
      [LOG_SNAPSHOT_KEY]: JSON.stringify({ payload, fetchedAt: at(20, 0) }),
    }),
  });
}

function render(day: string = DAY, firstArrival = false): string {
  return renderToStaticMarkup(
    <LogDrawer day={day} onClose={() => undefined} firstArrival={firstArrival} />,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('LogDrawer', () => {
  it('is a modal dialog with tabIndex=-1, because the shell fixes it over the page at every width', () => {
    mountLog(base);
    const html = render();
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toMatch(/<aside[^>]*id="log-drawer"[^>]*tabindex="-1"/);
  });

  it('carries the first-arrival gate only when asked for it, so re-opens never stagger', () => {
    mountLog(base);
    expect(render(DAY, true)).toContain('data-first-arrival="true"');
    expect(render()).not.toContain('data-first-arrival');
  });

  it('groups the day by the hour it happened in, newest hour first', () => {
    mountLog(base);
    const html = render();

    const eleven = html.indexOf('>11:00</h3>');
    const nine = html.indexOf('>09:00</h3>');
    const midnight = html.indexOf('>00:00</h3>');

    expect(eleven).toBeGreaterThan(-1);
    expect(nine).toBeGreaterThan(-1);
    expect(midnight).toBeGreaterThan(-1);
    expect(eleven).toBeLessThan(nine);
    expect(nine).toBeLessThan(midnight);
    expect(html).toContain('aria-label="Events at 09:00"');
  });

  it('shows the time, the sentence, and the Block or Habit the fact belongs to', () => {
    mountLog(base);
    const html = render();

    expect(html).toContain('Created &quot;Deep work&quot;, 09:00–10:00');
    expect(html).toContain('Ticked &quot;Read 20 pages&quot;');

    expect(html).toContain('data-subject="block"');
    expect(html).toContain('data-subject="habit"');
    expect(html).toContain('Block');
    expect(html).toContain('>Deep work<');
    expect(html).toContain('Habit');
    expect(html).toContain('>Read 20 pages<');
  });

  it('keeps an annotation as a new row and never edits the row it explains', () => {
    mountLog(base);
    const html = render();

    // The original fact is unchanged and still carries its note; the
    // annotation is its own event row, naming what it is about.
    expect(html).toContain('Created &quot;Deep work&quot;, 09:00–10:00');
    expect(html).toContain('The hard part');
    expect(html).toContain('data-kind="annotation"');
    expect(html).toContain('on ');
    expect(html).toContain('Your note:');

    // The drawer reads; it does not rewrite a fact. No edit, no delete.
    expect(html).not.toContain('Edit');
    expect(html).not.toContain('Delete');
    expect(html).not.toContain('Remove');
    expect(html).not.toContain('log-edit');
    expect(html).not.toContain('log-delete');
  });

  it('offers a one-line note only where no note exists, named by the event', () => {
    mountLog(base);
    const html = render();

    // event-1 is already annotated; event-2 and event-4 are not. The button's
    // accessible name carries the row's sentence, so two facts in the same
    // minute are two different controls to a screen reader.
    expect(html).not.toContain('Add note for 09:00,');
    expect(html).toContain('aria-label="Add note for 09:05, The hard part"');
    expect(html).toContain(
      'aria-label="Add note for 00:12, Stopped &quot;Deep work&quot; after 22m"',
    );
  });

  it('reads a sealed day, marks it, and still accepts notes', () => {
    mountLog({ ...base, sealed: true });
    const html = render();

    expect(html).toContain('log-sealed-mark');
    expect(html).toContain('>sealed<');
    expect(html).toContain('notes can still be added');

    // Sealing freezes the facts, not the person's one-line note.
    expect(html).toContain('Add note for 00:12');
    expect(html).not.toContain('disabled');
  });

  it('carries a day control, so a day other than today can be opened', () => {
    mountLog(base);
    const html = render();

    // The day control is what makes a sealed or past day reachable: the drawer
    // starts on the page's day and can be moved without moving the plan.
    expect(html).toContain('for="log-day"');
    expect(html).toContain('type="date"');
    expect(html).toContain(`value="${DAY}"`);
    expect(html).toContain('data-day="' + DAY + '"');
    // No `Today` button while the drawer is already on today.
    expect(html).not.toContain('>Today<');
  });

  it('offers the four filters and says how many rows are hidden', () => {
    mountLog(base);
    const html = render();

    expect(html).toContain('aria-label="Filter events"');
    for (const label of ['All', 'Sessions', 'Blocks', 'Habits']) {
      expect(html).toContain(`>${label}<`);
    }
    expect(html).toContain('data-filter="all"');
    expect(html).toContain('aria-pressed="true"');

    // The day opens unfiltered: nothing is hidden, and the count says so.
    expect(html).toContain('4 of 4 shown');
    expect(html).toContain('0 hidden');
  });

  it('marks a wall time after midnight that belongs to the previous day', () => {
    mountLog(base);
    const html = render();

    expect(html).toContain('00:12');
    expect(html).toContain('+1 day');
    expect(html).toContain('Stopped &quot;Deep work&quot; after 22m');
  });

  it('says a day has nothing yet instead of showing an empty box', () => {
    mountLog({ ...base, entries: [] });
    const html = render();

    expect(html).toContain('Nothing yet today. The log fills as you work.');
    expect(html).not.toContain('data-kind=');
    expect(html).not.toContain('log-filters');
  });

  it('says a past day recorded nothing, rather than calling it today', () => {
    const past = '2020-01-02';
    mountLog({ ...base, date: past, entries: [] });
    const html = render(past);

    expect(html).toContain('Nothing was recorded on this day.');
    expect(html).not.toContain('Nothing yet today');
  });

  it('opens on "Reading the log" with no cached read', () => {
    vi.stubGlobal('window', { localStorage: fakeStorage() });
    const html = render();

    expect(html).toContain('Reading the log…');
    expect(html).not.toContain('Created &quot;Deep work&quot;');
  });

  it('does not render another day from the one-day cache', () => {
    mountLog({ ...base, date: '2020-01-02' });
    const html = render();

    expect(html).toContain('Reading the log…');
    expect(html).not.toContain('The hard part');
  });

  it('windows a 2,000-event log on open and renders pagination controls', () => {
    const entries: DayLogPayload['entries'] = [];
    for (let i = 0; i < 2000; i++) {
      const hour = 6 + Math.floor(i / 150);
      const minute = i % 60;
      entries.push({
        id: `ev-${i}`,
        at: at(hour, minute),
        day: DAY,
        type: i < 200 ? 'block_created' : 'habit_ticked',
        kind: 'system',
        timeLabel: clock(hour, minute),
        afterMidnight: false,
        outOfDay: false,
        sentence: i < 200 ? `Created "Block ${i}"` : 'Ticked "Read 20 pages"',
        subject:
          i < 200
            ? { kind: 'block', label: `Block ${i}` }
            : { kind: 'habit', label: 'Read 20 pages' },
        annotation: null,
        target: null,
      });
    }
    mountLog({ ...base, entries });
    const html = render();

    const rowMatches = html.match(/class="log-row"/g) ?? [];
    expect(rowMatches.length).toBe(LOG_PAGE_SIZE);
    expect(html).toContain(`2000 of 2000 shown · 0 hidden · displaying newest ${LOG_PAGE_SIZE}`);
    expect(html).toContain('Show 100 older (1950 remaining)');
    expect(html).toContain('Show all');
  });

  it('omits pagination controls when the day fits within the initial window', () => {
    mountLog(base);
    const html = render();

    expect(html).not.toContain('data-log-pagination');
    expect(html).not.toContain('displaying newest');
  });

  it('marks the annotation form with data-escape-handles and cancels annotation on Escape even when focus moved to Save/Cancel', () => {
    const logDrawerSource =
      (import.meta.glob('./LogDrawer.tsx', {
        query: '?raw',
        import: 'default',
        eager: true,
      }) as Record<string, string>)['./LogDrawer.tsx'] ?? '';
    expect(logDrawerSource).toMatch(/className="log-annotate-form"[\s\S]{0,80}data-escape-handles="true"/);
    expect(logDrawerSource).toContain("window.addEventListener('keydown', onKeyDown, true)");
    expect(logDrawerSource).toContain('[annotatingId, cancelAnnotating]');

    expect(
      shouldCancelAnnotationOnEscape({
        key: 'Escape',
        defaultPrevented: false,
        annotatingId: 'event-1',
        targetInsideDrawer: true,
        targetIsBody: false,
        otherModalOpen: false,
      }),
    ).toBe(true);
    expect(
      shouldCancelAnnotationOnEscape({
        key: 'Escape',
        defaultPrevented: true,
        annotatingId: 'event-1',
        targetInsideDrawer: true,
        targetIsBody: false,
        otherModalOpen: false,
      }),
    ).toBe(false);
    expect(
      shouldCancelAnnotationOnEscape({
        key: 'Escape',
        defaultPrevented: false,
        annotatingId: null,
        targetInsideDrawer: true,
        targetIsBody: false,
        otherModalOpen: false,
      }),
    ).toBe(false);
    expect(
      shouldCancelAnnotationOnEscape({
        key: 'Escape',
        defaultPrevented: false,
        annotatingId: 'event-1',
        targetInsideDrawer: false,
        targetIsBody: true,
        otherModalOpen: true,
      }),
    ).toBe(false);
  });
});

describe('LogDrawer agent provenance', () => {
  it('marks agent-recorded rows quietly and leaves user rows unmarked', () => {
    mountLog({
      ...base,
      entries: [
        { ...base.entries[0]!, actor: 'agent' },
        ...base.entries.slice(1),
      ],
    });
    const html = render();
    expect(html).toContain('class="log-actor mono"');
    expect(html).toContain('>agent<');
    expect(html.split('log-actor').length - 1).toBe(1);
  });
});
