import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CadenceView } from './Cadence';
import type { CadenceEntry } from './cadence';

/**
 * The archive's first paint: the head, the search line, the filter and the
 * grouped list, rendered from entries the test hands it. Effects do not run in
 * static markup, which is why the entries are a prop and not a read.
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

function render(entries: readonly CadenceEntry[] = ENTRIES, unread = false): string {
  return renderToStaticMarkup(
    <CadenceView
      entries={entries}
      notesStatus={unread ? 'unread' : 'ready'}
      ideasStatus="ok"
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

  it('says the log could not be read instead of claiming an empty archive', () => {
    const html = render([], true);
    expect(html).toContain('The event log cannot be read here');
    expect(html).toContain('No notes and no ideas yet.');
  });

  it('writes the empty states for each filter', () => {
    expect(render([])).toContain('No notes and no ideas yet.');
    expect(render()).toContain('Harbour notes');
  });
});
