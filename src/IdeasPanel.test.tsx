import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Idea } from './api';
import {
  IdeasPanel,
  ideaListAction,
  ideaTagError,
  submitIdeaCapture,
  submitIdeaEdit,
  type IdeasStatus,
} from './IdeasPanel';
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
    expect(html).toContain('aria-label="Status filter"');
    expect(html).toContain('role="radiogroup"');
    expect(strip(html)).toContain('All');
    expect(html).toContain('Filter by tag');
    expect(strip(html)).toContain('reading');
  });

  it('checks the status the default filter asks for, on the filter chips', () => {
    const html = render(three, 'ok');
    const filterHtml = html.slice(
      html.indexOf('Status filter'),
      html.indexOf('Filter by tag'),
    );
    expect(filterHtml).toContain('aria-checked="true" tabindex="0" data-checked="">Open');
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

describe('capturing an idea on one line', () => {
  it('renders one line: the title input and its Add button, no body field', () => {
    const html = render([], 'ok');
    expect(html).toContain('id="idea-new-title"');
    expect(html).toContain('New idea — Enter adds');
    expect(html).not.toContain('idea-new-body');
    expect(html).not.toContain('What is it?');
    expect(strip(html)).toContain('Add');
  });

  it('disables Add while the line is empty', () => {
    const html = render([], 'ok');
    expect(html).toMatch(/class="panel-button idea-add" disabled/);
  });

  it('never writes an empty capture', async () => {
    let writes = 0;
    const failures: string[] = [];
    const saved = await submitIdeaCapture({
      title: '   ',
      write: async () => {
        writes += 1;
        return { ok: true, value: idea() };
      },
      onSaved: () => failures.push('saved'),
      onFailed: (detail) => failures.push(detail),
    });
    expect(saved).toBe(false);
    expect(writes).toBe(0);
    expect(failures).toEqual(['An idea needs a title.']);
  });

  it('trims the line and clears it only when the write answers ok', async () => {
    const events: string[] = [];
    let release: (result: IdeaWriteResult) => void = () => undefined;
    const gate = new Promise<IdeaWriteResult>((resolve) => {
      release = resolve;
    });
    const saving = submitIdeaCapture({
      title: '  A rough thought  ',
      write: async (input) => {
        events.push('write:' + input.title + ':' + String(input.body === ''));
        return gate;
      },
      onSaved: () => events.push('saved'),
      onFailed: (detail) => events.push('failed:' + detail),
    });
    await Promise.resolve();
    expect(events).toEqual(['write:A rough thought:true']);

    release({ ok: true, value: idea({ title: 'A rough thought' }) });
    await expect(saving).resolves.toBe(true);
    expect(events).toEqual(['write:A rough thought:true', 'saved']);
  });

  it('keeps the words and shows the refusal when the write fails', async () => {
    const failures: string[] = [];
    const saved = await submitIdeaCapture({
      title: 'Kept words',
      write: async () => ({ ok: false, detail: 'The service did not answer.' }),
      onSaved: () => failures.push('saved'),
      onFailed: (detail) => failures.push(detail),
    });
    expect(saved).toBe(false);
    expect(failures).toEqual(['The service did not answer.']);
  });
});

describe('the queue keyboard map', () => {
  it('maps j and k to the next and previous card', () => {
    expect(ideaListAction({ key: 'j', inField: false, modified: false })).toBe('next');
    expect(ideaListAction({ key: 'k', inField: false, modified: false })).toBe('prev');
  });

  it('maps e to edit and x to toggle done', () => {
    expect(ideaListAction({ key: 'e', inField: false, modified: false })).toBe('edit');
    expect(ideaListAction({ key: 'x', inField: false, modified: false })).toBe('toggle-done');
  });

  it('answers the same for a capital key', () => {
    expect(ideaListAction({ key: 'J', inField: false, modified: false })).toBe('next');
    expect(ideaListAction({ key: 'X', inField: false, modified: false })).toBe('toggle-done');
  });

  it('never takes a key typed into a field', () => {
    for (const key of ['j', 'k', 'e', 'x']) {
      expect(ideaListAction({ key, inField: true, modified: false })).toBeNull();
    }
  });

  it('never takes a modified key', () => {
    expect(ideaListAction({ key: 'j', inField: false, modified: true })).toBeNull();
    expect(ideaListAction({ key: 'e', inField: false, modified: true })).toBeNull();
  });

  it('leaves every other key alone', () => {
    for (const key of ['a', 'Enter', 'Escape', 'ArrowDown', ' ']) {
      expect(ideaListAction({ key, inField: false, modified: false })).toBeNull();
    }
  });

  it('says the keys on the panel, where a person can see them', () => {
    const text = strip(render(three, 'ok'));
    expect(text).toContain('j / k move · e edit · x toggle done');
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

  it('offers Edit on the title row, without the card becoming a form', () => {
    const html = render([idea({ title: 'Editable in place' })], 'ok');
    expect(html).toContain('idea-title-row');
    expect(strip(html)).toContain('Edit');
    expect(html).not.toContain('idea-edit-title-idea-1');
  });

  it('keeps one tab stop for the queue: the first visible card', () => {
    const html = render(three, 'ok');
    expect(html).toContain('data-idea-id="a" tabindex="0"');
    expect(html).toContain('data-idea-id="b" tabindex="-1"');
  });
});

describe('the status chips', () => {
  it.each([
    ['open', 'Open'],
    ['done', 'Done'],
    ['dropped', 'Dropped'],
  ] as const)(
    'checks the %s chip on a %s idea, beside its Q number',
    (status, label) => {
      const html = render(
        [
          idea({
            status,
            dropReason: status === 'dropped' ? 'Decided against.' : null,
          }),
        ],
        'ok',
        new Set(),
        { status: 'all', tag: null },
      );
      expect(html).toContain('Q1');
      expect(html).toContain('aria-label="Status for An idea"');
      expect(html).toContain(
        'data-status="' + status + '" data-slot="segmented-control-item" role="radio" type="button" aria-checked="true"',
      );
      expect(strip(html)).toContain(label);
    },
  );

  it('names the card and its status for a reader landing on it', () => {
    const html = render([idea({ title: 'Named card', status: 'done' })], 'ok', new Set(), {
      status: 'all',
      tag: null,
    });
    expect(html).toContain('aria-label="Q1 Named card, Done"');
  });

  it('uses shared isEditableTarget and leaveEditableTarget so ActionLine Escape stays inside a modal sheet', () => {
    const source =
      (import.meta.glob('./IdeasPanel.tsx', {
        query: '?raw',
        import: 'default',
        eager: true,
      }) as Record<string, string>)['./IdeasPanel.tsx'] ?? '';
    expect(source).toContain('isEditableTarget(target)');
    expect(source).toContain('leaveEditableTarget(event.currentTarget)');
    expect(source).not.toContain("target.closest('input, textarea, select')");
  });
});
