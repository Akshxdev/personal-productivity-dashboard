import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DayLogPayload } from './api';
import { LogDrawer } from './LogDrawer';
import { LOG_SNAPSHOT_KEY } from './cache';

/**
 * A render smoke test for the drawer's shell and its rows. Effects do not run
 * in static markup, so the snapshot is the first paint: the service is down,
 * the last confirmed read is on screen, and no spinner is needed.
 *
 * The annotation is proven to be a new event at three levels: the service
 * suite shows that `POST /api/events/:id/annotation` appends a row and leaves
 * the target untouched, `api.test.ts` shows the drawer's transport posts and
 * never patches, and this file shows the two rows on screen with no edit or
 * delete control offered.
 */

const base: DayLogPayload = {
  date: '2026-12-04',
  dayStart: '2026-12-04T00:00:00.000Z',
  dayEnd: '2026-12-05T00:00:00.000Z',
  sealed: false,
  entries: [
    {
      id: 'event-1',
      at: '2026-12-04T09:00:00.000Z',
      day: '2026-12-04',
      type: 'block_created',
      kind: 'system',
      timeLabel: '09:00',
      afterMidnight: false,
      outOfDay: false,
      sentence: 'Created "Deep work", 09:00–10:00',
      subject: { kind: 'block', label: 'Deep work' },
      annotation: {
        id: 'event-2',
        at: '2026-12-04T09:05:00.000Z',
        text: 'The hard part',
        timeLabel: '09:05',
        afterMidnight: false,
        outOfDay: false,
      },
      target: null,
    },
    {
      id: 'event-2',
      at: '2026-12-04T09:05:00.000Z',
      day: '2026-12-04',
      type: 'event_annotated',
      kind: 'annotation',
      timeLabel: '09:05',
      afterMidnight: false,
      outOfDay: false,
      sentence: 'The hard part',
      subject: null,
      annotation: null,
      target: {
        id: 'event-1',
        timeLabel: '09:00',
        sentence: 'Created "Deep work", 09:00–10:00',
      },
    },
    {
      id: 'event-3',
      at: '2026-12-04T11:20:00.000Z',
      day: '2026-12-04',
      type: 'habit_ticked',
      kind: 'system',
      timeLabel: '11:20',
      afterMidnight: false,
      outOfDay: false,
      sentence: 'Ticked "Read 20 pages"',
      subject: { kind: 'habit', label: 'Read 20 pages' },
      annotation: null,
      target: null,
    },
    {
      id: 'event-4',
      at: '2026-12-05T00:12:00.000Z',
      day: '2026-12-04',
      type: 'session_stopped',
      kind: 'system',
      timeLabel: '00:12',
      afterMidnight: true,
      outOfDay: false,
      sentence: 'Stopped "Deep work" after 22m',
      subject: { kind: 'block', label: 'Deep work' },
      annotation: null,
      target: null,
    },
  ],
  generatedAt: '2026-12-04T20:00:00.000Z',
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
      [LOG_SNAPSHOT_KEY]: JSON.stringify({ payload, fetchedAt: '2026-12-04T20:00:00.000Z' }),
    }),
  });
}

function render(): string {
  return renderToStaticMarkup(<LogDrawer day="2026-12-04" onClose={() => undefined} />);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('LogDrawer', () => {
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

  it('offers a one-line note only where no note exists', () => {
    mountLog(base);
    const html = render();

    // event-1 is already annotated; event-2 and event-4 are not.
    expect(html).not.toContain('Add note for 09:00');
    expect(html).toContain('Add note for 09:05');
    expect(html).toContain('Add note for 00:12');
    expect(html).toContain('Add note');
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

  it('opens on "Reading the log" with no cached read', () => {
    vi.stubGlobal('window', { localStorage: fakeStorage() });
    const html = render();

    expect(html).toContain('Reading the log…');
    expect(html).not.toContain('Created &quot;Deep work&quot;');
  });

  it('does not render another day from the one-day cache', () => {
    mountLog({ ...base, date: '2026-12-03' });
    const html = render();

    expect(html).toContain('Reading the log…');
    expect(html).not.toContain('The hard part');
  });
});
