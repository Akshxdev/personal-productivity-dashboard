import { describe, expect, it } from 'vitest';
import type { InterruptionPrompt } from './api';
import {
  RESOLUTION_COPY,
  RESOLUTION_ORDER,
  clockValue,
  defaultResolution,
  newInterruptId,
  offeredResolutions,
  suggestedLabel,
  urgentLabel,
} from './interrupt';

const prompt: InterruptionPrompt = {
  running: {
    blockId: 'block-1',
    title: 'Deep work',
    day: '2026-12-04',
    startMin: 690,
    endMin: 750,
  },
  urgent: { title: 'Urgent thing', day: '2026-12-04', startMin: 720, endMin: 780 },
  choices: ['reschedule', 'backlog', 'end'],
  suggested: { day: '2026-12-04', startMin: 780, endMin: 840 },
};

describe('defaultResolution', () => {
  it('starts on the move when there is a slot to offer', () => {
    expect(defaultResolution(prompt)).toBe('reschedule');
  });

  it('starts on the queue when the day has no free slot', () => {
    expect(defaultResolution({ ...prompt, suggested: null })).toBe('backlog');
  });
});

describe('offeredResolutions', () => {
  it('keeps the sheet order whatever order the service sent', () => {
    expect(offeredResolutions({ ...prompt, choices: ['end', 'reschedule'] })).toEqual([
      'reschedule',
      'end',
    ]);
  });

  it('keeps the fourth answer when the service offers it', () => {
    expect(offeredResolutions({ ...prompt, choices: ['keep', 'backlog'] })).toEqual([
      'backlog',
      'keep',
    ]);
  });

  it('never invents an answer the service did not name', () => {
    expect(offeredResolutions({ ...prompt, choices: ['backlog'] })).toEqual(['backlog']);
    expect(RESOLUTION_ORDER).toEqual(['reschedule', 'backlog', 'end', 'keep']);
  });
});

describe('suggestedLabel', () => {
  it('names the day and the window', () => {
    expect(suggestedLabel(prompt)).toBe('today 13:00 – 14:00');
  });

  it('names another day when the slot is not on the urgent day', () => {
    expect(
      suggestedLabel({
        ...prompt,
        suggested: { day: '2026-12-05', startMin: 0, endMin: 60 },
      }),
    ).toBe('2026-12-05 00:00 – 01:00');
  });

  it('says nothing when there is no suggestion', () => {
    expect(suggestedLabel({ ...prompt, suggested: null })).toBeNull();
  });
});

describe('urgentLabel', () => {
  it('is the window the urgent work takes', () => {
    expect(urgentLabel(prompt)).toBe('12:00 – 13:00');
  });
});

describe('clockValue', () => {
  it('writes a minute offset as the time control reads it', () => {
    expect(clockValue(480)).toBe('08:00');
    expect(clockValue(0)).toBe('00:00');
    expect(clockValue(1080)).toBe('18:00');
    expect(clockValue(1380)).toBe('23:00');
    expect(clockValue(1439)).toBe('23:59');
  });
});

describe('newInterruptId', () => {
  it('is a fresh, non-empty key every time', () => {
    const first = newInterruptId();
    const second = newInterruptId();
    expect(first.length).toBeGreaterThan(0);
    expect(second.length).toBeGreaterThan(0);
    expect(first).not.toBe(second);
  });
});

describe('RESOLUTION_COPY', () => {
  it('describes parking in the backlog without promising an auto-opened note', () => {
    expect(RESOLUTION_COPY.backlog.detail).toBe('Park it in the backlog with the cause interrupted.');
    expect(RESOLUTION_COPY.backlog.detail.toLowerCase()).not.toContain('say why');
  });
});
