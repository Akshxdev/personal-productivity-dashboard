import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { DayLogPayload } from '../api';
import { LogRailPreview, latestLogEntry, notePreviewLine } from './RailPreviews';

/**
 * The rail previews' reading rules, without a browser: the note preview is
 * the first block that says something, read through the one note grammar
 * (`parseNote`/`plainText` in `markdown.ts`) so the preview says what the
 * drawer renders; the log preview is the newest event of the displayed day.
 */

describe('notePreviewLine', () => {
  it('takes the first line that says something and strips its marks', () => {
    expect(notePreviewLine('# Morning plan\n\nWrite the report.\n')).toBe('Morning plan');
    expect(notePreviewLine('\n\n- [ ] Buy **milk** and `eggs`\n')).toBe('Buy milk and eggs');
  });

  it('reads links and italics as the drawer renders them, not as raw text', () => {
    expect(notePreviewLine('[the linked plan](https://example.com/plan) first')).toBe(
      'the linked plan first',
    );
    expect(notePreviewLine('*gently* now')).toBe('gently now');
  });

  it('keeps literal markers the grammar does not read, as the drawer shows them', () => {
    // The grammar has no blockquote and no underscore emphasis: the drawer
    // renders both literally, so the preview does too.
    expect(notePreviewLine('> quoted line\nsecond')).toBe('> quoted line second');
    expect(notePreviewLine('__kept__ words')).toBe('__kept__ words');
    // Markup inside inline code is code text, not emphasis.
    expect(notePreviewLine('Run `**make**` now')).toBe('Run **make** now');
  });

  it('says nothing for a note with no line in it', () => {
    expect(notePreviewLine('')).toBeNull();
    expect(notePreviewLine('  \n\n')).toBeNull();
    // A lone `#` is literal paragraph text in the grammar, exactly as the
    // drawer renders it, so it is the preview too.
    expect(notePreviewLine('  \n\n#\n')).toBe('#');
  });
});

describe('latestLogEntry', () => {
  it('returns the newest entry, and null when the day has none', () => {
    const payload = {
      entries: [
        { id: 'a', timeLabel: '09:00', sentence: 'Started Deep work' },
        { id: 'b', timeLabel: '10:15', sentence: 'Stopped Deep work' },
      ],
    } as unknown as DayLogPayload;
    expect(latestLogEntry(payload)?.sentence).toBe('Stopped Deep work');
    expect(latestLogEntry({ entries: [] } as unknown as DayLogPayload)).toBeNull();
    expect(latestLogEntry(null)).toBeNull();
  });
});

describe('LogRailPreview', () => {
  it('names the displayed day generically, never "today" on another day', () => {
    // The preview reads ws.displayedDay, which is today only sometimes.
    const html = renderToStaticMarkup(<LogRailPreview day="2026-12-01" revision={0} />);
    expect(html).toMatch(/Reading the day(?:&#x27;|')s events…/);
    expect(html.toLowerCase()).not.toContain('today');
  });
});
