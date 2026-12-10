import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearDraft,
  draftKey,
  draftTabId,
  readDraft,
  writeDraft,
} from './noteDraft';

/**
 * The draft beside the record. These are the rules two tabs depend on: a draft
 * says which record state it was typed against, and it lives under its own
 * tab's key so one tab's commit cannot remove another tab's words.
 */

const DAY = '2026-12-04';
const OTHER = '2026-12-05';
const store = new Map<string, string>();

function stubStorage(): void {
  vi.stubGlobal('window', {
    sessionStorage: {
      getItem: (key: string): string | null => store.get(`session:${key}`) ?? null,
      setItem: (key: string, value: string): void => {
        store.set(`session:${key}`, value);
      },
    },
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

beforeEach(() => {
  store.clear();
  stubStorage();
});

afterEach(() => {
  store.clear();
  vi.unstubAllGlobals();
});

describe('the draft store', () => {
  it('keys a draft by the date and the tab it belongs to', () => {
    expect(draftKey(DAY, 'tab-a')).toBe('ppd.note.draft.2026-12-04.tab-a');
    expect(draftKey(DAY, 'tab-a')).not.toBe(draftKey(DAY, 'tab-b'));
    expect(draftKey(DAY, 'tab-a')).not.toBe(draftKey(OTHER, 'tab-a'));
  });

  it('keeps one tab identity across reloads, in sessionStorage', () => {
    const first = draftTabId();
    expect(first.status).toBe('kept');
    expect(draftTabId()).toEqual(first);
    if (first.status === 'kept') {
      expect(store.get('session:ppd.note.tab')).toBe(first.tab);
    }
  });

  it('gives back the text and the record state it was typed against', () => {
    expect(writeDraft(DAY, 'half a thought', '2026-12-04T09:00:00.000Z', 'tab-a')).toBe('kept');

    expect(readDraft(DAY, 'tab-a')).toMatchObject({
      status: 'found',
      draft: { text: 'half a thought', base: '2026-12-04T09:00:00.000Z', tab: 'tab-a' },
    });
    expect(readDraft(OTHER, 'tab-a')).toEqual({ status: 'none' });
    expect(readDraft(DAY, 'tab-b')).toEqual({ status: 'none' });
  });

  it('removes only the draft its own tab typed', () => {
    expect(writeDraft(DAY, 'tab A words', '2026-12-04T09:00:00.000Z', 'tab-a')).toBe('kept');
    expect(writeDraft(DAY, 'tab B words', '2026-12-04T09:00:00.000Z', 'tab-b')).toBe('kept');

    expect(clearDraft(DAY, 'tab-b')).toBe('cleared');
    expect(readDraft(DAY, 'tab-b')).toEqual({ status: 'none' });
    expect(readDraft(DAY, 'tab-a')).toMatchObject({
      status: 'found',
      draft: { text: 'tab A words' },
    });
  });

  it('reports a refusal instead of claiming the words are kept', () => {
    vi.stubGlobal('window', {
      sessionStorage: {
        getItem: (): string | null => {
          throw new Error('denied');
        },
        setItem: (): void => {
          throw new Error('denied');
        },
      },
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

    expect(writeDraft(DAY, 'text', null, 'tab-a')).toBe('refused');
    expect(readDraft(DAY, 'tab-a')).toEqual({ status: 'refused' });
    expect(clearDraft(DAY, 'tab-a')).toBe('refused');
  });

  it('leaves a value it cannot read alone instead of adopting or deleting it', () => {
    store.set(draftKey(DAY, 'tab-a'), 'not json');
    expect(readDraft(DAY, 'tab-a')).toEqual({ status: 'none' });
    expect(store.get(draftKey(DAY, 'tab-a'))).toBe('not json');
  });
});
