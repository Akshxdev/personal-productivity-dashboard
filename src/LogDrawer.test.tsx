import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DayLogPayload } from './api';
import { LogDrawer } from './LogDrawer';
import { LOG_SNAPSHOT_KEY } from './cache';

/**
 * A render smoke test for the drawer's shell and its rows. Effects do not run
 * in static markup, so the snapshot is the first paint: the service is down,
 * the last confirmed read is on screen, and no spinner is needed.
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
      sentence: 'Created a block',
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
      annotation: null,
      target: { id: 'event-1', timeLabel: '09:00', sentence: 'Created a block' },
    },
    {
      id: 'event-3',
      at: '2026-12-05T00:12:00.000Z',
      day: '2026-12-04',
      type: 'session_stopped',
      kind: 'system',
      timeLabel: '00:12',
      afterMidnight: true,
      outOfDay: false,
      sentence: 'Stopped a session after 22m',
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
  it('renders the day, the system glyph, the note glyph and their sentences', () => {
    mountLog(base);
    const html = render();

    expect(html).toContain('Log');
    expect(html).toContain('Friday 4 December');
    expect(html).toContain('aria-label="Close log"');

    // Two kinds, two glyphs, two classes: the system's fact and the person's
    // note are never mistaken for each other.
    expect(html).toContain('data-kind="system"');
    expect(html).toContain('data-kind="annotation"');
    expect(html).toContain('▸');
    expect(html).toContain('✎');
    expect(html).toContain('System event:');
    expect(html).toContain('Your note:');

    expect(html).toContain('Created a block');
    expect(html).toContain('The hard part');
    expect(html).toContain('on ');
    expect(html).toContain('09:00');
    expect(html).toContain('Edit note for 09:00');
    expect(html).toContain('Add note for 09:05');
  });

  it('marks a wall time after midnight that belongs to the previous day', () => {
    mountLog(base);
    const html = render();

    expect(html).toContain('00:12');
    expect(html).toContain('+1 day');
    expect(html).toContain('Stopped a session after 22m');
  });

  it('says a day has nothing yet instead of showing an empty box', () => {
    mountLog({ ...base, entries: [] });
    const html = render();

    expect(html).toContain('Nothing has happened yet today');
    expect(html).toContain('never what you planned');
    expect(html).not.toContain('data-kind=');
  });

  it('carries the seal and still offers annotations on a sealed day', () => {
    mountLog({ ...base, sealed: true });
    const html = render();

    expect(html).toContain('sealed day');
    expect(html).toContain('annotations can still be added');
    expect(html).toContain('Annotate');
  });

  it('opens on "Reading the log" with no cached read', () => {
    vi.stubGlobal('window', { localStorage: fakeStorage() });
    const html = render();

    expect(html).toContain('Reading the log…');
    expect(html).not.toContain('Created a block');
  });

  it('does not render another day from the one-day cache', () => {
    mountLog({ ...base, date: '2026-12-03' });
    const html = render();

    expect(html).toContain('Reading the log…');
    expect(html).not.toContain('The hard part');
  });
});
