import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DayNote } from './api';
import { checkboxKey } from './markdown';
import { SAVE_DEBOUNCE_MS, NoteSession, type NoteSessionView } from './noteSession';
import { draftTabId, readDraft } from './noteDraft';

/**
 * The drawer's write state, driven the way a person drives it: typing, a pause,
 * a blur, a close, a tick, a reload. No DOM is involved because none is needed:
 * the session is what decides when text becomes the record, and every test here
 * waits out the real timer instead of inspecting a constant.
 */

const DAY = '2026-12-04';
const T0 = '2026-12-04T09:00:00.000Z';

function note(overrides: Partial<DayNote> = {}): DayNote {
  return {
    date: DAY,
    markdown: '',
    checks: {},
    updatedAt: null,
    saved: false,
    ...overrides,
  };
}

/** A record that answers like the service and counts what it was asked. */
class FakeRecord {
  markdown = '';
  updatedAt: string | null = null;
  writes: { text: string; at: number }[] = [];
  reads = 0;
  /** When set, the next write rejects with it. */
  failWith: unknown = null;
  /** When set, every read rejects with it. */
  readFail: unknown = null;
  /** Held writes resolve only when the test releases them. */
  private gate: (() => void) | null = null;
  hold = false;

  read = async (): Promise<DayNote> => {
    if (this.readFail !== null) throw this.readFail;
    this.reads += 1;
    return note({
      markdown: this.markdown,
      updatedAt: this.updatedAt,
      saved: this.updatedAt !== null,
    });
  };

  write = async (text: string): Promise<DayNote> => {
    this.writes.push({ text, at: Date.now() });
    if (this.hold) {
      await new Promise<void>((resolve) => {
        this.gate = resolve;
      });
    }
    if (this.failWith !== null) {
      const error = this.failWith;
      this.failWith = null;
      throw error;
    }
    this.markdown = text;
    this.updatedAt = new Date(Date.parse(T0) + this.writes.length * 1000).toISOString();
    return note({
      markdown: this.markdown,
      updatedAt: this.updatedAt,
      saved: true,
    });
  };

  release(): void {
    const gate = this.gate;
    this.gate = null;
    this.hold = false;
    gate?.();
  }
}

const store = new Map<string, string>();

/**
 * The draft key this page's tab writes under. The session mints its tab from
 * `sessionStorage`, which this stub does not provide, so the tests name the
 * tab the session will use: the one `draftTabId()` reports for this page.
 */
function ownTab(): string {
  const identity = draftTabId();
  return identity.status === 'kept' ? identity.tab : 'tab-session';
}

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

function session(record: FakeRecord, debounceMs = SAVE_DEBOUNCE_MS): NoteSession {
  return new NoteSession({
    day: DAY,
    read: record.read,
    write: record.write,
    debounceMs,
  });
}

/** Let the queue's promises run: `await null` is not enough for a chain. */
async function settle(): Promise<void> {
  for (let step = 0; step < 20; step += 1) await Promise.resolve();
}

beforeEach(() => {
  store.clear();
  stubStorage();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  store.clear();
});

describe('typing is written once the debounce has passed', () => {
  it('waits the full 500 ms before the record is asked', async () => {
    const record = new FakeRecord();
    const notes = session(record);
    await notes.start();

    notes.adopt('half');
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS - 1);
    expect(record.writes).toHaveLength(0);
    expect(notes.getSnapshot().save).toBe('dirty');

    notes.adopt('half a thought');
    // A second keystroke restarts the window; nothing is written at 499 ms.
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS - 1);
    expect(record.writes).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(record.writes.map((write) => write.text)).toEqual(['half a thought']);
    expect(record.markdown).toBe('half a thought');
    expect(notes.getSnapshot().save).toBe('clean');
  });

  it('flushes on blur before the debounce would have fired', async () => {
    const record = new FakeRecord();
    const notes = session(record);
    await notes.start();

    notes.adopt('typed and leaving');
    await vi.advanceTimersByTimeAsync(100);
    notes.flush();
    await settle();

    expect(record.writes.map((write) => write.text)).toEqual(['typed and leaving']);
    expect(notes.getSnapshot().save).toBe('clean');

    // The cancelled timer must not write a second time.
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS * 2);
    expect(record.writes).toHaveLength(1);
  });

  it('writes what is owed when the drawer closes, then stops painting', async () => {
    const record = new FakeRecord();
    const notes = session(record);
    await notes.start();

    notes.adopt('the last words');
    notes.close();
    await settle();

    expect(record.markdown).toBe('the last words');
    expect(notes.getSnapshot().text).toBe('the last words');
  });
});

describe('Saved is only said about what the record holds', () => {
  it('never reads Saved while a write is still in flight', async () => {
    const record = new FakeRecord();
    const notes = session(record);
    await notes.start();

    record.hold = true;
    notes.adopt('first');
    notes.flush();
    await settle();
    expect(record.writes).toHaveLength(1);
    expect(notes.getSnapshot().save).toBe('saving');

    // The person deletes the word again while write #1 is in flight. The text
    // is back to the record's text, but the record is about to change under it,
    // so this must not read as saved.
    notes.adopt('');
    expect(notes.getSnapshot().save).toBe('saving');
    expect(notes.getSnapshot().save).not.toBe('clean');

    record.release();
    await settle();
    // Write #1 landed after the revert, so the screen is dirty, not saved.
    expect(notes.getSnapshot().save).toBe('dirty');
    expect(notes.getSnapshot().text).toBe('');
  });

  it('sends the revert that was typed while a write was in flight', async () => {
    const record = new FakeRecord();
    record.markdown = 'A';
    record.updatedAt = T0;
    const notes = session(record);
    await notes.start();
    expect(notes.getSnapshot().text).toBe('A');

    record.hold = true;
    notes.adopt('AB');
    notes.flush();
    await settle();

    // Back to "A" — equal to the text the drawer loaded — and then a blur.
    notes.adopt('A');
    notes.flush();
    record.release();
    await settle();

    expect(record.writes.map((write) => write.text)).toEqual(['AB', 'A']);
    expect(record.markdown).toBe('A');
    expect(notes.getSnapshot().save).toBe('clean');
  });

  it('says what went wrong instead of claiming a save', async () => {
    const record = new FakeRecord();
    const notes = session(record);
    await notes.start();

    record.failWith = new Error('the record is unreachable');
    notes.adopt('unsaved words');
    notes.flush();
    await settle();

    const view = notes.getSnapshot();
    expect(view.save).toBe('offline');
    expect(view.text).toBe('unsaved words');
    // The words are still in the draft, so a reload hands them back.
    expect(readDraft(DAY, ownTab())).toMatchObject({
      status: 'found',
      draft: { text: 'unsaved words' },
    });
  });
});

describe('a tick is an edit of the text', () => {
  const checklist = '# Day\n- [ ] ship it\n- [ ] write the ticket';
  const shipKey = checkboxKey('ship it', 0);

  it('writes the flipped line and reads it back after a reload', async () => {
    const record = new FakeRecord();
    record.markdown = checklist;
    record.updatedAt = T0;
    const notes = session(record);
    await notes.start();

    notes.tick(shipKey, true);
    await settle();

    expect(record.writes.map((write) => write.text)).toEqual([
      '# Day\n- [x] ship it\n- [ ] write the ticket',
    ]);
    expect(notes.getSnapshot().save).toBe('clean');

    // A reload: a new session over the same record gives the tick back.
    const reloaded = session(record);
    await reloaded.start();
    expect(reloaded.getSnapshot().text).toContain('- [x] ship it');
  });

  it('does not draw the tick as ticked until the write lands', async () => {
    const record = new FakeRecord();
    record.markdown = checklist;
    record.updatedAt = T0;
    const notes = session(record);
    await notes.start();

    record.hold = true;
    notes.tick(shipKey, true);
    await settle();

    // The text holds `- [x]` already, but the box is still drawn unticked,
    // because that is what the record says.
    expect(notes.getSnapshot().text).toContain('- [x] ship it');
    expect(notes.getSnapshot().pendingChecks[shipKey]).toBe(false);
    expect(notes.getSnapshot().save).toBe('saving');

    record.release();
    await settle();
    expect(notes.getSnapshot().pendingChecks).toEqual({});
    expect(notes.getSnapshot().save).toBe('clean');
  });

  it('queues a second press on the same box while its write is in flight', async () => {
    const record = new FakeRecord();
    record.markdown = checklist;
    record.updatedAt = T0;
    const notes = session(record);
    await notes.start();

    record.hold = true;
    notes.tick(shipKey, true);
    await settle();
    expect(record.writes).toHaveLength(1);
    expect(notes.getSnapshot().pendingChecks[shipKey]).toBe(false);

    // A second press before the first answer must not be dropped: the record
    // has to see both flips, in press order, or a reload disagrees with the box.
    notes.tick(shipKey, false);
    await settle();
    expect(record.writes).toHaveLength(1);

    record.release();
    await settle();
    expect(record.writes.map((write) => write.text)).toEqual([
      '# Day\n- [x] ship it\n- [ ] write the ticket',
      '# Day\n- [ ] ship it\n- [ ] write the ticket',
    ]);
    expect(record.markdown).toBe('# Day\n- [ ] ship it\n- [ ] write the ticket');
    expect(notes.getSnapshot().pendingChecks).toEqual({});
    expect(notes.getSnapshot().save).toBe('clean');
  });

  it('holds the tick at the record value when the write is refused', async () => {
    const record = new FakeRecord();
    record.markdown = checklist;
    record.updatedAt = T0;
    const notes = session(record);
    await notes.start();

    record.failWith = new Error('nope');
    notes.tick(shipKey, true);
    await settle();

    expect(notes.getSnapshot().save).toBe('offline');
    // The failed tick is not drawn as ticked: it stays held at the value the
    // record has, and a second click retries instead of flipping again.
    expect(notes.getSnapshot().pendingChecks[shipKey]).toBe(false);
    expect(notes.getSnapshot().text).toContain('- [x] ship it');

    notes.tick(shipKey, true);
    await settle();
    expect(record.writes.map((write) => write.text)).toEqual([
      '# Day\n- [x] ship it\n- [ ] write the ticket',
      '# Day\n- [x] ship it\n- [ ] write the ticket',
    ]);
    expect(notes.getSnapshot().pendingChecks).toEqual({});
    expect(notes.getSnapshot().save).toBe('clean');
  });
});

describe('the draft keeps a reload, and two tabs keep their own words', () => {
  it('gives back a draft typed but never written', async () => {
    const record = new FakeRecord();
    record.markdown = 'written yesterday';
    record.updatedAt = T0;

    const first = session(record);
    await first.start();
    first.adopt('written yesterday and a bit more');
    await settle();
    // No write: the debounce has not fired.
    expect(record.writes).toHaveLength(0);

    const reloaded = session(record);
    await reloaded.start();
    const view = reloaded.getSnapshot();
    expect(view.text).toBe('written yesterday and a bit more');
    expect(view.save).toBe('dirty');
  });

  it('does not restore a draft typed against an older record', async () => {
    const record = new FakeRecord();
    record.markdown = 'one';
    record.updatedAt = T0;

    const tabA = session(record);
    await tabA.start();
    tabA.adopt('one, plus tab A words');
    await settle();

    // Tab B commits a newer note for the same day.
    record.markdown = 'two, from tab B';
    record.updatedAt = '2026-12-04T10:00:00.000Z';

    const reloaded = session(record);
    await reloaded.start();
    // The committed note wins; the stale draft was not deleted.
    expect(reloaded.getSnapshot().text).toBe('two, from tab B');
    expect(readDraft(DAY, ownTab())).toMatchObject({ status: 'found' });
  });

  it('clears only the draft its own tab wrote', async () => {
    const record = new FakeRecord();
    record.markdown = 'shared';
    record.updatedAt = T0;

    // Two tabs open on the same day, each with its own session.
    const tabA = new NoteSession({
      day: DAY,
      read: record.read,
      write: record.write,
      tab: 'tab-a',
    });
    const tabB = new NoteSession({
      day: DAY,
      read: record.read,
      write: record.write,
      tab: 'tab-b',
    });
    await tabA.start();
    await tabB.start();

    // Tab A types and leaves it unsent.
    tabA.adopt('tab A, still typing');
    await settle();

    // Tab B types and commits its own words.
    tabB.adopt('tab B words');
    tabB.flush();
    await settle();
    expect(record.markdown).toBe('tab B words');

    // Tab A's unsent words survived tab B's commit.
    const draft = readDraft(DAY, 'tab-a');
    expect(draft).toMatchObject({ status: 'found', draft: { text: 'tab A, still typing' } });
  });

  it('says so when the browser refuses to keep a draft', async () => {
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

    const record = new FakeRecord();
    const notes = session(record);
    await notes.start();
    notes.adopt('typed into a browser that keeps nothing');

    expect(notes.getSnapshot().draftKept).toBe(false);
  });
});

describe('the editor is usable from the first paint', () => {
  it('does not overwrite words typed before the read answered', async () => {
    const record = new FakeRecord();
    record.markdown = 'what the record holds';
    record.updatedAt = T0;

    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const notes = new NoteSession({
      day: DAY,
      read: async () => {
        await gate;
        return record.read();
      },
      write: record.write,
      debounceMs: SAVE_DEBOUNCE_MS,
    });

    const starting = notes.start();
    notes.adopt('typed while reading');
    release();
    await starting;

    const view = notes.getSnapshot();
    expect(view.load).toBe('ready');
    expect(view.text).toBe('typed while reading');
    expect(view.save).toBe('dirty');
  });
});

describe('a note that could not be read', () => {
  it('keeps the words typed meanwhile and writes them once the record answers', async () => {
    const record = new FakeRecord();
    record.readFail = new Error('the record is unreachable');
    const notes = session(record);
    await notes.start();

    expect(notes.getSnapshot().load).toBe('unread');
    expect(notes.getSnapshot().save).toBe('offline');

    notes.adopt('typed while the record was away');
    expect(notes.getSnapshot().text).toBe('typed while the record was away');

    // The record answers again, holding what the other tab left there.
    record.readFail = null;
    record.markdown = 'what the record holds';
    record.updatedAt = T0;
    await notes.refresh();

    const view = notes.getSnapshot();
    expect(view.load).toBe('ready');
    expect(view.text).toBe('typed while the record was away');
    expect(view.save).toBe('dirty');

    // The debounce that the refresh re-armed writes it.
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);
    await settle();
    expect(record.markdown).toBe('typed while the record was away');
  });
});

describe('a refresh that overlaps typing', () => {
  it('does not replace words typed while the re-read was in flight', async () => {
    const record = new FakeRecord();
    record.markdown = 'what the record holds';
    record.updatedAt = T0;
    const notes = session(record);
    await notes.start();

    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    record.read = async () => {
      await gate;
      return note({ markdown: 'what the record holds', updatedAt: T0, saved: true });
    };

    const refreshing = notes.refresh();
    notes.adopt('typed during the refresh');
    release();
    await refreshing;

    expect(notes.getSnapshot().text).toBe('typed during the refresh');
    expect(notes.getSnapshot().save).toBe('dirty');
  });
});

describe('another tab', () => {
  it('refreshes a clean note and leaves typing alone', async () => {
    const record = new FakeRecord();
    record.markdown = 'as committed';
    record.updatedAt = T0;
    const notes = session(record);
    await notes.start();

    record.markdown = 'committed in the other tab';
    record.updatedAt = '2026-12-04T11:00:00.000Z';
    await notes.refresh();
    expect(notes.getSnapshot().text).toBe('committed in the other tab');

    // With local edits, a refresh must not overwrite them.
    notes.adopt('my own words');
    const before = notes.getSnapshot().text;
    record.markdown = 'a third commit';
    record.updatedAt = '2026-12-04T12:00:00.000Z';
    await notes.refresh();
    expect(notes.getSnapshot().text).toBe(before);
    expect(notes.getSnapshot().text).toBe('my own words');
  });
});

/** The view is the one shape every surface reads. */
function readOnly(view: NoteSessionView): string {
  return `${view.load}/${view.save}/${view.text}`;
}

it('opens reading, saying nothing about a save yet', () => {
  const record = new FakeRecord();
  const notes = session(record);
  expect(readOnly(notes.getSnapshot())).toBe('loading/clean/');
});

describe('two tabs editing the same day', () => {
  it('refuses to overwrite a note committed elsewhere after this tab typed', async () => {
    const record = new FakeRecord();
    record.markdown = 'one';
    record.updatedAt = T0;
    const notes = session(record);
    await notes.start();

    // This tab types against the version it read, but has not saved yet.
    notes.adopt('my words, typed first');
    expect(notes.getSnapshot().save).toBe('dirty');

    // The other tab commits its own note for the same day.
    record.markdown = 'committed in the other tab';
    record.updatedAt = '2026-12-04T11:00:00.000Z';

    await notes.refresh();

    const view = notes.getSnapshot();
    expect(view.text).toBe('my words, typed first');
    expect(view.save).toBe('conflict');

    // Neither the debounce nor an explicit flush may overwrite the commit.
    notes.flush();
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS * 2);
    await settle();
    expect(record.writes).toHaveLength(0);
    expect(record.markdown).toBe('committed in the other tab');
    expect(notes.getSnapshot().save).toBe('conflict');
  });

  it('checks the base version again before a debounced write lands', async () => {
    const record = new FakeRecord();
    record.markdown = 'one';
    record.updatedAt = T0;
    const notes = session(record);
    await notes.start();

    notes.adopt('my words');
    // Another tab commits before this tab's debounce fires, and no refresh
    // reaches this tab in between.
    record.markdown = 'committed in the other tab';
    record.updatedAt = '2026-12-04T11:00:00.000Z';

    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);
    await settle();

    expect(record.writes).toHaveLength(0);
    expect(record.markdown).toBe('committed in the other tab');
    expect(notes.getSnapshot().text).toBe('my words');
    expect(notes.getSnapshot().save).toBe('conflict');
  });
});

describe('a title alongside the markdown body', () => {
  it('tracks title edits, writes both and reads clean only after the commit', async () => {
    let markdown = 'body';
    let title = 'Old title';
    let updatedAt: string | null = T0;
    const writes: { markdown: string; title: string | undefined }[] = [];
    const notes = new NoteSession({
      day: 'note-1',
      withTitle: true,
      tab: 't1',
      debounceMs: 500,
      read: async () =>
        note({ markdown, updatedAt, saved: updatedAt !== null, title }),
      write: async (nextMarkdown, nextTitle) => {
        writes.push({ markdown: nextMarkdown, title: nextTitle });
        markdown = nextMarkdown;
        title = nextTitle ?? '';
        updatedAt = '2026-12-04T09:01:00.000Z';
        return note({ markdown, updatedAt, saved: true, title });
      },
    });
    await notes.start();
    expect(notes.getSnapshot().title).toBe('Old title');
    expect(notes.getSnapshot().save).toBe('clean');

    notes.adoptTitle('New title');
    expect(notes.getSnapshot().save).toBe('dirty');
    notes.flush();
    await settle();

    expect(writes).toEqual([{ markdown: 'body', title: 'New title' }]);
    expect(notes.getSnapshot().title).toBe('New title');
    expect(notes.getSnapshot().save).toBe('clean');
  });
});
