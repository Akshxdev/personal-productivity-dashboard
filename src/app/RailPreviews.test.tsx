import { describe, expect, it } from 'vitest';
import type { DayLogPayload } from '../api';
import { latestLogEntry, notePreviewLine } from './RailPreviews';

/**
 * The rail previews' reading rules, without a browser: the note preview is
 * the first line that says something, marks taken off; the log preview is
 * the newest event of the day.
 */

describe('notePreviewLine', () => {
  it('takes the first line that says something and strips its marks', () => {
    expect(notePreviewLine('# Morning plan\n\nWrite the report.\n')).toBe('Morning plan');
    expect(notePreviewLine('\n\n- [ ] Buy **milk** and `eggs`\n')).toBe('Buy milk and eggs');
    expect(notePreviewLine('> quoted line\nsecond')).toBe('quoted line');
  });

  it('says nothing for a note with no line in it', () => {
    expect(notePreviewLine('')).toBeNull();
    expect(notePreviewLine('  \n\n#\n')).toBeNull();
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