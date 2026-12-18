import { describe, expect, it } from 'vitest';
import type { Idea, ListedNote } from './api';
import {
  addIdeaTagDraft,
  appendNoteLine,
  cadenceDays,
  cadenceIdeaQueue,
  captureIdea,
  captureNoteLine,
  countKind,
  entryTags,
  filterByTag,
  filterByRange,
  filterEntries,
  groupByDay,
  inRange,
  rangeWindow,
  ideaEntries,
  isNoteConflict,
  localDayKey,
  ideaExcerpt,
  noteEntries,
  noteExcerpt,
  noteLines,
  noteTitle,
  openQueueNumbers,
  plainNoteText,
  queryWords,
  relativeDayTag,
  searchEntries,
  shortDayLabel,
  sortEntries,
  sortIdeaEntries,
  sortNoteDays,
  widenRange,
  type CadenceEntry,
  type NoteVersion,
} from './cadence';
import cadenceSource from './cadence.ts?raw';
import { checkboxKey } from './markdown';
import { MAX_TAG_LENGTH, MAX_TAGS } from '../service/ideas.mjs';

/**
 * The archive's rules, as pure functions: what the log holds, what a word
 * finds, and how the days are counted. A note from six months ago is not a
 * special case here, which is the point.
 */

/** One projection row, as `GET /api/notes` answers it. */
function listed(
  date: string,
  markdown: string,
  updatedAt = `${date}T09:00:00.000Z`,
  overrides: Partial<ListedNote> = {},
): ListedNote {
  return {
    id: date,
    date,
    title: '',
    markdown,
    createdAt: updatedAt,
    updatedAt,
    ...overrides,
  };
}

function idea(overrides: Partial<Idea> = {}): Idea {
  return {
    id: 'idea-1',
    title: 'A standing idea',
    body: 'The body of the idea',
    status: 'open',
    actionTaken: '',
    qOrder: 1,
    tags: [],
    createdAt: '2026-06-14T08:00:00.000Z',
    updatedAt: '2026-06-14T08:00:00.000Z',
    droppedAt: null,
    dropReason: null,
    picks: [],
    ...overrides,
  };
}

function entry(overrides: Partial<CadenceEntry> = {}): CadenceEntry {
  return {
    kind: 'note',
    id: '2026-06-01',
    day: '2026-06-01',
    at: '2026-06-01T09:00:00.000Z',
    title: 'A title',
    text: 'A title\n\nsome words',
    status: null,
    ...overrides,
  };
}

describe('noteEntries', () => {
  it('keeps each note as its own entry keyed by id, even on the same day', () => {
    const entries = noteEntries([
      listed('2026-06-01', 'edited words', '2026-06-01T10:00:00.000Z', { id: 'n1' }),
      listed('2026-06-01', 'evening words', '2026-06-01T18:00:00.000Z', {
        id: 'n2',
        title: 'Evening',
      }),
      listed('2026-06-02', 'another day', undefined, { id: 'n3' }),
    ]);

    expect(entries).toHaveLength(3);
    expect(entries.map((item) => item.id)).toEqual(['n1', 'n2', 'n3']);
    const first = entries.find((item) => item.id === 'n1');
    expect(first?.day).toBe('2026-06-01');
    expect(first?.text).toBe('edited words');
    expect(first?.title).toBe('edited words');
    expect(first?.hasTitle).toBe(false);
    expect(first?.at).toBe('2026-06-01T10:00:00.000Z');
    const titled = entries.find((item) => item.id === 'n2');
    expect(titled?.day).toBe('2026-06-01');
    expect(titled?.title).toBe('Evening');
    expect(titled?.hasTitle).toBe(true);
    expect(titled?.text).toBe('evening words');
  });

  it('drops a note blank in both title and markdown, but keeps a title-only note', () => {
    expect(noteEntries([listed('2026-06-01', '   ')])).toEqual([]);
    expect(
      noteEntries([listed('2026-06-01', '   ', undefined, { title: '  ', id: 'blank' })]),
    ).toEqual([]);
    const titleOnly = noteEntries([
      listed('2026-06-01', '', undefined, { id: 'titled', title: 'Daily log' }),
    ]);
    expect(titleOnly).toHaveLength(1);
    expect(titleOnly[0]?.title).toBe('Daily log');
  });

  it('drops a row whose day no calendar has', () => {
    expect(noteEntries([listed('2026-02-31', 'words')])).toEqual([]);
    expect(noteEntries([listed('not-a-day', 'words')])).toEqual([]);
  });
});

describe('ideaEntries', () => {
  it('files an idea on the local day it was created, with its status', () => {
    const [entry] = ideaEntries([idea()]);
    expect(entry?.kind).toBe('idea');
    expect(entry?.day).toBe(localDayKey('2026-06-14T08:00:00.000Z'));
    expect(entry?.status).toBe('Open');
    expect(entry?.title).toBe('A standing idea');
  });

  it('does not invent a title for an untitled idea', () => {
    expect(ideaEntries([idea({ title: '  ' })])[0]?.title).toBe('Untitled idea');
  });

  it('keeps the queue number and the tags on the entry', () => {
    // The list arrives in no particular order; the queue number comes from the
    // real queue, not from where the entry happens to sit in this array.
    const entries = ideaEntries([
      idea({ id: 'second', qOrder: 1, tags: ['infra'] }),
      idea({ id: 'first', qOrder: 0, tags: ['tooling', 'infra'] }),
    ]);

    expect(entries.find((entry) => entry.id === 'first')?.queue).toBe(1);
    expect(entries.find((entry) => entry.id === 'second')?.queue).toBe(2);
    expect(entries.find((entry) => entry.id === 'first')?.tags).toEqual(['tooling', 'infra']);
  });

  it('keeps the picks count and drop reason on the entry', () => {
    const entries = ideaEntries([
      idea({
        id: 'picked',
        picks: [
          { blockId: 'b1', day: '2026-06-14', startMin: 540, endMin: 570 },
          { blockId: 'b2', day: '2026-06-15', startMin: 600, endMin: 630 },
        ],
      }),
      idea({ id: 'dropped', status: 'dropped', dropReason: 'No longer relevant' }),
      idea({ id: 'plain' }),
    ]);

    expect(entries.find((entry) => entry.id === 'picked')?.picksCount).toBe(2);
    expect(entries.find((entry) => entry.id === 'picked')?.picks).toEqual([
      { blockId: 'b1', day: '2026-06-14', startMin: 540, endMin: 570 },
      { blockId: 'b2', day: '2026-06-15', startMin: 600, endMin: 630 },
    ]);
    expect(entries.find((entry) => entry.id === 'dropped')?.dropReason).toBe(
      'No longer relevant',
    );
    expect(entries.find((entry) => entry.id === 'plain')?.picksCount).toBe(0);
    expect(entries.find((entry) => entry.id === 'plain')?.dropReason).toBeNull();
  });

  it('keeps a one-line idea body whole, because it has no title line to skip', () => {
    const [entry] = ideaEntries([idea({ body: 'The only line' })]);
    expect(ideaExcerpt(entry?.text ?? '')).toBe('The only line');
    // The note rule would have dropped it: the first line is the note's title.
    expect(noteExcerpt('The only line')).toBe('');
  });

  it('clips a long idea body and collapses its whitespace', () => {
    expect(ideaExcerpt('  one\n\n  two  ')).toBe('one two');
    expect(ideaExcerpt('x'.repeat(300), 10)).toBe(`${'x'.repeat(9)}…`);
    expect(ideaExcerpt('short', 10)).toBe('short');
  });
});

describe('the ideas queue order and its days', () => {
  const ideas = [
    idea({
      id: 'fourth',
      qOrder: 3,
      status: 'done',
      createdAt: '2026-06-04T09:00:00.000Z',
    }),
    idea({
      id: 'second',
      qOrder: 1,
      status: 'open',
      createdAt: '2026-06-02T09:00:00.000Z',
    }),
    idea({
      id: 'first',
      qOrder: 0,
      status: 'open',
      createdAt: '2026-06-01T09:00:00.000Z',
    }),
    idea({
      id: 'third',
      qOrder: 2,
      status: 'open',
      createdAt: '2026-06-10T09:00:00.000Z',
    }),
  ];
  const entries = ideaEntries(ideas);

  it('puts open ideas Q1 first across all days, then done and dropped ideas', () => {
    const ordered = sortIdeaEntries(entries);
    expect(ordered.map((entry) => entry.id)).toEqual([
      'first',
      'second',
      'third',
      'fourth',
    ]);
    expect(ordered.map((entry) => entry.queue)).toEqual([1, 2, 3, 4]);
  });

  it('filters by the day an idea joined the queue without inverting Q1', () => {
    // 2026-06-02 is a Tuesday; its week runs Monday 1 to Sunday 7 June.
    const today = cadenceIdeaQueue(entries, { range: 'today', today: '2026-06-02' });
    expect(today.map((entry) => entry.id)).toEqual(['second']);

    const week = cadenceIdeaQueue(entries, { range: 'week', today: '2026-06-02' });
    expect(week.map((entry) => entry.id)).toEqual(['first', 'second', 'fourth']);

    const all = cadenceIdeaQueue(entries, { range: 'all', today: '2026-06-02' });
    expect(all.map((entry) => entry.id)).toEqual(['first', 'second', 'third', 'fourth']);
  });

  it('orders open ideas sequentially in openQueueNumbers even when done ideas sit ahead in qOrder', () => {
    const withDoneFirst = ideaEntries([
      idea({ id: 'done-0', qOrder: 0, status: 'done' }),
      idea({ id: 'open-a', qOrder: 1, status: 'open' }),
      idea({ id: 'dropped-2', qOrder: 2, status: 'dropped', dropReason: 'skip' }),
      idea({ id: 'open-b', qOrder: 3, status: 'open' }),
    ]);
    const ranks = openQueueNumbers(withDoneFirst);
    expect(ranks.get('open-a')).toBe(1);
    expect(ranks.get('open-b')).toBe(2);
    expect(ranks.has('done-0')).toBe(false);
    expect(ranks.has('dropped-2')).toBe(false);
  });

  it('orders notes Today -> Tomorrow -> future ascending -> past descending by default, with Newest and Oldest modes', () => {
    const noteEntriesForDays = [
      entry({ id: 'past-old', day: '2026-12-10', at: '2026-12-10T09:00:00.000Z' }),
      entry({ id: 'yesterday', day: '2026-12-17', at: '2026-12-17T09:00:00.000Z' }),
      entry({ id: 'today', day: '2026-12-18', at: '2026-12-18T09:00:00.000Z' }),
      entry({ id: 'tomorrow', day: '2026-12-19', at: '2026-12-19T09:00:00.000Z' }),
      entry({ id: 'next-week', day: '2026-12-21', at: '2026-12-21T09:00:00.000Z' }),
    ];

    expect(
      cadenceDays(noteEntriesForDays, {
        filter: 'notes',
        range: 'all',
        today: '2026-12-18',
        noteSort: 'today-first',
      }).map((d) => d.day),
    ).toEqual(['2026-12-18', '2026-12-19', '2026-12-21', '2026-12-17', '2026-12-10']);

    expect(
      sortNoteDays(groupByDay(noteEntriesForDays), 'newest', '2026-12-18').map((d) => d.day),
    ).toEqual(['2026-12-21', '2026-12-19', '2026-12-18', '2026-12-17', '2026-12-10']);

    expect(
      sortNoteDays(groupByDay(noteEntriesForDays), 'oldest', '2026-12-18').map((d) => d.day),
    ).toEqual(['2026-12-10', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-21']);

    expect(relativeDayTag('2026-12-18', '2026-12-18')).toBe('Today');
    expect(relativeDayTag('2026-12-19', '2026-12-18')).toBe('Tomorrow');
    expect(relativeDayTag('2026-12-17', '2026-12-18')).toBe('Yesterday');
    expect(relativeDayTag('2026-12-21', '2026-12-18')).toBeNull();
  });

  it('labels a scheduled slot day deterministically and leaves bad keys alone', () => {
    expect(shortDayLabel('2026-12-18')).toBe('Dec 18');
    expect(shortDayLabel('2026-01-02')).toBe('Jan 2');
    expect(shortDayLabel('not-a-day')).toBe('not-a-day');
  });
});

describe('editing idea tags over the service limits', () => {
  it('adds comma-separated tags, trimmed and unique by case', () => {
    expect(addIdeaTagDraft([], ' api, ux ,, ')).toEqual({
      ok: true,
      tags: ['api', 'ux'],
    });
    expect(addIdeaTagDraft(['api'], 'API')).toEqual({
      ok: false,
      error: 'That tag is already here.',
    });
  });

  it('refuses a tag over the length limit and one over the count limit', () => {
    expect(addIdeaTagDraft([], 'x'.repeat(MAX_TAG_LENGTH + 1))).toEqual({
      ok: false,
      error: `A tag is at most ${MAX_TAG_LENGTH} characters.`,
    });
    const full = Array.from({ length: MAX_TAGS }, (_, index) => `tag-${index}`);
    expect(addIdeaTagDraft(full, 'one-more')).toEqual({
      ok: false,
      error: `An idea carries at most ${MAX_TAGS} tags.`,
    });
  });
});

describe('search', () => {
  const entries = [
    entry({ id: 'old', day: '2026-06-01', text: 'A title\n\nWe spoke to the harbourmaster' }),
    entry({ id: 'new', day: '2026-12-01', text: 'A title\n\nsomething else' }),
  ];

  it('finds a word inside a note from six months ago', () => {
    const found = searchEntries(entries, 'harbourmaster');
    expect(found.map((item) => item.id)).toEqual(['old']);
    expect(found[0]?.day).toBe('2026-06-01');
  });

  it('ignores case and surrounding space', () => {
    expect(searchEntries(entries, '  HARBOURMASTER  ')).toHaveLength(1);
  });

  it('requires every word but not in order', () => {
    expect(searchEntries(entries, 'spoke harbourmaster')).toHaveLength(1);
    expect(searchEntries(entries, 'spoke nothing')).toHaveLength(0);
  });

  it('reads every entry for an empty query', () => {
    expect(searchEntries(entries, '   ')).toHaveLength(2);
    expect(queryWords(' a  b ')).toEqual(['a', 'b']);
  });

  it('searches the day key, so a month can be found', () => {
    expect(searchEntries(entries, '2026-06')).toHaveLength(1);
  });

  it('searches an idea by its tag', () => {
    const tagged = ideaEntries([idea({ id: 'tagged', tags: ['infra'] })]);
    expect(searchEntries(tagged, 'infra')).toHaveLength(1);
    expect(entryTags(tagged)).toEqual(['infra']);
    expect(filterByTag(tagged, 'INFRA')).toHaveLength(1);
    expect(filterByTag(tagged, 'tooling')).toHaveLength(0);
    expect(filterByTag(tagged, null)).toHaveLength(1);
  });
});

describe('adding a captured line to a note', () => {
  it('makes a new paragraph without touching the note that is there', () => {
    expect(appendNoteLine('', '  hello  ')).toBe('hello');
    expect(appendNoteLine('first', 'second')).toBe('first\n\nsecond');
    expect(appendNoteLine('first\n\n', 'second')).toBe('first\n\nsecond');
    // A blank capture is not a write.
    expect(appendNoteLine('first', '   ')).toBe('first');
  });
});

describe('filter and grouping', () => {
  const entries = [
    entry({ kind: 'note', id: 'n1', day: '2026-06-01', at: '2026-06-01T09:00:00.000Z' }),
    entry({ kind: 'idea', id: 'i1', day: '2026-06-01', at: '2026-06-01T10:00:00.000Z', status: 'Open' }),
    entry({ kind: 'note', id: 'n2', day: '2026-06-03', at: '2026-06-03T09:00:00.000Z' }),
    entry({ kind: 'idea', id: 'i2', day: '2026-06-03', at: '2026-06-03T11:00:00.000Z', status: 'Done' }),
    entry({ kind: 'note', id: 'n3', day: '2026-06-03', at: '2026-06-03T12:00:00.000Z' }),
  ];

  it('filters to notes or to ideas', () => {
    expect(filterEntries(entries, 'notes').map((item) => item.id)).toEqual(['n1', 'n2', 'n3']);
    expect(filterEntries(entries, 'ideas').map((item) => item.id)).toEqual(['i1', 'i2']);
    expect(filterEntries(entries, 'all')).toHaveLength(5);
  });

  it('counts each kind for the filter labels', () => {
    expect(countKind(entries, 'note')).toBe(3);
    expect(countKind(entries, 'idea')).toBe(2);
  });

  it('groups by day, newest day first, with a count per day', () => {
    const days = groupByDay(entries);
    expect(days.map((day) => day.day)).toEqual(['2026-06-03', '2026-06-01']);
    expect(days.map((day) => day.count)).toEqual([3, 2]);
    expect(days[0]?.entries.map((item) => item.id)).toEqual(['n3', 'i2', 'n2']);
  });

  it('keeps the filter and the query in one pass', () => {
    const days = cadenceDays(entries, { filter: 'ideas', query: 'done' });
    expect(days).toHaveLength(1);
    expect(days[0]?.entries.map((item) => item.id)).toEqual(['i2']);
  });

  it('sorts within a day without changing the day order', () => {
    const sorted = sortEntries(entries);
    expect(sorted.map((item) => item.id)).toEqual(['n3', 'i2', 'n2', 'i1', 'n1']);
  });
});

describe('the range: today, this week, all', () => {
  // 2026-06-03 is a Wednesday; its week runs Monday 1 June to Sunday 7 June.
  const today = '2026-06-03';
  const days = ['2026-05-31', '2026-06-01', '2026-06-03', '2026-06-07', '2026-06-08'];
  const ranged = days.map((day, index) =>
    entry({ id: `d${index}`, day, at: `${day}T09:00:00.000Z` }),
  );

  it('names today as its own day and all as no window', () => {
    expect(rangeWindow('today', today)).toEqual({ start: today, end: today });
    expect(rangeWindow('all', today)).toBeNull();
  });

  it('reads the calendar week containing today, Monday to Sunday', () => {
    expect(rangeWindow('week', today)).toEqual({
      start: '2026-06-01',
      end: '2026-06-07',
    });
    // On Sunday the week is still the one ending today, not the next one.
    expect(rangeWindow('week', '2026-06-07')).toEqual({
      start: '2026-06-01',
      end: '2026-06-07',
    });
    // On Monday it is the week starting today.
    expect(rangeWindow('week', '2026-06-01')).toEqual({
      start: '2026-06-01',
      end: '2026-06-07',
    });
  });

  it('keeps the day itself, both week edges, and nothing outside them', () => {
    expect(filterByRange(ranged, 'today', today).map((item) => item.day)).toEqual([
      '2026-06-03',
    ]);
    expect(filterByRange(ranged, 'week', today).map((item) => item.day)).toEqual([
      '2026-06-01',
      '2026-06-03',
      '2026-06-07',
    ]);
    expect(filterByRange(ranged, 'all', today).map((item) => item.day)).toEqual(days);
    expect(inRange('2026-06-01', 'week', today)).toBe(true);
    expect(inRange('2026-06-08', 'week', today)).toBe(false);
  });

  it('reads everything when today is no day a calendar has', () => {
    expect(rangeWindow('week', '2026-02-31')).toBeNull();
    expect(rangeWindow('today', 'not-a-day')).toBeNull();
    expect(filterByRange(ranged, 'today', 'not-a-day')).toHaveLength(ranged.length);
  });

  it('widens the notes range just enough for a newly added day', () => {
    expect(widenRange('today', today, today)).toBe('today');
    expect(widenRange('today', '2026-06-01', today)).toBe('week');
    expect(widenRange('today', '2026-06-07', today)).toBe('week');
    expect(widenRange('today', '2026-06-08', today)).toBe('all');
    expect(widenRange('week', '2026-06-01', today)).toBe('week');
    expect(widenRange('week', '2026-06-08', today)).toBe('all');
    expect(widenRange('all', '2026-01-01', today)).toBe('all');
  });

  it('groups a range by day with its count, newest day first', () => {
    const daysInWeek = cadenceDays(ranged, { range: 'week', today });
    expect(daysInWeek.map((day) => day.day)).toEqual([
      '2026-06-07',
      '2026-06-03',
      '2026-06-01',
    ]);
    expect(daysInWeek.map((day) => day.count)).toEqual([1, 1, 1]);

    const onlyToday = cadenceDays(ranged, { range: 'today', today });
    expect(onlyToday).toHaveLength(1);
    expect(onlyToday[0]?.label).toBe('Wednesday, 3 June 2026');
  });

  it('narrows by tag and by range together, before grouping', () => {
    const tagged = [
      entry({ id: 'a', kind: 'idea', day: '2026-06-01', status: 'Open', tags: ['infra'] }),
      entry({ id: 'b', kind: 'idea', day: '2026-06-01', status: 'Open', tags: ['other'], at: '2026-06-01T10:00:00.000Z' }),
      entry({ id: 'c', kind: 'idea', day: '2026-06-08', status: 'Open', tags: ['infra'], at: '2026-06-08T10:00:00.000Z' }),
    ];
    const daysInWeek = cadenceDays(tagged, {
      filter: 'ideas',
      range: 'week',
      today,
      tag: 'infra',
    });
    expect(daysInWeek).toHaveLength(1);
    expect(daysInWeek[0]?.day).toBe('2026-06-01');
    expect(daysInWeek[0]?.count).toBe(1);
    expect(daysInWeek[0]?.entries.map((item) => item.id)).toEqual(['a']);
  });
});

describe('reading a note as words', () => {
  it('strips the grammar for the archive', () => {
    const markdown = '# Plan\n\n- [ ] ship it\n- a bullet\n**bold** and `code`';
    expect(noteTitle(markdown)).toBe('Plan');
    expect(plainNoteText(markdown)).toBe('Plan ship it a bullet bold and code');
    expect(noteExcerpt(markdown)).toBe('ship it a bullet bold and code');
  });

  it('uses the renderer\'s grammar, neither more nor less', () => {
    // Italic, a link and an unstripped blockquote read the way they render.
    expect(plainNoteText('*italic* and [the docs](https://example.com)')).toBe(
      'italic and the docs',
    );
    expect(noteTitle('> quoted words')).toBe('> quoted words');
    // An unclosed marker is literal text, which is what a person sees.
    expect(plainNoteText('**unclosed bold')).toBe('**unclosed bold');
  });

  it('keeps a ticked box readable and its mark out of the words', () => {
    expect(noteTitle('- [x] done already')).toBe('done already');
    expect(plainNoteText(`- [ ] ${checkboxKey('x', 0)}`)).toBe(checkboxKey('x', 0));
  });

  it('says there is no title rather than showing nothing', () => {
    expect(noteTitle('   \n\n')).toBe('Untitled note');
    expect(noteExcerpt('')).toBe('');
  });

  it('keeps structured note lines for headings, checkboxes and bullets', () => {
    const markdown = [
      '## Plan',
      '',
      '- [x] ship it',
      '- [ ] review it',
      '- a bullet',
      '',
      '**bold** and `code`',
    ].join('\n');

    expect(noteLines(markdown)).toEqual([
      'Plan',
      '[x] ship it',
      '[ ] review it',
      '• a bullet',
      'bold and code',
    ]);
    expect(noteLines('')).toEqual([]);
    expect(noteLines('A title\n\nThe appended line is last')).toEqual([
      'A title',
      'The appended line is last',
    ]);
  });
});

describe('one rule per fact', () => {
  it('derives the archive tag list with the ideas rule, not a second copy', () => {
    const start = cadenceSource.indexOf('export function entryTags');
    expect(start).toBeGreaterThanOrEqual(0);
    const end = cadenceSource.indexOf('export function', start + 1);
    const body = cadenceSource.slice(start, end === -1 ? undefined : end);

    expect(body).toContain('tagsOf(');
    expect(body).not.toContain('toLowerCase');
  });
});

describe('a note that keeps growing', () => {
  it('keeps the appended last line in the excerpt, however long the note is', () => {
    const markdown = `# Plan\n\n${'x'.repeat(400)}\n\nappended at the end`;
    const excerpt = noteExcerpt(markdown);

    expect(excerpt).toContain('appended at the end');
    // Nothing after the title is dropped: the excerpt is every later block.
    expect(excerpt).toContain('x'.repeat(400));
  });
});

describe('adding a line to a note over its version', () => {
  it('merges into the newer note instead of overwriting it', async () => {
    const versions: NoteVersion[] = [
      { markdown: 'base', updatedAt: 'v1' },
      { markdown: 'the other tab', updatedAt: 'v2' },
    ];
    const writes: { markdown: string; base: string | null }[] = [];

    const result = await captureNoteLine('my line', {
      read: async () => {
        const next = versions.shift();
        if (!next) throw new Error('no more versions');
        return next;
      },
      write: async (markdown, base) => {
        writes.push({ markdown, base });
        if (writes.length === 1) throw Object.assign(new Error('conflict'), { status: 409 });
        return { markdown, updatedAt: 'v3' };
      },
    });

    expect(result).toMatchObject({ ok: true, merged: true });
    // The first write was based on v1; the retry carries the other tab's text
    // and its version, so that commit is never overwritten.
    expect(writes).toEqual([
      { markdown: 'base\n\nmy line', base: 'v1' },
      { markdown: 'the other tab\n\nmy line', base: 'v2' },
    ]);
  });

  it('surfaces a second conflict instead of writing blind a third time', async () => {
    let reads = 0;
    let writes = 0;

    const result = await captureNoteLine('my line', {
      read: async () => {
        reads += 1;
        return { markdown: `version ${reads}`, updatedAt: `v${reads}` };
      },
      write: async () => {
        writes += 1;
        throw Object.assign(new Error('conflict'), { status: 409 });
      },
    });

    expect(result).toMatchObject({ ok: false, reason: 'conflict' });
    expect(writes).toBe(2);
    expect(reads).toBe(2);
  });

  it('does not write when the note cannot be read', async () => {
    let writes = 0;
    const result = await captureNoteLine('my line', {
      read: async () => {
        throw new Error('offline');
      },
      write: async () => {
        writes += 1;
        return { markdown: '', updatedAt: null };
      },
    });

    expect(result).toMatchObject({ ok: false, reason: 'failed' });
    expect(writes).toBe(0);
  });

  it('knows a conflict from any other failure', () => {
    expect(isNoteConflict(Object.assign(new Error('conflict'), { status: 409 }))).toBe(true);
    expect(isNoteConflict(Object.assign(new Error('refused'), { status: 400 }))).toBe(false);
    expect(isNoteConflict(new Error('offline'))).toBe(false);
  });
});

describe('queueing an idea with a tag', () => {
  it('sends the tag with the create, in one write', async () => {
    const calls: unknown[] = [];
    const result = await captureIdea(
      { text: '  Read the paper  ', tag: '  research  ' },
      {
        create: async (input) => {
          calls.push(input);
          return { ok: true };
        },
      },
    );

    expect(result).toEqual({ ok: true });
    expect(calls).toEqual([{ title: 'Read the paper', body: '', tags: ['research'] }]);
  });

  it('sends no tag key when there is no tag', async () => {
    const calls: unknown[] = [];
    await captureIdea(
      { text: 'No tag', tag: '   ' },
      {
        create: async (input) => {
          calls.push(input);
          return { ok: true };
        },
      },
    );

    expect(calls).toEqual([{ title: 'No tag', body: '' }]);
  });

  it('keeps the words and the tag when the write fails, so it can be retried', async () => {
    const input = { text: 'Read the paper', tag: 'research' };
    const result = await captureIdea(input, {
      create: async () => ({ ok: false, detail: 'The change was refused.' }),
    });

    expect(result).toEqual({
      ok: false,
      detail: 'The change was refused.',
      keep: input,
    });
  });
});
