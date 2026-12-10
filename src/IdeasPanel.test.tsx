import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Idea } from './api';
import { IdeasPanel, ideaTagError, submitIdeaEdit, type IdeasStatus } from './IdeasPanel';
import { MAX_TAG_LENGTH, MAX_TAGS } from '../service/ideas.mjs';
import type { IdeaFilter, IdeaListWriteResult, IdeaWriteResult } from './ideas';

/**
 * Static markup is the first paint and the state surface: the queue, the
 * filters, the hidden count and every card fact must be readable from the HTML
 * before any effect has run. Interaction is covered where the fact is written:
 * service/ideas.test.mjs for status, the action line, tags, reorder and pick.
 */

function idea(overrides: Partial<Idea> = {}): Idea {
  return {
    id: 'idea-1',
    title: 'An idea',
    body: '',
    status: 'open',
    actionTaken: '',
    qOrder: 0,
    tags: [],
    dropReason: null,
    createdAt: '2026-12-04T10:00:00.000Z',
    updatedAt: '2026-12-04T10:00:00.000Z',
    droppedAt: null,
    picks: [],
    ...overrides,
  };
}

const three: Idea[] = [
  idea({ id: 'a', title: 'Rework the landing page', qOrder: 0, tags: ['work'] }),
  idea({ id: 'b', title: 'Read the paper', qOrder: 1, tags: ['work', 'reading'] }),
  idea({
    id: 'c',
    title: 'An old thing',
    qOrder: 2,
    status: 'done',
    dropReason: null,
  }),
];

function noopIdea(): Promise<IdeaWriteResult> {
  return Promise.reject(new Error('not used in static markup'));
}

function noopList(): Promise<IdeaListWriteResult> {
  return Promise.reject(new Error('not used in static markup'));
}

function render(
  ideas: readonly Idea[] | null,
  status: IdeasStatus,
  unsavedIds: ReadonlySet<string> = new Set(),
  initialFilter: IdeaFilter = { status: 'open', tag: null },
): string {
  return renderToStaticMarkup(
    <IdeasPanel
      day="2026-12-04"
      sealed={false}
      ideas={ideas}
      status={status}
      unsavedIds={unsavedIds}
      onCreate={noopIdea}
      onPatch={noopIdea}
      onPick={noopIdea}
      onReorder={noopList}
      initialFilter={initialFilter}
      onRetry={() => undefined}
      onClose={() => undefined}
    />,
  );
}

function strip(html: string): string {
  return html.replace(/<[^>]*>/g, ' ');
}

describe('the ideas rail states', () => {
  it('says it is reading when nothing was read and nothing was cached', () => {
    const html = render(null, 'loading');
    expect(strip(html)).toContain('Reading ideas…');
    expect(html).not.toContain('idea-list');
  });

  it('says the service is down rather than showing an empty queue', () => {
    const text = strip(render(null, 'offline'));
    expect(text).toContain('The service is not answering');
    expect(text).not.toContain('No ideas yet');
  });

  it('shows the empty state when the last read had no ideas', () => {
    const text = strip(render([], 'ok'));
    expect(text).toContain('No ideas yet');
    expect(text).toContain('does not need a time');
  });

  it('marks a bad answer without hiding the last good read', () => {
    const html = render(three, 'bad-answer');
    expect(strip(html)).toContain('bad answer · showing the last read');
    expect(html).toContain('idea-list');
  });

  it('marks a list that could not be cached', () => {
    expect(strip(render(three, 'not-cached'))).toContain('not cached · storage full');
  });

  it('offers a retry when the service is away', () => {
    expect(render(three, 'offline')).toContain('Try again');
  });
});

describe('the queue and its filters', () => {
  it('shows the queue position, Q1 first', () => {
    const html = render(three, 'ok');
    expect(html).toContain('Queue position 1');
    expect(html).toContain('Q1');
    expect(html).toContain('Q2');
  });

  it('says how many open ideas a default filter hid', () => {
    const text = strip(render(three, 'ok'));
    expect(text).toContain('Showing 2 of 3');
    expect(text).toContain('1 hidden');
  });

  it('renders a status filter and the tags to filter by', () => {
    const html = render(three, 'ok');
    expect(html).toContain('id="idea-filter-status"');
    expect(strip(html)).toContain('All statuses');
    expect(html).toContain('Filter by tag');
    expect(strip(html)).toContain('reading');
  });

  it('writes the empty filter state with the hidden count', () => {
    const done = [idea({ id: 'd', qOrder: 0, status: 'done' })];
    const text = strip(render(done, 'ok'));
    expect(text).toContain('No open ideas');
    expect(text).toContain('1 hidden by this filter');
    expect(text).toContain('Show all ideas');
  });

  it('keeps the queue arrows reachable and disables the ends', () => {
    const html = render(three, 'ok');
    expect(html).toContain('Move Rework the landing page up the queue');
    expect(html).toContain('Move Read the paper down the queue');
    expect(html).toMatch(
      /aria-label="Move Rework the landing page up the queue"[^>]*disabled/,
    );
    expect(html).toMatch(/aria-label="Move Read the paper down the queue"[^>]*disabled/);
  });
});

describe('saving an edit', () => {
  it('keeps the form open until the write answers, then closes it', async () => {
    let release: (result: IdeaWriteResult) => void = () => undefined;
    const gate = new Promise<IdeaWriteResult>((resolve) => {
      release = resolve;
    });
    const events: string[] = [];

    const saving = submitIdeaEdit({
      write: () => gate,
      onSaved: () => events.push('saved'),
      onFailed: () => events.push('failed'),
    });

    // While the answer is still out, the form must not close as if settled.
    await Promise.resolve();
    expect(events).toEqual([]);

    release({ ok: true, value: idea({ title: 'New title' }) });
    await expect(saving).resolves.toBe(true);
    expect(events).toEqual(['saved']);
  });

  it('keeps the form open and shows the refusal when the write fails', async () => {
    const events: string[] = [];
    const failures: string[] = [];

    const saved = await submitIdeaEdit({
      write: async () => ({ ok: false, detail: 'The change was refused.' }),
      onSaved: () => events.push('saved'),
      onFailed: (detail) => failures.push(detail),
    });

    expect(saved).toBe(false);
    expect(events).toEqual([]);
    expect(failures).toEqual(['The change was refused.']);
  });
});

describe('the tag limits are the service limits', () => {
  it('refuses a tag longer than the service allows, in its numbers', () => {
    expect(ideaTagError('x'.repeat(MAX_TAG_LENGTH + 1), [])).toBe(
      `A tag is at most ${MAX_TAG_LENGTH} characters.`,
    );
    expect(ideaTagError('short', [])).toBeNull();
  });

  it('refuses more tags than the service allows, in its numbers', () => {
    const full = Array.from({ length: MAX_TAGS }, (_, index) => `tag-${index}`);
    expect(ideaTagError('one more', full)).toBe(
      `An idea carries at most ${MAX_TAGS} tags.`,
    );
  });

  it('imports the limits from the service module instead of copying them', async () => {
    const panelSource =
      (import.meta.glob('./IdeasPanel.tsx', {
        query: '?raw',
        import: 'default',
        eager: true,
      }) as Record<string, string>)['./IdeasPanel.tsx'] ?? '';
    expect(panelSource).toContain("from '../service/ideas.mjs'");
    expect(panelSource).toContain('MAX_TAG_LENGTH');
    expect(panelSource).toContain('MAX_TAGS');
    expect(panelSource).not.toMatch(/tag\.length > 24/);
    expect(panelSource).not.toMatch(/tags\.length >= 8/);
  });
});

describe('one idea card', () => {
  it('draws the action-taken line, blank until something is done', () => {
    const html = render([idea()], 'ok');
    expect(strip(html)).toContain('Action taken');
    expect(html).toContain('Blank until something is done');
  });

  it('shows tags as chips that can be removed', () => {
    const html = render([idea({ tags: ['work', 'reading'] })], 'ok');
    expect(strip(html)).toContain('work');
    expect(strip(html)).toContain('reading');
    expect(html).toContain('Remove the tag work');
    expect(html).toContain('Add a tag to An idea');
  });

  it('shows a dropped idea with its time and reason, not as deleted', () => {
    const html = render(
      [
        idea({
          status: 'dropped',
          droppedAt: '2026-12-04T11:00:00.000Z',
          dropReason: 'Not worth a slot.',
        }),
      ],
      'ok',
      new Set(),
      { status: 'all', tag: null },
    );
    const text = strip(html);
    expect(text).toContain('dropped');
    expect(text).toContain('Not worth a slot.');
  });

  it('says where a picked idea landed', () => {
    const html = render(
      [
        idea({
          picks: [
            { blockId: 'b1', day: '2026-12-04', startMin: 540, endMin: 570 },
          ],
        }),
      ],
      'ok',
    );
    expect(strip(html)).toContain('picked today');
    expect(strip(html)).toContain('09:00');
  });

  it('marks a card whose last write was not saved', () => {
    expect(strip(render([idea()], 'rejected', new Set(['idea-1'])))).toContain(
      'not saved',
    );
  });
});
