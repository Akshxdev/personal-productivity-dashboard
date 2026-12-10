import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CadenceView, archiveStatus, ideasReadable } from './Cadence';
import type { CadenceEntry } from './cadence';

/**
 * The archive's two halves: the sentences it owes for what it does and does not
 * know (pure, and tested for every filter), and the list it draws from entries
 * the test hands it. Effects do not run in static markup, which is why the
 * entries are a prop and not a read.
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
    kind: 'idea',
    id: 'idea-1',
    day: '2026-06-02',
    at: '2026-06-02T10:00:00.000Z',
    title: 'A standing idea',
    text: 'The body of the idea',
    status: 'Open',
  },
];

function render(
  entries: readonly CadenceEntry[] = ENTRIES,
  notesStatus: 'loading' | 'ready' | 'unread' = 'ready',
  ideasStatus: 'ok' | 'offline' | 'loading' = 'ok',
): string {
  return renderToStaticMarkup(
    <CadenceView
      entries={entries}
      notesStatus={notesStatus}
      ideasStatus={ideasStatus}
      onOpenDay={() => undefined}
    />,
  );
}

describe('Cadence', () => {
  it('opens as an archive with its search box and its three filters', () => {
    const html = render();

    expect(html).toContain('>Cadence<');
    expect(html).toContain('id="cadence-search-input"');
    expect(html).toContain('aria-label="Filter the archive"');
    expect(html).toContain('data-filter="all"');
    expect(html).toContain('data-filter="notes"');
    expect(html).toContain('data-filter="ideas"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('>Notes<');
    expect(html).toContain('>Ideas<');
  });

  it('groups entries by day, newest day first, with a count on each day', () => {
    const html = render();
    const june2 = html.indexOf('Tuesday, 2 June 2026');
    const june1 = html.indexOf('Monday, 1 June 2026');

    expect(june2).toBeGreaterThan(-1);
    expect(june1).toBeGreaterThan(-1);
    expect(june2).toBeLessThan(june1);
    expect(html).toContain('1 entry');
    expect(html).toContain('2 of 2 entries');
  });

  it('marks a note and an idea differently and names the idea status', () => {
    const html = render();
    expect(html).toContain('data-kind="note"');
    expect(html).toContain('data-kind="idea"');
    expect(html).toContain('>Note<');
    expect(html).toContain('>Idea<');
    expect(html).toContain('>Open<');
  });

  it('shows both the rest of a note and the whole body of an idea', () => {
    const html = render();
    // A note's first block is its title, so its excerpt is the rest.
    expect(html).toContain('We spoke to the harbourmaster.');
    expect(html).not.toContain('>Harbour notes We spoke');
    // An idea's title is its own field; its first body line is body text and
    // must not be dropped, even when it is the whole body.
    expect(html).toContain('The body of the idea');
  });
});

describe('the empty state each filter owes', () => {
  const empty = { query: '', reading: false, notesUnread: false, ideasOk: true, shown: 0, total: 0 };

  it('names the kind the filter asked for', () => {
    expect(archiveStatus({ ...empty, filter: 'all' }).empty).toBe('No notes and no ideas yet.');
    expect(archiveStatus({ ...empty, filter: 'notes' }).empty).toBe('No notes yet.');
    expect(archiveStatus({ ...empty, filter: 'ideas' }).empty).toBe('No ideas yet.');
  });

  it('does not call a half it could not read empty', () => {
    const notesUnread = archiveStatus({ ...empty, filter: 'notes', notesUnread: true });
    expect(notesUnread.empty).toBe('The notes cannot be read here, so there is nothing to show.');
    expect(notesUnread.empty).not.toContain('No notes yet');
    expect(notesUnread.count).not.toBe('nothing archived yet');
    expect(notesUnread.warning).toContain('Ideas are still listed.');

    const ideasOffline = archiveStatus({ ...empty, filter: 'ideas', ideasOk: false });
    expect(ideasOffline.empty).toBe('The ideas cannot be read here, so there is nothing to show.');
    expect(ideasOffline.warning).toBe('The ideas could not be read, so the list is missing them.');

    const bothUnread = archiveStatus({
      ...empty,
      filter: 'all',
      notesUnread: true,
      ideasOk: false,
    });
    expect(bothUnread.empty).toBe('Neither the notes nor the ideas can be read here.');
    expect(bothUnread.warning).not.toContain('Ideas are still listed.');
  });

  it('says what a search found nothing for, and that a half was missing', () => {
    const searched = archiveStatus({ ...empty, filter: 'all', query: 'harbour', notesUnread: true });
    expect(searched.empty).toContain('Nothing matches “harbour”.');
    expect(searched.empty).toContain('Part of the archive cannot be read here.');
    expect(searched.warning).toContain('The notes cannot be read here');
  });

  it('says nothing in place of a list that has rows', () => {
    expect(archiveStatus({ ...empty, filter: 'all', shown: 2, total: 2 }).empty).toBeNull();
    expect(archiveStatus({ ...empty, filter: 'ideas', shown: 2, total: 2 }).count).toBe(
      '2 of 2 entries',
    );
  });

  it('reads as "reading" while the halves are still coming in', () => {
    const reading = archiveStatus({ ...empty, filter: 'all', reading: true });
    expect(reading.count).toBe('reading the record…');
    expect(reading.empty).toBeNull();
  });

  it('does not print a shown-of-total count while either half is still loading', () => {
    // One half answered (entries exist) but the other has not: the total is
    // not the archive's total yet, so "1 of 2" would be a claim about a
    // record nobody has finished reading.
    const reading = archiveStatus({
      ...empty,
      filter: 'all',
      reading: true,
      shown: 1,
      total: 2,
    });
    expect(reading.count).toBe('reading the record…');
    expect(reading.count).not.toContain('of');
  });
});

describe('the ideas half', () => {
  it('is only trusted when the list answered', () => {
    expect(ideasReadable('ok')).toBe(true);
    expect(ideasReadable('loading')).toBe(true);
    expect(ideasReadable('offline')).toBe(false);
    expect(ideasReadable('bad-answer')).toBe(false);
  });
});

describe('an archive that cannot be read', () => {
  it('warns instead of claiming an empty archive', () => {
    const html = render([], 'unread');
    expect(html).toContain('The notes cannot be read here');
    expect(html).not.toContain('No notes and no ideas yet.');
    expect(html).toContain('not everything here could be read');
  });

  it('names the ideas as missing when their list failed too', () => {
    const html = render([], 'unread', 'offline');
    expect(html).toContain('the ideas could not be read either');
    expect(html).not.toContain('Ideas are still listed');
  });

  it('still lists what it has', () => {
    const html = render(ENTRIES, 'unread');
    expect(html).toContain('Tuesday, 2 June 2026');
    expect(html).toContain('The notes cannot be read here');
  });
});
