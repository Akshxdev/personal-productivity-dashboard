import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  MAX_BACKLOG_NOTE_LENGTH,
  MAX_DROP_REASON_LENGTH,
  ageDays,
} from '../service/backlog.mjs';
import type { BacklogItem } from './api';
import type { BacklogWriteResult } from './backlog';
import {
  BacklogNoteField,
  BacklogPanel,
  deferTargetDay,
  dismissReasonError,
  flushNoteOnPageHide,
  nextRowIndex,
  scheduleStartError,
} from './BacklogPanel';

/**
 * The rail's first paint is static markup, so these tests read the words and
 * controls the panel commits to before any effect runs: the compact line, the
 * rows, the states, and the ARIA facts a render can state.
 *
 * The rules the fields check are the service's rules, and they are asserted
 * against the service's own sentences here. What a click, a key and a refusal
 * actually do is a browser fact; it is driven in
 * `tests/e2e/backlog.spec.ts`, where the panel is mounted and typed into for
 * real.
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
  options: {
    open?: boolean;
    status?: 'ok' | 'loading' | 'offline';
    dropActive?: boolean;
    today?: string;
    now?: Date;
    blocks?: readonly { startMin: number; endMin: number; interrupted?: boolean }[];
  } = {},
): string {
  const {
    open = false,
    status = 'ok',
    dropActive = false,
    today = '2026-12-10',
    now = NOW,
    blocks = [],
  } = options;
  return renderToStaticMarkup(
    <BacklogPanel
      items={items}
      status={status}
      now={now}
      today={today}
      blocks={blocks}
      open={open}
      dropActive={dropActive}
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

  it('does not point aria-controls at a panel it has not mounted', () => {
    const collapsed = render([item()]);
    expect(collapsed).not.toContain('aria-controls');
    expect(collapsed).not.toContain('backlog-panel');

    const opened = render([item()], { open: true });
    expect(opened).toContain('aria-controls="backlog-panel"');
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
    // The cap is the service's cap, not a second copy of the number.
    expect(html).toMatch(new RegExp(`maxlength="${MAX_BACKLOG_NOTE_LENGTH}"`, 'i'));
  });

  it('is a labelled group, not a focusable widget claiming an Enter shortcut', () => {
    const html = render([item()], { open: true });

    expect(html).toMatch(/<article[^>]*data-backlog-row="backlog-1"/);
    expect(html).toMatch(/<article[^>]*role="group"/);
    expect(html).toMatch(/<article[^>]*aria-labelledby="backlog-title-backlog-1"/);
    // The row is a container of real controls. Focus goes to them; the row
    // itself is not a widget and does not claim a key it does not own.
    expect(html).not.toMatch(/<article[^>]*tabindex/);
    expect(html).not.toMatch(/<article[^>]*aria-keyshortcuts/);
    expect(html).not.toContain('title="Enter moves');
  });

  it('marks a draft that differs from the record as unsaved', () => {
    const html = renderToStaticMarkup(
      <BacklogNoteField
        id="note-1"
        draft="typed but not saved"
        saved={false}
        busy={false}
        error={null}
        conflict={null}
        maxLength={MAX_BACKLOG_NOTE_LENGTH}
        onChange={() => undefined}
        onBlur={() => undefined}
        onKeyDown={() => undefined}
        onUseSaved={() => undefined}
      />,
    );

    expect(html).toContain('value="typed but not saved"');
    expect(html).toContain('>unsaved<');
    expect(html).not.toContain('aria-busy');
    expect(html).not.toContain('aria-invalid');
  });

  it('writes the saving, refused and conflict states instead of hiding them', () => {
    const field = (overrides: Partial<Parameters<typeof BacklogNoteField>[0]>) => (
      <BacklogNoteField
        id="note-1"
        draft="typed"
        saved={false}
        busy={false}
        error={null}
        conflict={null}
        maxLength={MAX_BACKLOG_NOTE_LENGTH}
        onChange={() => undefined}
        onBlur={() => undefined}
        onKeyDown={() => undefined}
        onUseSaved={() => undefined}
        {...overrides}
      />
    );

    const saving = renderToStaticMarkup(field({ busy: true }));
    expect(saving).toContain('saving…');
    expect(saving).toContain('aria-busy="true"');

    const refused = renderToStaticMarkup(field({ error: 'The note was not saved.' }));
    expect(refused).toContain('aria-invalid="true"');
    expect(refused).toContain('role="alert"');
    expect(refused).toContain('aria-describedby="note-1-keys note-1-error"');

    const conflict = renderToStaticMarkup(field({ conflict: 'from elsewhere' }));
    expect(conflict).toContain('The record changed this note. Your draft is kept.');
    expect(conflict).toContain('Use the saved note');
  });

  it('reads an empty queue as an achievement when opened', () => {
    const words = text(render([], { open: true }));
    expect(words).toContain('Queue clear.');
    expect(words).toContain('Nothing is waiting');
  });
});

describe('the default reschedule slot', () => {
  const TODAY = '2026-12-16';
  const AT_0930 = new Date(2026, 11, 16, 9, 30, 0);

  it('moves an interrupted item off the urgent slot to the next free slot', () => {
    const html = render(
      [item({ cause: 'interrupted', day: TODAY, startMin: 570, endMin: 630 })],
      {
        open: true,
        today: TODAY,
        now: AT_0930,
        blocks: [
          { startMin: 570, endMin: 630 },
          { startMin: 570, endMin: 630, interrupted: true },
        ],
      },
    );

    expect(html).toMatch(/id="backlog-start-backlog-1"[^>]*value="10:30"/);
  });

  it('keeps a future non-overlapping start for a missed item', () => {
    const html = render(
      [item({ cause: 'missed', day: TODAY, startMin: 600, endMin: 660 })],
      {
        open: true,
        today: TODAY,
        now: AT_0930,
        blocks: [],
      },
    );

    expect(html).toMatch(/id="backlog-start-backlog-1"[^>]*value="10:00"/);
  });

  it('keeps the original start when the day is full', () => {
    const html = render(
      [item({ cause: 'interrupted', day: TODAY, startMin: 570, endMin: 630 })],
      {
        open: true,
        today: TODAY,
        now: AT_0930,
        blocks: [{ startMin: 0, endMin: 1440 }],
      },
    );

    expect(html).toMatch(/id="backlog-start-backlog-1"[^>]*value="09:30"/);
  });
});

describe('the three verbs', () => {
  it('labels them Schedule, Defer and Dismiss', () => {
    const html = render([item()], { open: true });

    expect(html).toContain('>Schedule<');
    expect(html).toContain('>Defer<');
    expect(html).toContain('>Dismiss<');
  });

  it('renders both verb forms with native validation turned off', () => {
    const open = render([item()], { open: true });

    expect(open).toMatch(/class="backlog-reschedule" noValidate/);
    expect(open).toContain('type="time"');
    expect(open).toContain('step="900"');
    // The reason form is mounted only when it is opened; the panel's own
    // rules then own the sentence instead of the browser's bubble.
    expect(open).not.toContain('backlog-reason-input');
  });

  it('keeps the note cap and the reason cap as the service states them', () => {
    expect(MAX_BACKLOG_NOTE_LENGTH).toBe(200);
    expect(MAX_DROP_REASON_LENGTH).toBe(200);
  });
});

describe('the schedule rule, imported from the service', () => {
  it('accepts a quarter-hour start that fits inside the day', () => {
    expect(scheduleStartError('09:15', 60)).toBeNull();
    expect(scheduleStartError('23:00', 60)).toBeNull();
  });

  it('refuses a start the grid cannot draw, in the service’s words', () => {
    expect(scheduleStartError('09:07', 60)).toBe(
      'startMin and endMin must be multiples of 15.',
    );
    expect(scheduleStartError('', 60)).toBe('Pick a start time.');
  });

  it('refuses a block that would end after midnight, in the service’s words', () => {
    expect(scheduleStartError('23:45', 60)).toBe(
      'The block must stay inside 0..1440 minutes.',
    );
  });

  it('refuses an item with no usable length instead of padding it to a quarter hour', () => {
    // The old caller padded a zero-length item to 15 minutes, so the field
    // said yes to a duration the service refuses.
    expect(scheduleStartError('09:15', 0)).toBe(
      'startMin must be earlier than endMin.',
    );
    expect(scheduleStartError('09:15', -15)).toBe(
      'startMin must be earlier than endMin.',
    );
  });
});

describe('the dismiss rule, imported from the service', () => {
  it('refuses a blank reason in the service’s own words', () => {
    expect(dismissReasonError('')).toBe('Dropping an item needs a reason.');
    expect(dismissReasonError('   ')).toBe('Dropping an item needs a reason.');
  });

  it('refuses a reason longer than the cap', () => {
    expect(dismissReasonError('x'.repeat(MAX_DROP_REASON_LENGTH + 1))).toBe(
      `A reason must be at most ${MAX_DROP_REASON_LENGTH} characters.`,
    );
  });

  it('accepts a real reason', () => {
    expect(dismissReasonError('Not worth another hour.')).toBeNull();
  });
});

describe('defer', () => {
  it('targets the next day, across a month and a year', () => {
    expect(deferTargetDay('2026-12-10')).toBe('2026-12-11');
    expect(deferTargetDay('2026-12-31')).toBe('2027-01-01');
  });

  it('says it lands in the first free slot, which is what the service does', () => {
    const html = render([item()], { open: true });
    expect(html).toContain(
      'Move it to tomorrow&#x27;s first free slot. The note stays with the item.',
    );
  });
});

describe('the pagehide flush, when the tab is going', () => {
  it('writes the trimmed draft with keepalive so the request outlives the page', async () => {
    const calls: Array<{ id: string; note: string; options: unknown }> = [];
    const failures: string[] = [];

    const flushed = await flushNoteOnPageHide({
      id: 'backlog-1',
      draft: '  a note typed while closing  ',
      saved: '',
      save: async (id, note, options) => {
        calls.push({ id, note, options });
        return { ok: true, value: item({ note }) };
      },
      onFailure: (detail) => failures.push(detail),
    });

    expect(flushed).toBe(true);
    expect(calls).toEqual([
      { id: 'backlog-1', note: 'a note typed while closing', options: { keepalive: true } },
    ]);
    expect(failures).toEqual([]);
  });

  it('reports a refused pagehide write instead of swallowing it', async () => {
    const failures: string[] = [];

    const flushed = await flushNoteOnPageHide({
      id: 'backlog-1',
      draft: 'typed',
      saved: '',
      save: async () => ({ ok: false, detail: 'The change was refused.' }),
      onFailure: (detail) => failures.push(detail),
    });

    expect(flushed).toBe(false);
    expect(failures).toEqual(['The change was refused.']);
  });

  it('reports a pagehide write that never answered', async () => {
    const failures: string[] = [];

    const flushed = await flushNoteOnPageHide({
      id: 'backlog-1',
      draft: 'typed',
      saved: '',
      save: async () => {
        throw new Error('gone');
      },
      onFailure: (detail) => failures.push(detail),
    });

    expect(flushed).toBe(false);
    expect(failures).toEqual(['The note was not saved. The record did not answer.']);
  });

  it('owes nothing when the trimmed draft is already the saved note', async () => {
    let calls = 0;
    const flushed = await flushNoteOnPageHide({
      id: 'backlog-1',
      draft: '  same  ',
      saved: 'same',
      save: async () => {
        calls += 1;
        return { ok: true, value: item() };
      },
      onFailure: () => undefined,
    });

    expect(flushed).toBe(true);
    expect(calls).toBe(0);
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

describe('the age rule, imported from the service', () => {
  it('counts whole days and never reads backwards', () => {
    expect(ageDays('2026-12-04T12:00:00.000Z', NOW)).toBe(6);
    expect(ageDays('2026-12-10T12:00:00.000Z', NOW)).toBe(0);
    expect(ageDays('not a date', NOW)).toBe(0);
  });
});

describe('the block drop target and the row drag', () => {
  it('is a named drop target at rest, without claiming a block is over it', () => {
    const html = render([item()], { open: true });

    expect(html).toContain('data-block-drop="backlog"');
    expect(html).not.toContain('data-drop-active');
    expect(html).not.toContain('Release to send the block');
  });

  it('says what a release would do only while a block is over it', () => {
    const html = render([item()], { open: true, dropActive: true });

    expect(html).toContain('data-drop-active="true"');
    expect(text(html)).toContain('Release to send the block to the backlog');
  });

  it('gives a row a pointer grip and no ghost until a drag starts', () => {
    const html = render([item()], { open: true });

    expect(html).toContain('class="backlog-drag"');
    expect(html).toContain('aria-hidden="true"');
    expect(html).not.toContain('backlog-drag-ghost');
  });
});

describe('the compact right-rail backlog card and modal overflow', () => {
  function renderCompact(
    items: readonly BacklogItem[] | null,
    status: 'ok' | 'loading' | 'offline' = 'ok',
  ): string {
    return renderToStaticMarkup(
      <BacklogPanel
        items={items}
        status={status}
        now={NOW}
        today="2026-12-10"
        open
        compact
        onToggle={() => undefined}
        onNote={noop}
        onReschedule={noop}
        onDrop={noop}
        onRetry={() => undefined}
      />,
    );
  }

  it('renders all open rows directly in the scrollable rail without a View all gate', () => {
    const six = Array.from({ length: 6 }, (_, index) =>
      item({
        id: `b-${index}`,
        blockId: `blk-${index}`,
        title: `Task ${index + 1}`,
      }),
    );
    const html = renderCompact(six);

    expect(html).toContain('class="backlog-scroll-wrap"');
    expect(html.indexOf('class="backlog-scroll-wrap"')).toBeLessThan(
      html.indexOf('class="backlog-list"'),
    );
    expect(html).toContain('class="backlog-list"');
    expect(html).toContain('data-backlog-row="b-0"');
    expect(html).toContain('Task 1');
    expect(html).toContain('Task 6');
    expect(html).toContain('class="backlog-scroll-rail"');
    expect(html).toContain('class="backlog-scroll-thumb"');
    expect(html).toMatch(/class="backlog-scroll-rail"[^>]*aria-hidden="true"/);
    expect(html).toContain('data-visible="false"');
    expect(html).not.toContain('data-scrolling="true"');
    expect(html).not.toContain('backlog-note-input');
    expect(text(html)).not.toContain('View all');
  });

  it('shows All clear when empty and handles offline without cache cleanly', () => {
    const empty = renderCompact([]);
    expect(text(empty)).toContain('All clear');
    expect(text(empty)).toContain('Drag any timeline block here to park it for later.');

    const offline = renderCompact(null, 'offline');
    expect(text(offline)).toContain('Offline · nothing cached');
    expect(text(offline)).toContain('Try again');
  });
});
