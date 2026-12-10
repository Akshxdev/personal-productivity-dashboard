import { describe, expect, it } from 'vitest';
import type { EventRow } from '../core/events';
import type { Idea } from './api';
import {
  cadenceDays,
  countKind,
  filterEntries,
  groupByDay,
  ideaEntries,
  localDayKey,
  noteEntriesFromEvents,
  noteExcerpt,
  noteTitle,
  plainNoteText,
  queryWords,
  searchEntries,
  sortEntries,
  type CadenceEntry,
} from './cadence';
import { checkboxKey } from './markdown';

/**
 * The archive's rules, as pure functions: what the log holds, what a word
 * finds, and how the days are counted. A note from six months ago is not a
 * special case here, which is the point.
 */

let seq = 0;

function event(ts: string, kind: string, payload: Record<string, unknown>): EventRow {
  seq += 1;
  return {
    seq,
    id: `01900000-0000-7000-8000-${String(seq).padStart(12, '0')}`,
    ts,
    kind,
    payload: JSON.stringify(payload),
    schema: 1,
  };
}

function noteEvent(day: string, markdown: string, at = `${day}T09:00:00.000Z`): EventRow {
  return event(at, 'note.written', { dayKey: day, day, markdown });
}

function idea(overrides: Partial<Idea> = {}): Idea {
  return {
    id: 'idea-1',
    title: 'A standing idea',
    body: 'The body of the idea',
    status: 'open',
    actionTaken: '',
    createdAt: '2026-06-14T08:00:00.000Z',
    updatedAt: '2026-06-14T08:00:00.000Z',
    droppedAt: null,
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

describe('noteEntriesFromEvents', () => {
  it('reads a note per day from the log and keeps only its last write', () => {
    const entries = noteEntriesFromEvents([
      noteEvent('2026-06-01', 'first words', '2026-06-01T09:00:00.000Z'),
      noteEvent('2026-06-01', 'edited words', '2026-06-01T10:00:00.000Z'),
      noteEvent('2026-06-02', 'another day'),
    ]);

    expect(entries).toHaveLength(2);
    const june1 = entries.find((item) => item.day === '2026-06-01');
    expect(june1?.text).toBe('edited words');
    expect(june1?.title).toBe('edited words');
  });

  it('drops a day whose last write cleared the note', () => {
    const entries = noteEntriesFromEvents([
      noteEvent('2026-06-01', 'something', '2026-06-01T09:00:00.000Z'),
      noteEvent('2026-06-01', '   ', '2026-06-01T10:00:00.000Z'),
    ]);
    expect(entries).toEqual([]);
  });

  it('ignores other events and unreadable payloads', () => {
    const broken: EventRow = {
      seq: 99,
      id: '01900000-0000-7000-8000-000000000099',
      ts: '2026-06-03T09:00:00.000Z',
      kind: 'note.written',
      payload: 'not json',
      schema: 1,
    };
    const entries = noteEntriesFromEvents([
      event('2026-06-03T09:00:00.000Z', 'block.created', { dayKey: '2026-06-03' }),
      broken,
      noteEvent('2026-06-02', 'a real note'),
    ]);
    expect(entries.map((item) => item.day)).toEqual(['2026-06-02']);
  });

  it('names the day the note is about, never the day it was typed', () => {
    const writtenLater = noteEvent(
      '2026-01-02',
      'about january second',
      '2026-12-01T09:00:00.000Z',
    );
    expect(noteEntriesFromEvents([writtenLater])[0]?.day).toBe('2026-01-02');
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

describe('reading a note as words', () => {
  it('strips the grammar for the archive', () => {
    const markdown = '# Plan\n\n- [ ] ship it\n- a bullet\n**bold** and `code`';
    expect(noteTitle(markdown)).toBe('Plan');
    expect(plainNoteText(markdown)).toBe('Plan ship it a bullet bold and code');
    expect(noteExcerpt(markdown)).toBe('ship it a bullet bold and code');
  });

  it('keeps a ticked box readable and its mark out of the words', () => {
    expect(noteTitle('- [x] done already')).toBe('done already');
    expect(plainNoteText(`- [ ] ${checkboxKey('x', 0)}`)).toBe(checkboxKey('x', 0));
  });

  it('says there is no title rather than showing nothing', () => {
    expect(noteTitle('   \n\n')).toBe('Untitled note');
    expect(noteExcerpt('')).toBe('');
  });
});
