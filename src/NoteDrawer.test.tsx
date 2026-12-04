import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { NoteDrawer, formatNoteDay } from './NoteDrawer';

/**
 * A render smoke test for the drawer's shell. Effects do not run in static
 * markup, which is exactly the first paint: the drawer opens with its date and
 * the "Reading the note" state before any service call has answered.
 */
describe('NoteDrawer', () => {
  it('opens on its date in the reading state, with the strip and the editor', () => {
    const html = renderToStaticMarkup(<NoteDrawer day="2026-12-04" onClose={() => undefined} />);

    expect(html).toContain('Friday 4 December');
    expect(html).toContain('Reading the note');
    expect(html).toContain('Note text, in markdown');
    expect(html).toContain('Empty note.');
    expect(html).toContain('aria-label="Bold"');
    expect(html).toContain('aria-label="Checkbox"');
  });

  it('reads a day key as the local calendar date', () => {
    expect(formatNoteDay('2026-12-04')).toBe('Friday 4 December');
    expect(formatNoteDay('2026-01-01')).toBe('Thursday 1 January');
  });

  it('leaves an unparseable day key alone rather than inventing a date', () => {
    expect(formatNoteDay('not-a-day')).toBe('not-a-day');
  });
});
