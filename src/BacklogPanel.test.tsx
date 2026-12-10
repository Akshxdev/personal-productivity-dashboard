import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { BacklogItem } from './api';
import type { BacklogWriteResult } from './backlog';
import {
  BacklogPanel,
  deferTargetDay,
  dismissReasonError,
  nextRowIndex,
  scheduleStartError,
} from './BacklogPanel';

/**
 * The rail's first paint is static markup, so these tests read the words and
 * controls the panel commits to before any effect runs. The three verbs also
 * expose their pure guards here; the service checks every one again.
 */

const NOW = new Date('2026-12-10T12:00:00.000Z');

function item(overrides: Partial<BacklogItem> = {}): BacklogItem {
  return {
    id: 'backlog-1',
    blockId: 'block-1',
    cause: 'missed',
    note: '',
    status: 'open',
    day: '2026-12-08',
    startMin: 540,
    endMin: 600,
    title: 'Deep work',
    enteredAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    resolvedAt: null,
    rescheduledBlockId: null,
    rescheduledDay: null,
    late: false,
    dropReason: null,
    ...overrides,
  };
}

function noop(): Promise<BacklogWriteResult> {
  return Promise.reject(new Error('not used in static markup'));
}

function render(
  items: readonly BacklogItem[] | null,
  options: { open?: boolean; status?: 'ok' | 'loading' | 'offline' } = {},
): string {
  const { open = false, status = 'ok' } = options;
  return renderToStaticMarkup(
    <BacklogPanel
      items={items}
      status={status}
      now={NOW}
      today="2026-12-10"
      open={open}
      onToggle={() => undefined}
      onNote={noop}
      onReschedule={noop}
      onDrop={noop}
      onRetry={() => undefined}
    />,
  );
}

function text(html: string): string {
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

describe('the compact rail line', () => {
  it('says the count and the oldest age in one line', () => {
    const html = render([
      item({ id: 'oldest', enteredAt: '2026-12-04T12:00:00.000Z' }),
      item({ id: 'b', enteredAt: '2026-12-06T12:00:00.000Z' }),
      item({ id: 'c', enteredAt: '2026-12-08T12:00:00.000Z' }),
      item({ id: 'd', enteredAt: '2026-12-09T12:00:00.000Z' }),
      item({ id: 'done', status: 'done' }),
    ]);

    expect(text(html)).toContain('Backlog 4 · oldest 6d');
  });

  it('shows no wall of cards until it is opened', () => {
    const html = render([item()]);

    expect(html).not.toContain('backlog-list');
    expect(html).not.toContain('backlog-item');
    expect(html).toContain('aria-expanded="false"');
  });

  it('reads an empty queue as clear, not as a missing age', () => {
    const html = render([item({ status: 'dropped' })]);
    expect(text(html)).toContain('Backlog 0 · clear');
  });

  it('does not claim an empty queue while it is still reading', () => {
    expect(text(render(null, { status: 'loading' }))).toContain('Backlog reading…');
  });
});

describe('an item in the open queue', () => {
  it('shows its cause as a word, its planned window and one line of note', () => {
    const html = render(
      [
        item({
          cause: 'interrupted',
          note: 'A deploy took the hour.',
          day: '2026-12-08',
          startMin: 540,
          endMin: 600,
        }),
      ],
      { open: true },
    );
    const words = text(html);

    expect(words).toContain('interrupted');
    expect(words).toContain('planned 2026-12-08 09:00–10:00');
    expect(html).toContain('class="idea-input backlog-note-input"');
    expect(html).toContain('value="A deploy took the hour."');
    expect(html).toMatch(/maxlength="200"/i);
  });

  it('is a focusable row, and Enter is the documented way to its verbs', () => {
    const html = render([item()], { open: true });

    expect(html).toMatch(/<article[^>]*data-backlog-row="backlog-1"/);
    expect(html).toMatch(/<article[^>]*tabindex="0"/);
    expect(html).toContain('title="Enter opens the verbs"');
  });

  it('reads an empty queue as an achievement when opened', () => {
    const words = text(render([], { open: true }));
    expect(words).toContain('Queue clear.');
    expect(words).toContain('Nothing is waiting');
  });
});

describe('the three verbs', () => {
  it('labels them Schedule, Defer and Dismiss', () => {
    const html = render([item()], { open: true });

    expect(html).toContain('>Schedule<');
    expect(html).toContain('>Defer<');
    expect(html).toContain('>Dismiss<');
  });

  it('Schedule takes a day and a start, and sends both', () => {
    const html = render([item()], { open: true });

    expect(html).toContain('type="date"');
    expect(html).toContain('type="time"');
    expect(html).toContain('step="900"');
    expect(html).toContain('>Start<');
    expect(scheduleStartError('09:15')).toBeNull();
    expect(scheduleStartError('09:07')).toBe('Pick a start on the quarter hour.');
    expect(scheduleStartError('')).toBe('Pick a start time.');
  });

  it('Defer keeps the note and moves the item out of today', () => {
    const html = render([item()], { open: true });

    expect(html).toContain(
      'title="Move it out of today and onto tomorrow, keeping its note."',
    );
    expect(deferTargetDay('2026-12-10')).toBe('2026-12-11');
    expect(deferTargetDay('2026-12-31')).toBe('2027-01-01');
  });

  it('Dismiss needs a reason before it writes anything', () => {
    const html = render([item()], { open: true });

    expect(html).toContain('aria-controls="backlog-drop-backlog-1"');
    expect(html).toContain('aria-expanded="false"');
    expect(dismissReasonError('')).toBe('Dismissing an item needs a reason.');
    expect(dismissReasonError('   ')).toBe('Dismissing an item needs a reason.');
    expect(dismissReasonError('Not worth another hour.')).toBeNull();
  });
});

describe('keyboard arithmetic', () => {
  it('walks the rows with arrows and wraps at both ends', () => {
    expect(nextRowIndex(0, 4, 1)).toBe(1);
    expect(nextRowIndex(3, 4, 1)).toBe(0);
    expect(nextRowIndex(0, 4, -1)).toBe(3);
    expect(nextRowIndex(-1, 0, 1)).toBe(-1);
  });
});
