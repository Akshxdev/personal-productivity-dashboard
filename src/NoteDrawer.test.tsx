import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { NoteDrawer, formatNoteDay, saveLabel, unreadCopy } from './NoteDrawer';
import type { NoteSessionView } from './noteSession';

const noteDrawerSources = import.meta.glob('./NoteDrawer.tsx', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const newNote = async (): Promise<{ ok: true }> => ({ ok: true });

function renderDrawer(): string {
  return renderToStaticMarkup(
    <NoteDrawer
      day="2026-12-04"
      onClose={() => undefined}
      onOpenNote={() => undefined}
      onNewNote={newNote}
    />,
  );
}

describe('NoteDrawer', () => {
  it('takes focus without scrolling the page under the sidebar and returns it to the opener', () => {
    const source = Object.values(noteDrawerSources).join('\n');
    expect(source).toContain('asideRef.current?.focus({ preventScroll: true })');
    expect(source).toContain('opener.focus({ preventScroll: true })');
  });

  it('opens as the day notes sidebar in the reading state, with + New note', () => {
    const html = renderDrawer();

    expect(html).toContain('Friday 4 December');
    expect(html).toContain('Reading the notes');
    expect(html).toContain('+ New note');
    expect(html).toContain('Close notes');
    expect(html).toContain('data-escape-handles="true"');
    expect(html).not.toContain('Note text, in markdown');
  });

  it('is a modal dialog at wide and medium widths, where the shell still fixes it over the page', () => {
    const stubWidth = (medium: boolean, wide: boolean) => {
      vi.stubGlobal('window', {
        matchMedia: (query: string): { matches: boolean } => ({
          matches: query.includes('1200') ? wide : query.includes('768') ? medium : false,
        }),
      });
    };
    try {
      const atWide = renderDrawer();
      expect(atWide).toContain('role="dialog"');
      expect(atWide).toContain('aria-modal="true"');
      expect(atWide).not.toContain('role="complementary"');
      expect(atWide).toContain('aria-label="Notes for Friday 4 December"');

      stubWidth(true, false);
      const atMedium = renderDrawer();
      expect(atMedium).toContain('role="dialog"');
      expect(atMedium).toContain('aria-modal="true"');

      stubWidth(true, true);
      const atWidest = renderDrawer();
      expect(atWidest).toContain('role="dialog"');
      expect(atWidest).toContain('aria-modal="true"');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('is a modal dialog below 768px, where it covers the page', () => {
    vi.stubGlobal('window', {
      matchMedia: (): { matches: boolean } => ({ matches: false }),
    });
    try {
      const html = renderDrawer();
      expect(html).toContain('role="dialog"');
      expect(html).toContain('aria-modal="true"');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('gives the dialog container tabIndex=-1', () => {
    const html = renderDrawer();
    expect(html).toMatch(/<aside[^>]*id="note-drawer"[^>]*tabindex="-1"/);
    expect(html).toMatch(
      /<div class="note-sidebar-actions">[\s\S]*<button[^>]*class="note-new"[^>]*>\+ New note<\/button>[\s\S]*<\/div>/,
    );
  });

  it('lists a day\u2019s notes from fetchDayNotes and handles loading, unread and empty states', () => {
    const source = Object.values(noteDrawerSources).join('\n');
    expect(source).toContain('fetchDayNotes(day)');
    expect(source).toContain("setStatus('unread')");
    expect(source).toContain('No notes for this day yet.');
    expect(source).toContain('Try again');
    expect(source).toContain('onOpenNote?.(note.id, day)');
  });

  it('reads a day key as the local calendar date', () => {
    expect(formatNoteDay('2026-12-04')).toBe('Friday 4 December');
    expect(formatNoteDay('2026-01-01')).toBe('Thursday 1 January');
  });

  it('leaves an unparseable day key alone rather than inventing a date', () => {
    expect(formatNoteDay('not-a-day')).toBe('not-a-day');
    expect(formatNoteDay('2026-02-31')).toBe('2026-02-31');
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
    expect(saveLabel('offline', written)).toBe('Not saved · the record is unreachable');
    expect(saveLabel('conflict', written)).toBe('Not saved · the note changed elsewhere');
  });

  it('never lets a failed write read as Saved', () => {
    const states = ['dirty', 'saving', 'refused', 'offline', 'conflict'] as const;
    for (const state of states) {
      expect(saveLabel(state, never)).not.toContain('Saved');
      expect(saveLabel(state, written)).not.toMatch(/^Saved/);
    }
  });
});

describe('the words when the note cannot be read', () => {
  function view(overrides: Partial<NoteSessionView> = {}): NoteSessionView {
    return {
      load: 'unread',
      save: 'offline',
      title: '',
      text: '',
      note: null,
      pendingChecks: {},
      draftKept: true,
      ...overrides,
    };
  }

  it('promises a draft only when the browser kept one', () => {
    expect(unreadCopy(view())).toContain('kept as a draft on this device');
    expect(unreadCopy(view({ draftKept: false }))).toContain('stays on this screen only');
    expect(unreadCopy(view({ draftKept: false }))).not.toContain(
      'kept as a draft on this device',
    );
  });

  it('says nothing when the note was read and no write failed', () => {
    expect(unreadCopy(view({ load: 'ready', save: 'clean' }))).toBeNull();
    expect(unreadCopy(view({ load: 'ready', save: 'dirty' }))).toBeNull();
  });

  it('still says it when the note was read but a write could not land', () => {
    expect(unreadCopy(view({ load: 'ready', save: 'offline' }))).toContain(
      'cannot be reached',
    );
  });
});
