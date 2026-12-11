import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { NoteDrawer, formatNoteDay, saveLabel, unreadCopy } from './NoteDrawer';
import { NoteSession, type NoteSessionView } from './noteSession';

/**
 * The drawer's shell as it is first drawn, before any effect runs: that is
 * exactly what `renderToStaticMarkup` produces, and it is what the person sees
 * while the note is being read. The write itself is `noteSession.test.ts`.
 */
const noteDrawerSources = import.meta.glob('./NoteDrawer.tsx', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

describe('NoteDrawer', () => {
  it('takes focus without scrolling the page under the drawer', () => {
    const source = Object.values(noteDrawerSources).join('\n');
    expect(source).toContain('textareaRef.current?.focus({ preventScroll: true })');
    expect(source).toContain('opener.focus({ preventScroll: true })');
  });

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
    expect(html).toContain('data-written="false"');
    expect(html).toContain('Not saved · never written');
    expect(html).not.toContain('Saved</span>');
  });

  it('is a modal dialog at wide and medium widths, where the shell still fixes it over the page', () => {
    // Shell.css fixes the drawer to the shell end (position: fixed) at every
    // width, so it covers the day behind it at 768px and up too: the role,
    // aria-modal and the Tab trap must agree with that overlay everywhere,
    // not only below 768px. The workspace shortcut guard keys off
    // [role="dialog"], so this role is also what stops the guard swallowing
    // b/h/l/d/w/m/s while the note is open.
    const stubWidth = (medium: boolean, wide: boolean) => {
      vi.stubGlobal('window', {
        matchMedia: (query: string): { matches: boolean } => ({
          matches: query.includes('1200') ? wide : query.includes('768') ? medium : false,
        }),
      });
    };
    try {
      // No window at all: the viewport reads wide.
      const atWide = renderToStaticMarkup(<NoteDrawer day="2026-12-04" onClose={() => undefined} />);
      expect(atWide).toContain('role="dialog"');
      expect(atWide).toContain('aria-modal="true"');
      expect(atWide).not.toContain('role="complementary"');
      expect(atWide).toContain('aria-label="Note for Friday 4 December"');

      stubWidth(true, false);
      const atMedium = renderToStaticMarkup(<NoteDrawer day="2026-12-04" onClose={() => undefined} />);
      expect(atMedium).toContain('role="dialog"');
      expect(atMedium).toContain('aria-modal="true"');

      stubWidth(true, true);
      const atWidest = renderToStaticMarkup(<NoteDrawer day="2026-12-04" onClose={() => undefined} />);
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
      const html = renderToStaticMarkup(
        <NoteDrawer day="2026-12-04" onClose={() => undefined} />,
      );
      expect(html).toContain('role="dialog"');
      expect(html).toContain('aria-modal="true"');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('gives the dialog container tabIndex=-1 and wraps the editor hint inside .note-editor-field', () => {
    const html = renderToStaticMarkup(<NoteDrawer day="2026-12-04" onClose={() => undefined} />);

    expect(html).toMatch(/<aside[^>]*id="note-drawer"[^>]*tabindex="-1"/);
    expect(html).toMatch(
      /<div class="note-editor-field">[\s\S]*<textarea[^>]*class="note-editor"[\s\S]*<p class="keyboard-hint" id="note-keys">[\s\S]*<\/div>/,
    );
  });

  it('creates a live replacement NoteSession after close() so reads, edits, and saves recover', async () => {
    const read = vi.fn().mockResolvedValue({
      day: '2026-12-04',
      markdown: 'initial',
      updatedAt: '2026-12-04T09:00:00.000Z',
      saved: true,
      checks: {},
    });
    const write = vi.fn().mockImplementation(async (markdown: string) => ({
      day: '2026-12-04',
      markdown,
      updatedAt: '2026-12-04T09:05:00.000Z',
      saved: true,
      checks: {},
    }));

    const first = new NoteSession({ day: '2026-12-04', read, write, tab: 't1', debounceMs: 500 });
    first.close();
    // Disposed session is permanently inert (what StrictMode cleanup did before the fix).
    await first.start();
    first.adopt('ignored');
    expect(first.getSnapshot().load).toBe('loading');
    expect(first.getSnapshot().text).toBe('');

    // Replacement session for the same day loads, adopts, and saves cleanly.
    const replacement = new NoteSession({
      day: '2026-12-04',
      read,
      write,
      tab: 't1',
      debounceMs: 500,
    });
    await replacement.start();
    expect(replacement.getSnapshot().load).toBe('ready');
    expect(replacement.getSnapshot().text).toBe('initial');

    replacement.adopt('updated text');
    expect(replacement.getSnapshot().text).toBe('updated text');
    replacement.flush();
    await vi.waitFor(() => {
      expect(write).toHaveBeenCalledWith('updated text');
      expect(replacement.getSnapshot().save).toBe('clean');
    });
    replacement.close();
  });

  it('gives the format strip one tab stop, the first button', () => {
    const html = renderToStaticMarkup(<NoteDrawer day="2026-12-04" onClose={() => undefined} />);

    expect(html).toContain('role="toolbar"');
    // The roving index starts on Bold: it is the one Tab stop, the rest of
    // the strip is reached with the arrow keys.
    expect(html).toMatch(/aria-label="Bold"[^>]*tabindex="0"/);
    expect(html).toMatch(/aria-label="Italic"[^>]*tabindex="-1"/);
    expect(html).toMatch(/aria-label="Checkbox"[^>]*tabindex="-1"/);
    expect(html.match(/tabindex="0"/g)).toHaveLength(1);
  });

  it('reads a day key as the local calendar date', () => {
    expect(formatNoteDay('2026-12-04')).toBe('Friday 4 December');
    expect(formatNoteDay('2026-01-01')).toBe('Thursday 1 January');
  });

  it('leaves an unparseable day key alone rather than inventing a date', () => {
    expect(formatNoteDay('not-a-day')).toBe('not-a-day');
    // A date no calendar has is not rolled over into the next month.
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
