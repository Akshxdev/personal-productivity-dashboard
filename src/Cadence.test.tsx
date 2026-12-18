import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  CadenceView,
  archiveCount,
  archiveReading,
  ideaColumnState,
  ideasReadable,
  noteColumnState,
} from './Cadence';
import type { CadenceEntry } from './cadence';
import type { IdeaWriteResult } from './ideas';

/**
 * The archive's two halves: the sentences it owes for what it does and does not
 * know (pure, and tested for every filter), and the columns it draws from
 * entries the test hands it. Effects do not run in static markup, which is why
 * the entries are a prop and not a read.
 */

const ENTRIES: readonly CadenceEntry[] = [
  {
    kind: 'note',
    id: '2026-06-01',
    day: '2026-06-01',
    at: '2026-06-01T09:00:00.000Z',
    title: 'Harbour notes',
    text: 'Harbour notes\n\nWe spoke to the harbourmaster.',
    status: null,
  },
  {
    kind: 'note',
    id: '2026-06-02',
    day: '2026-06-02',
    at: '2026-06-02T09:00:00.000Z',
    title: 'Second day',
    text: 'Second day\n\nmore words',
    status: null,
  },
  {
    kind: 'idea',
    id: 'idea-1',
    day: '2026-06-03',
    at: '2026-06-03T10:00:00.000Z',
    title: 'A standing idea',
    text: 'The body of the idea',
    status: 'Open',
    tags: ['research'],
    queue: 1,
  },
  {
    kind: 'idea',
    id: 'idea-2',
    day: '2026-06-04',
    at: '2026-06-04T10:00:00.000Z',
    title: 'The newest idea',
    text: '',
    status: 'Open',
    tags: ['tooling', 'research'],
    queue: 2,
  },
];

const noWrite = async (): Promise<IdeaWriteResult> => ({
  ok: false,
  detail: 'the test wires no write',
});

function render(
  entries: readonly CadenceEntry[] = ENTRIES,
  notesStatus: 'loading' | 'ready' | 'unread' = 'ready',
  ideasStatus: 'ok' | 'offline' | 'loading' = 'ok',
  initialFilter: 'all' | 'notes' | 'ideas' = 'all',
  unsavedIds?: ReadonlySet<string>,
  ranges: {
    notes?: 'today' | 'week' | 'all';
    ideas?: 'today' | 'week' | 'all';
    today?: string;
  } = {},
): string {
  return renderToStaticMarkup(
    <CadenceView
      entries={entries}
      notesStatus={notesStatus}
      ideasStatus={ideasStatus}
      unsavedIds={unsavedIds}
      onOpenDayNotes={() => undefined}
      onOpenNoteItem={() => undefined}
      onCreateIdea={noWrite}
      onRetryIdeas={() => undefined}
      onReloadNotes={() => undefined}
      initialFilter={initialFilter}
      initialNotesRange={ranges.notes}
      initialIdeasRange={ranges.ideas}
      today={ranges.today}
    />,
  );
}

function renderWithActions(
  entries: readonly CadenceEntry[],
  options: {
    showCleared?: boolean;
    today?: string;
    displayedDay?: string;
    onJumpToDay?: (day: string) => void;
  } = {},
): string {
  return renderToStaticMarkup(
    <CadenceView
      entries={entries}
      notesStatus="ready"
      ideasStatus="ok"
      today={options.today}
      displayedDay={options.displayedDay}
      onOpenDayNotes={() => undefined}
      onOpenNoteItem={() => undefined}
      onJumpToDay={options.onJumpToDay}
      onCreateIdea={noWrite}
      onPickIdea={noWrite}
      onPatchIdea={noWrite}
      onReorderIdeas={async () => ({ ok: true, value: [] })}
      onRetryIdeas={() => undefined}
      onReloadNotes={() => undefined}
      initialShowCleared={options.showCleared}
    />,
  );
}

/** The archive's own stylesheet, read as text: the card must not hide its tail. */
const styles =
  (import.meta.glob('./styles.css', {
    query: '?raw',
    import: 'default',
    eager: true,
  }) as Record<string, string>)['./styles.css'] ?? '';

describe('the archive page', () => {
  it('opens as two columns, each with its own capture line', () => {
    const html = render();

    expect(html).toContain('>Cadence<');
    expect(html).toContain('data-layout="two"');
    expect(html).toContain('id="cadence-notes-title"');
    expect(html).toContain('id="cadence-ideas-title"');
    expect(html).toContain('id="cadence-note-title"');
    expect(html).toContain('Title (optional)');
    expect(html).toContain('id="cadence-note-text"');
    expect(html).toContain('id="cadence-note-day"');
    expect(html).toContain('type="date"');
    expect(html).toContain('id="cadence-idea-text"');
    expect(html).toContain('id="cadence-idea-tag"');
    expect(html).toContain('>Add<');
    expect(html).toContain('>Queue<');
    expect(html).toContain('id="cadence-search-input"');
    expect(html).toContain('aria-label="Filter the archive"');
    expect(html).toContain('data-filter="all"');
    expect(html).toContain('data-filter="notes"');
    expect(html).toContain('data-filter="ideas"');
    expect(html).toContain('aria-pressed="true"');
  });

  it('keeps one column when a filter asks for one half', () => {
    const notes = render(ENTRIES, 'ready', 'ok', 'notes');
    expect(notes).toContain('data-layout="one"');
    expect(notes).toContain('id="cadence-notes-title"');
    expect(notes).not.toContain('id="cadence-ideas-title"');

    const ideas = render(ENTRIES, 'ready', 'ok', 'ideas');
    expect(ideas).not.toContain('id="cadence-notes-title"');
    expect(ideas).toContain('id="cadence-ideas-title"');
  });

  it('groups notes by day, newest day first, the cards themselves under each', () => {
    const html = render();
    const june2 = html.indexOf('Tuesday, 2 June 2026');
    const june1 = html.indexOf('Monday, 1 June 2026');

    expect(june2).toBeGreaterThan(-1);
    expect(june1).toBeGreaterThan(-1);
    expect(june2).toBeLessThan(june1);
    // No «1 note» beside the day: the card listed under it is that count.
    expect(html).not.toContain('1 note');
    expect(html).not.toContain('cadence-note-day-count');
    expect(html).toContain('Second day');
    expect(html).toContain('title="Open note: Second day"');
    expect(html).toContain('Open note');
    expect(html.match(/cadence-note-day-open/g)).toHaveLength(2);
    expect(html).toContain('>Open notes<');
  });

  it('keeps several notes under one day heading, each card keyed by note id', () => {
    const notes: CadenceEntry[] = [
      {
        kind: 'note',
        id: 'note-a',
        day: '2026-06-02',
        at: '2026-06-02T09:00:00.000Z',
        title: 'Morning',
        text: 'First body line',
        status: null,
        hasTitle: true,
      },
      {
        kind: 'note',
        id: 'note-b',
        day: '2026-06-02',
        at: '2026-06-02T18:00:00.000Z',
        title: 'Evening',
        text: '## Evening\n\nSecond body',
        status: null,
      },
    ];
    const html = render(notes);
    expect(html.match(/Tuesday, 2 June 2026/g)).toHaveLength(1);
    expect(html).toContain('data-cadence-card="note:note-a"');
    expect(html).toContain('data-cadence-card="note:note-b"');
    expect(html).toContain('Morning');
    expect(html).toContain('First body line');
    expect(html).toContain('Evening');
    expect(html).toContain('Second body');
    // Older card first inside the day: newest updatedAt first.
    expect(html.indexOf('Evening')).toBeLessThan(html.indexOf('Morning'));
  });

  it('sorts ideas in true queue order, Q1 first even when it is the older card', () => {
    const html = render();
    const first = html.indexOf('A standing idea');
    const second = html.indexOf('The newest idea');
    const q1 = html.indexOf('>Q1<');
    const q2 = html.indexOf('>Q2<');

    expect(first).toBeGreaterThan(-1);
    expect(second).toBeGreaterThan(-1);
    expect(first).toBeLessThan(second);
    expect(q1).toBeGreaterThan(-1);
    expect(q1).toBeLessThan(q2);
    // Ideas are not grouped under day headings: the queue is one order, and
    // Today/Week/All narrow the eligible days without reordering Q1.
    expect(html).not.toContain('cadence-idea-day-head');
    expect(html).not.toContain('Thursday, 4 June 2026');
    expect(html).not.toContain('1 idea');
    // The tag bar and the cards read from the same tags.
    expect(html).toContain('aria-label="Filter ideas by tag"');
    expect(html).toContain('>research<');
    expect(html).toContain('>tooling<');
  });

  it('shows a filter count only when there is something to count', () => {
    const empty = render([]);
    expect(empty).not.toContain('cadence-filter-count');

    const full = render();
    const counts = full.match(/cadence-filter-count/g) ?? [];
    expect(counts).toHaveLength(3);
    expect(full).toContain('>4<');
    expect(full).toContain('>2<');
    // No flavour meta beside a column title, and no column count at the
    // whole archive: «attached to a day» restated the capture placeholder,
    // «the Q queue» restated every card's Q number, and a column count at
    // «all» restated the filter count directly above it (ticket 53).
    expect(full).not.toContain('cadence-column-meta');
    expect(full).not.toContain('attached to a day');
    expect(full).not.toContain('the Q queue');
    expect(full).not.toContain('cadence-column-count');
  });
});

describe('the range in each column', () => {
  // Today is Tuesday 2026-06-02; its week runs Monday 1 to Sunday 7 June.
  const today = '2026-06-02';
  const ranged = (kind: 'note' | 'idea', id: string, day: string, title: string, queue?: number): CadenceEntry => ({
    kind,
    id,
    day,
    at: `${day}T09:00:00.000Z`,
    title,
    text: title,
    status: kind === 'idea' ? 'Open' : null,
    ...(queue === undefined ? {} : { queue }),
  });
  const RANGE_ENTRIES: readonly CadenceEntry[] = [
    ranged('note', '2026-05-31', '2026-05-31', 'Previous Sunday note'),
    ranged('note', '2026-06-01', '2026-06-01', 'Monday note'),
    ranged('note', '2026-06-02', '2026-06-02', 'Today note'),
    ranged('idea', 'idea-prev', '2026-05-31', 'Previous Sunday idea', 4),
    ranged('idea', 'idea-mon-1', '2026-06-01', 'Monday idea one', 2),
    ranged('idea', 'idea-mon-2', '2026-06-01', 'Monday idea two', 3),
    ranged('idea', 'idea-today', '2026-06-02', 'Today idea', 1),
    ranged('idea', 'idea-next', '2026-06-08', 'Next Monday idea', 5),
  ];

  const ideasHalf = (html: string): string => html.slice(html.indexOf('id="cadence-ideas-title"'));

  it('puts a range control on each column, opening on all', () => {
    const html = render(RANGE_ENTRIES, 'ready', 'ok', 'all', undefined, { today });

    expect(html).toContain('aria-label="Notes range"');
    expect(html).toContain('aria-label="Ideas range"');
    expect(html.match(/role="radiogroup"/g)).toHaveLength(2);
    expect(html.match(/data-checked=""/g)).toHaveLength(2);
    const notesHalf = html.slice(html.indexOf('Notes range'), html.indexOf('Ideas range'));
    expect(notesHalf).toContain('data-checked="">All<');
    expect(ideasHalf(html)).toContain('data-checked="">All<');
    // The capture rows sit under the controls, in this range and every other.
    expect(html).toContain('id="cadence-note-text"');
    expect(html).toContain('id="cadence-idea-text"');
    expect(html).toMatch(/id="cadence-note-day"[^>]*value="2026-06-02"/);
  });

  it('today keeps only today in either column, capture still there', () => {
    const html = render(RANGE_ENTRIES, 'ready', 'ok', 'all', undefined, {
      notes: 'today',
      ideas: 'today',
      today,
    });

    expect(html).toContain('Today note');
    expect(html).toContain('Today idea');
    expect(html).not.toContain('Monday note');
    expect(html).not.toContain('Monday idea one');
    expect(html).not.toContain('Previous Sunday');
    expect(html).not.toContain('Next Monday idea');
    expect(html).not.toContain('1 note');
    expect(html).not.toContain('1 idea');
    // Narrowed by the range, each column's shown count earns its place
    // beside its title: it is no longer the filter's total restated.
    expect(html).toContain('cadence-column-count');
    expect(html).toContain('id="cadence-note-text"');
    expect(html).toContain('id="cadence-idea-text"');
    expect(html).toContain('data-checked="">Today<');
  });

  it('week keeps Monday to Sunday and orders the surviving ideas by queue', () => {
    const html = render(RANGE_ENTRIES, 'ready', 'ok', 'all', undefined, {
      notes: 'week',
      ideas: 'week',
      today,
    });

    expect(html).toContain('Monday note');
    expect(html).toContain('Today note');
    expect(html).not.toContain('Previous Sunday');
    expect(html).not.toContain('Next Monday idea');
    const ideas = ideasHalf(html);
    expect(ideas).toContain('Monday idea one');
    expect(ideas).toContain('Monday idea two');
    expect(ideas).not.toContain('cadence-idea-day-head');
    expect(ideas.indexOf('Today idea')).toBeGreaterThan(-1);
    expect(ideas.indexOf('Today idea')).toBeLessThan(ideas.indexOf('Monday idea one'));
    expect(ideas.indexOf('Monday idea one')).toBeLessThan(ideas.indexOf('Monday idea two'));
    expect(html).toContain('data-checked="">Week<');
  });

  it('all keeps every day in either column', () => {
    const html = render(RANGE_ENTRIES, 'ready', 'ok', 'all', undefined, {
      notes: 'all',
      ideas: 'all',
      today,
    });
    for (const title of [
      'Previous Sunday note',
      'Monday note',
      'Today note',
      'Previous Sunday idea',
      'Monday idea one',
      'Next Monday idea',
    ]) {
      expect(html).toContain(title);
    }
  });

  it('ranges are per column: today for notes, all for ideas', () => {
    const html = render(RANGE_ENTRIES, 'ready', 'ok', 'all', undefined, {
      notes: 'today',
      ideas: 'all',
      today,
    });

    expect(html).toContain('Today note');
    expect(html).not.toContain('Monday note');
    expect(html).toContain('Previous Sunday idea');
    expect(html).toContain('Next Monday idea');
    const notesHalf = html.slice(html.indexOf('Notes range'), html.indexOf('Ideas range'));
    expect(notesHalf).toContain('data-checked="">Today<');
    expect(ideasHalf(html)).toContain('data-checked="">All<');
  });

  it('a range with nothing in it is not an empty archive, and offers the way back', () => {
    const outside = RANGE_ENTRIES.filter(
      (entry) => entry.day === '2026-05-31',
    );
    const html = render(outside, 'ready', 'ok', 'all', undefined, {
      notes: 'today',
      ideas: 'today',
      today,
    });

    expect(html).toContain('No notes today.');
    expect(html).toContain('No ideas today.');
    expect(html).not.toContain('No notes yet.');
    expect(html).not.toContain('No ideas yet.');
    expect(html).not.toContain('No notes match');
    expect(html).toContain('Show all notes');
    expect(html).toContain('Show all ideas');
    expect(html).toContain('id="cadence-note-text"');
    expect(html).toContain('id="cadence-idea-text"');

    const empty = render([], 'ready', 'ok', 'all', undefined, {
      notes: 'week',
      ideas: 'week',
      today,
    });
    expect(empty).toContain('No notes yet.');
    expect(empty).toContain('No ideas yet.');
    expect(empty).not.toContain('Show all notes');
    expect(empty).not.toContain('Show all ideas');
  });

  it('keeps the capture and the reading state whatever the range', () => {
    const loading = render([], 'loading', 'ok', 'all', undefined, {
      notes: 'today',
      ideas: 'week',
      today,
    });
    expect(loading).toContain('Reading the notes…');
    expect(loading).toContain('aria-label="Notes range"');
    expect(loading).toContain('id="cadence-note-text"');

    const unread = render(RANGE_ENTRIES, 'unread', 'ok', 'all', undefined, {
      notes: 'week',
      ideas: 'all',
      today,
    });
    expect(unread).toContain('The notes cannot be read here; this is the last read.');
    expect(unread).toContain('Monday note');
    expect(unread).not.toContain('Previous Sunday note');
    expect(unread).toContain('id="cadence-note-text"');
  });
});

describe('the empty archive, once per half', () => {
  it('says each half is empty and never adds a second empty sentence', () => {
    const html = render([]);

    expect(html).toContain('No notes yet.');
    expect(html).toContain('No ideas yet.');
    expect(html).not.toContain('nothing archived yet');
    // No hint line under either lead: the capture line directly above each
    // empty column is the one action, and pointing at it again was bloat.
    expect(html).not.toContain('cadence-pane-hint');
    expect(html).not.toContain('Write one above');
    expect(html).not.toContain('Queue one above');
    // The count line is absent at zero: the empty state is the one message.
    expect(html).not.toContain('cadence-count');
  });

  it('does not call a half it could not read empty', () => {
    const unread = render([], 'unread');
    expect(unread).toContain('The notes cannot be read here.');
    expect(unread).not.toContain('No notes yet.');
    // The other half answered, so it may still say it is empty.
    expect(unread).toContain('No ideas yet.');

    const both = render([], 'unread', 'offline');
    expect(both).toContain('The notes cannot be read here.');
    expect(both).toContain('The ideas cannot be read here.');
    expect(both).not.toContain('No ideas yet.');
    expect(both).not.toContain('No notes yet.');
  });

  it('still lists what it has, under a warning that says it is the last read', () => {
    const html = render(ENTRIES, 'unread');
    expect(html).toContain('The notes cannot be read here; this is the last read.');
    expect(html).toContain('Tuesday, 2 June 2026');
    expect(html).toContain('Try again');
  });

  it('reads as reading, not as an empty list', () => {
    const html = render([], 'loading');
    expect(html).toContain('Reading the notes…');
    expect(html).toContain('cadence-skeleton-row');
    expect(html).not.toContain('No notes yet.');
  });

  it('does not print a shown-of-total count while a half is still loading', () => {
    expect(archiveCount({ reading: true, shown: 1, total: 2 })).toBe('reading the record…');
    expect(archiveCount({ reading: false, shown: 2, total: 3 })).toBe('2 of 3 entries');
    expect(archiveCount({ reading: false, shown: 1, total: 1 })).toBe('1 of 1 entry');
    expect(archiveCount({ reading: false, shown: 0, total: 0 })).toBe('');
  });

  it('does not claim a total while either half has not answered', () => {
    expect(archiveReading('ready', 'ok')).toBe(false);
    expect(archiveReading('loading', 'ok')).toBe(true);
    expect(archiveReading('unread', 'ok')).toBe(true);
    expect(archiveReading('ready', 'loading')).toBe(true);
    expect(archiveReading('ready', 'offline')).toBe(true);
    expect(archiveReading('ready', 'bad-answer')).toBe(true);
  });

  it('says it is reading, not shown-of-total, when a half is unread', () => {
    const html = render(ENTRIES, 'unread', 'ok');

    expect(html).toContain('reading the record…');
    expect(html).not.toContain('of 4 entries');
  });
});

describe('a column that cannot be read', () => {
  it('keeps the ideas half honest about its own status', () => {
    expect(ideasReadable('ok')).toBe(true);
    expect(ideasReadable('loading')).toBe(true);
    expect(ideasReadable('offline')).toBe(false);
    expect(ideasReadable('bad-answer')).toBe(false);
  });

  it('names a failed half without calling the other one missing', () => {
    const notes = noteColumnState({ status: 'unread', held: 0, shown: 0, query: '' });
    expect(notes.message).toBe('The notes cannot be read here.');
    expect(notes.warning).toBeNull();

    const ideas = ideaColumnState({
      status: 'offline',
      held: 0,
      shown: 0,
      query: '',
      tag: null,
    });
    expect(ideas.message).toBe('The ideas cannot be read here.');
    expect(ideas.warning).toBeNull();
  });

  it('tells a search with no match apart from an empty archive', () => {
    expect(noteColumnState({ status: 'ready', held: 0, shown: 0, query: '' }).message).toBe(
      'No notes yet.',
    );
    expect(
      noteColumnState({ status: 'ready', held: 0, shown: 0, query: 'harbour' }).message,
    ).toBe('No notes match “harbour”.');

    expect(
      ideaColumnState({ status: 'ok', held: 2, shown: 0, query: 'harbour', tag: null }).message,
    ).toBe('No ideas match “harbour”.');
    expect(
      ideaColumnState({ status: 'ok', held: 2, shown: 0, query: '', tag: 'infra' }).message,
    ).toBe('No ideas tagged “infra”.');
  });

  it('tells a range with nothing apart from a search and from an empty archive', () => {
    expect(
      noteColumnState({ status: 'ready', held: 2, shown: 0, query: '', range: 'today' }).message,
    ).toBe('No notes today.');
    expect(
      noteColumnState({ status: 'ready', held: 2, shown: 0, query: '', range: 'week' }).message,
    ).toBe('No notes this week.');
    expect(
      noteColumnState({ status: 'ready', held: 0, shown: 0, query: '', range: 'today' }).message,
    ).toBe('No notes yet.');
    expect(
      noteColumnState({
        status: 'ready',
        held: 2,
        shown: 0,
        query: 'harbour',
        range: 'week',
      }).message,
    ).toBe('No notes match “harbour” this week.');

    expect(
      ideaColumnState({
        status: 'ok',
        held: 2,
        shown: 0,
        query: '',
        tag: null,
        range: 'today',
      }).message,
    ).toBe('No ideas today.');
    expect(
      ideaColumnState({
        status: 'ok',
        held: 2,
        shown: 0,
        query: '',
        tag: 'infra',
        range: 'week',
      }).message,
    ).toBe('No ideas tagged “infra” this week.');
    expect(
      ideaColumnState({
        status: 'ok',
        held: 2,
        shown: 0,
        query: 'harbour',
        tag: null,
        range: 'today',
      }).message,
    ).toBe('No ideas match “harbour” today.');
  });
});

describe('a write that was refused', () => {
  it('marks the idea not saved instead of drawing its tag as ordinary', () => {
    const marked = render(ENTRIES, 'ready', 'ok', 'all', new Set(['idea-1']));

    expect(marked).toContain('data-unsaved="true"');
    expect(marked).toContain('not saved');
    // The value the write tried to set is still on the card, beside the mark.
    expect(marked).toContain('>research<');

    const plain = render();
    expect(plain).not.toContain('not saved');
    expect(plain).not.toContain('data-unsaved');
  });
});

describe('a note that keeps growing', () => {
  const LONG: CadenceEntry = {
    kind: 'note',
    id: '2026-06-05',
    day: '2026-06-05',
    at: '2026-06-05T09:00:00.000Z',
    title: 'A long note',
    text: `A long note\n\n${'first part '.repeat(40)}\n\nThe appended line is last`,
    status: null,
  };

  it('shows the appended line however long the note already is', () => {
    const html = render([LONG]);
    expect(html).toContain('The appended line is last');
  });

  it('does not clamp the note card to a few lines in CSS', () => {
    const rule = /\.cadence-note-text \{[^}]*\}/.exec(styles)?.[0] ?? '';
    expect(rule).not.toBe('');
    expect(rule).not.toContain('-webkit-line-clamp');
    expect(rule).not.toContain('overflow: hidden');
  });
});

describe('structured note lines and idea actions', () => {
  it('renders a note card body line by line without clamping', () => {
    const note: CadenceEntry = {
      kind: 'note',
      id: '2026-06-06',
      day: '2026-06-06',
      at: '2026-06-06T09:00:00.000Z',
      title: 'Plan',
      text: '## Plan\n\n- [x] Read and plan\n- [ ] Write the week notes',
      status: null,
    };
    const html = render([note]);
    expect(html).toContain('cadence-note-foot');
    expect(html).toContain('[x] Read and plan');
    expect(html).toContain('[ ] Write the week notes');
    // The two checkbox lines stay on separate lines inside the pre-wrap body.
    expect(html).toContain('[x] Read and plan\n[ ] Write the week notes');
  });

  it('keeps the desktop capture row on one line and wraps only on mobile', () => {
    const capture = /\.cadence-capture \{[^}]*\}/.exec(styles)?.[0] ?? '';
    const input = /\.cadence-capture-input \{[^}]*\}/.exec(styles)?.[0] ?? '';
    expect(capture).toContain('flex-wrap: nowrap');
    expect(input).toContain('flex: 1 1 0%');
    expect(input).toContain('min-inline-size: 120px');
    const mobileAt = styles.indexOf('@media (max-width: 520px)');
    expect(mobileAt).toBeGreaterThan(-1);
    expect(styles.slice(mobileAt)).toContain('flex-wrap: wrap');
  });

  it('renders schedule, edit, move, mark-done and drop controls when callbacks are wired', () => {
    const active: CadenceEntry = {
      kind: 'idea',
      id: 'idea-picked',
      day: '2026-06-03',
      at: '2026-06-03T10:00:00.000Z',
      title: 'A scheduled idea',
      text: 'Body',
      status: 'Open',
      tags: ['research'],
      queue: 1,
      picksCount: 1,
      picks: [{ blockId: 'b1', day: '2026-12-18', startMin: 1125, endMin: 1155 }],
      dropReason: null,
    };
    const html = renderWithActions([active], {
      today: '2026-12-18',
      displayedDay: '2026-12-20',
      onJumpToDay: () => undefined,
    });
    expect(html).toContain('>Schedule<');
    expect(html).not.toContain('cadence-idea-day');
    expect(html).toContain('>Edit<');
    expect(html).toContain('>Mark done<');
    expect(html).toContain('>Drop<');
    expect(html).toContain('>Mark scheduled done<');
    expect(html).toContain('title="Marks every open idea that has a scheduled block done. The blocks stay on your schedule."');
    expect(html).toContain('>Scheduled<');
    expect(html).toContain('Dec 18 · 18:45');
    expect(html).toContain('class="cadence-idea-pick"');
    expect(html).toContain('aria-label="Move “A scheduled idea” up the queue"');
    expect(html).toContain('aria-label="Move “A scheduled idea” down the queue"');
    expect(html).toContain('aria-keyshortcuts="J K"');
    // The idea action pills never add a third radiogroup.
    expect(html.match(/role="radiogroup"/g)).toHaveLength(2);
  });

  it('hides done and dropped ideas by default and keeps counts and tags honest', () => {
    const entries: CadenceEntry[] = [
      {
        kind: 'idea',
        id: 'idea-open',
        day: '2026-06-03',
        at: '2026-06-03T10:00:00.000Z',
        title: 'Open idea',
        text: '',
        status: 'Open',
        tags: ['api'],
        queue: 1,
        picksCount: 1,
        picks: [{ blockId: 'b1', day: '2026-12-18', startMin: 1125, endMin: 1155 }],
        dropReason: null,
      },
      {
        kind: 'idea',
        id: 'idea-done',
        day: '2026-06-02',
        at: '2026-06-02T10:00:00.000Z',
        title: 'Done idea',
        text: '',
        status: 'Done',
        tags: ['ux'],
        queue: 2,
        picksCount: 0,
        dropReason: null,
      },
      {
        kind: 'idea',
        id: 'idea-dropped',
        day: '2026-06-01',
        at: '2026-06-01T10:00:00.000Z',
        title: 'Dropped idea',
        text: '',
        status: 'Dropped',
        tags: ['ux'],
        queue: 3,
        picksCount: 0,
        dropReason: 'Not now',
      },
    ];
    const hidden = renderWithActions(entries);
    expect(hidden).toContain('Queue (1)');
    expect(hidden).toContain('Done (2)');
    expect(hidden).not.toContain('Done idea');
    expect(hidden).not.toContain('Dropped idea');
    expect(hidden).toContain('Open idea');
    expect(hidden).toContain('>Edit<');
    expect(hidden).toContain('>Q1<');
    // Hidden done/dropped ideas add no count and no ghost tag pill.
    expect(hidden).toContain('1 of 1 entry');
    expect(hidden).toContain('aria-label="Filter ideas by tag"');
    expect(hidden).toContain('>api<');
    expect(hidden).not.toContain('>ux<');
    expect(hidden.match(/data-filter="ideas"[^>]*>Ideas<span[^>]*>1<\/span>/)).not.toBeNull();

    // Switching to Done separates finished ideas from the active queue and keeps them read-only (Reopen only).
    const shown = renderWithActions(entries, { showCleared: true });
    expect(shown).not.toContain('Open idea');
    expect(shown).toContain('Done idea');
    expect(shown).toContain('Dropped idea');
    expect(shown).toContain('>Reopen<');
    expect(shown).toContain('Dropped: Not now');
    expect(shown).toContain('>Done<');
    expect(shown).toContain('>Dropped<');
    expect(shown).not.toContain('>Edit<');
    expect(shown).not.toContain('>Q1<');
    expect(shown).not.toContain('>Q2<');
    expect(shown).not.toContain('>Q3<');
    expect(shown).not.toContain('cadence-idea-text');
    expect(shown).toContain('>ux<');
    expect(shown).toContain('2 of 2 entries');
    expect(shown.match(/role="radiogroup"/g)).toHaveLength(2);
  });

  it('orders Today before Tomorrow in Notes with relative badges and numbers open ideas from Q1 even after a done item', () => {
    const entries: CadenceEntry[] = [
      {
        kind: 'note',
        id: 'note-tmrw',
        day: '2026-06-02',
        at: '2026-06-02T09:00:00.000Z',
        title: 'Tomorrow note',
        text: 'Tomorrow plan',
        status: null,
        hasTitle: true,
      },
      {
        kind: 'note',
        id: 'note-today',
        day: '2026-06-01',
        at: '2026-06-01T09:00:00.000Z',
        title: 'Today note',
        text: 'Today focus',
        status: null,
        hasTitle: true,
      },
      {
        kind: 'idea',
        id: 'done-early',
        day: '2026-06-01',
        at: '2026-06-01T08:00:00.000Z',
        title: 'Earlier finished',
        text: '',
        status: 'Done',
        tags: [],
        queue: 1,
        picksCount: 0,
        dropReason: null,
      },
      {
        kind: 'idea',
        id: 'open-first',
        day: '2026-06-01',
        at: '2026-06-01T09:00:00.000Z',
        title: 'Active first',
        text: '',
        status: 'Open',
        tags: [],
        queue: 2,
        picksCount: 0,
        dropReason: null,
      },
    ];
    const html = renderWithActions(entries, { today: '2026-06-01' });
    expect(html).toContain('aria-label="Sort notes"');
    expect(html).toContain('Today first');
    expect(html).not.toContain('>Newest<');
    expect(html).toContain('Oldest');
    expect(html).toContain('data-rel="today"');
    expect(html).toContain('data-rel="tomorrow"');
    expect(html.indexOf('Today note')).toBeLessThan(html.indexOf('Tomorrow note'));
    // First open idea starts at Q1 despite a done item sitting at queue 1.
    expect(html).toContain('>Q1<');
    expect(html).not.toContain('>Q2<');
  });
});

describe('arriving at the archive', () => {
  it('renders a section a view change can put focus on', () => {
    expect(render()).toContain('tabindex="-1"');
  });
});

describe('the archive cards keyboard', () => {
  it('makes each card one roving stop, with only the keys that surface implements', () => {
    const html = render();

    // Four cards, one tab stop among them: the first card in reading order.
    expect(html.match(/data-cadence-card=/g)).toHaveLength(4);
    expect(html).toContain('data-cadence-card="note:2026-06-01"');
    expect(html).toContain('data-cadence-card="idea:idea-1"');
    expect(html).toMatch(/<article[^>]*data-cadence-kind="note"[^>]*aria-keyshortcuts="J K E"/);
    expect(html).toMatch(/<article[^>]*data-cadence-kind="idea"[^>]*aria-keyshortcuts="J K"/);
    expect(html).not.toMatch(/<article[^>]*data-cadence-kind="idea"[^>]*aria-keyshortcuts="[^"]*E"/);
  });

  it('moves and opens only from a card, never from a field the person is typing in', () => {
    const source = (
      import.meta.glob('./Cadence.tsx', { query: '?raw', import: 'default', eager: true }) as Record<
        string,
        string
      >
    )['./Cadence.tsx'] ?? '';

    expect(source).toContain('cardListAction({');
    expect(source).toContain('inField: isEditableTarget(target)');
    expect(source).toContain("target.closest<HTMLElement>('[data-cadence-card]')");
    expect(source).toContain("card.dataset.cadenceKind !== 'note'");
    expect(source).toContain("action === 'toggle-done'");
    expect(source).toContain('onOpenNoteItem?.(found.entry.id)');
    expect(source).toContain('widenRange(notesRange, created.date, today)');
    // The search box every letter belongs to says so while focused.
    expect(source).toContain('id="cadence-search-keys"');
    expect(source).toContain('aria-describedby="cadence-search-keys"');
  });
});