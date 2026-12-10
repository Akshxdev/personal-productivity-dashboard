import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  NoteDrawer,
  SAVE_DEBOUNCE_MS,
  clearDraft,
  draftKey,
  formatNoteDay,
  readDraft,
  saveLabel,
  writeDraft,
  type SaveState,
} from './NoteDrawer';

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

  it('says Not saved on the first paint, before anything has been written', () => {
    const html = renderToStaticMarkup(<NoteDrawer day="2026-12-04" onClose={() => undefined} />);

    expect(html).toContain('data-save="clean"');
    expect(html).toContain('Not saved · never written');
    expect(html).not.toContain('Saved</span>');
  });

  it('reads a day key as the local calendar date', () => {
    expect(formatNoteDay('2026-12-04')).toBe('Friday 4 December');
    expect(formatNoteDay('2026-01-01')).toBe('Thursday 1 January');
  });

  it('leaves an unparseable day key alone rather than inventing a date', () => {
    expect(formatNoteDay('not-a-day')).toBe('not-a-day');
  });
});

describe('the save line', () => {
  const written = { saved: true, at: '2026-12-04T09:05:00.000Z' };
  const never = { saved: false, at: null };

  it('says Saving… while a write is in flight', () => {
    expect(saveLabel('saving', written)).toBe('Saving…');
    expect(saveLabel('saving', never)).toBe('Saving…');
  });

  it('says Saved, with the clock time, only for a confirmed write', () => {
    expect(saveLabel('clean', written)).toMatch(/^Saved · \d{2}:\d{2}$/);
    expect(saveLabel('clean', { saved: true, at: null })).toBe('Saved');
    expect(saveLabel('clean', never)).toBe('Not saved · never written');
  });

  it('says Not saved when the text on screen is not the record', () => {
    expect(saveLabel('dirty', written)).toContain('Not saved');
    expect(saveLabel('refused', written)).toBe('Not saved · change refused');
    expect(saveLabel('offline', written)).toBe('Not saved · service unreachable');
  });

  it('never lets a failed write read as Saved', () => {
    const states: SaveState[] = ['dirty', 'saving', 'refused', 'offline'];
    for (const state of states) {
      expect(saveLabel(state, never)).not.toBe('Saved');
      expect(saveLabel(state, written)).not.toMatch(/^Saved/);
    }
  });

  it('debounces typing by 500 ms', () => {
    expect(SAVE_DEBOUNCE_MS).toBe(500);
  });
});

describe('the draft beside the record', () => {
  const store = new Map<string, string>();

  function stubStorage(): void {
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string): string | null => store.get(key) ?? null,
        setItem: (key: string, value: string): void => {
          store.set(key, value);
        },
        removeItem: (key: string): void => {
          store.delete(key);
        },
      },
    });
  }

  afterEach(() => {
    store.clear();
    vi.unstubAllGlobals();
  });

  it('keys a draft by the date it belongs to', () => {
    expect(draftKey('2026-12-04')).toBe('ppd.note.draft.2026-12-04');
    expect(draftKey('2026-12-04')).not.toBe(draftKey('2026-12-05'));
  });

  it('gives an unsent draft back after a reload', () => {
    stubStorage();
    writeDraft('2026-12-04', 'half a thought');

    expect(readDraft('2026-12-04')).toBe('half a thought');
    expect(readDraft('2026-12-05')).toBeNull();
  });

  it('clears the draft once the note has landed', () => {
    stubStorage();
    writeDraft('2026-12-04', 'text');
    clearDraft('2026-12-04');

    expect(readDraft('2026-12-04')).toBeNull();
  });

  it('keeps the editor usable when storage refuses', () => {
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (): string | null => {
          throw new Error('denied');
        },
        setItem: (): void => {
          throw new Error('denied');
        },
        removeItem: (): void => {
          throw new Error('denied');
        },
      },
    });

    expect(readDraft('2026-12-04')).toBeNull();
    expect(() => writeDraft('2026-12-04', 'text')).not.toThrow();
    expect(() => clearDraft('2026-12-04')).not.toThrow();
  });
});
