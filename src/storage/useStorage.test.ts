import { describe, expect, it } from 'vitest';
import { EMPTY_PREFERENCES, recordAutoExport } from './preferences';
import {
  afterRecordReplaced,
  autoExportDue,
  exportOutcomeNote,
  folderAfterCancel,
  folderChoiceOutcome,
  importOutcomeAfterAbort,
  isAbortFailure,
  EMPTY_PERSIST_FEEDBACK,
  PERSIST_DECLINED_NOTE,
  persistFailureAfter,
  persistFeedbackAfter,
  persistNoteAfter,
  watchForReload,
  writePreferences,
} from './useStorage';
import type { EventRow } from '../../core/events';

/**
 * The daily backup's due rule, without a browser: once per local day, and then
 * only on a sealed day or after a day has passed. A page opens for seconds at a
 * time, so this is the only moment the rule can be observed.
 */

const NOW = new Date(2026, 11, 6, 9, 0, 0);

describe('when the automatic export runs', () => {
  it('runs the first time, when nothing was ever written', () => {
    expect(autoExportDue(EMPTY_PREFERENCES, NOW, false)).toBe(true);
  });

  it('never runs twice on the same local day', () => {
    const done = recordAutoExport(EMPTY_PREFERENCES, new Date(2026, 11, 6, 8, 0));
    expect(autoExportDue(done, NOW, true)).toBe(false);
    expect(autoExportDue(done, new Date(2026, 11, 6, 23, 59), true)).toBe(false);
  });

  it('waits for a sealed day when the last run was minutes before midnight', () => {
    const done = recordAutoExport(EMPTY_PREFERENCES, new Date(2026, 11, 5, 23, 50));
    const justAfterMidnight = new Date(2026, 11, 6, 0, 10);
    expect(autoExportDue(done, justAfterMidnight, false)).toBe(false);
    expect(autoExportDue(done, justAfterMidnight, true)).toBe(true);
  });

  it('runs once a day has passed, sealed or not', () => {
    const done = recordAutoExport(EMPTY_PREFERENCES, new Date(2026, 11, 4, 9, 0));
    expect(autoExportDue(done, NOW, false)).toBe(true);
  });

  it('treats an unreadable timestamp as due rather than as done', () => {
    const broken = { ...EMPTY_PREFERENCES, lastAutoExportAt: 'rubbish' };
    expect(autoExportDue(broken, NOW, false)).toBe(true);
  });

  it('does not run when automatic backup is turned off', () => {
    const off = { ...EMPTY_PREFERENCES, autoBackupEnabled: false };
    expect(autoExportDue(off, NOW, true)).toBe(false);
    expect(autoExportDue({ ...off, autoBackupEnabled: true }, NOW, true)).toBe(true);
  });
});

describe('a cancelled folder picker', () => {
  it('leaves a granted folder granted', () => {
    // Cancelling says nothing about the permission that was already granted.
    expect(folderAfterCancel('granted', true)).toBe('granted');
    expect(folderAfterCancel('granted', false)).toBe('granted');
  });

  it('restores the state the panel was in before it asked', () => {
    expect(folderAfterCancel('none', false)).toBe('none');
    expect(folderAfterCancel('needs-permission', true)).toBe('needs-permission');
    expect(folderAfterCancel('denied', true)).toBe('denied');
  });

  it('agrees with what the handle says when the ask interrupted a state', () => {
    expect(folderAfterCancel('asking', true)).toBe('needs-permission');
    expect(folderAfterCancel('asking', false)).toBe('none');
  });

  it('keeps an unremembered folder granted for this session', () => {
    // folder.ts promises a handle this browser cannot commit to IndexedDB
    // is still usable for the session. The choice must therefore be granted
    // and kept, while saying plainly that it was not remembered and not
    // persisting the folder name as if a later visit would find the handle.
    const outcome = folderChoiceOutcome(false);
    expect(outcome.folder).toBe('granted');
    expect(outcome.keepHandleForSession).toBe(true);
    expect(outcome.persistName).toBe(false);
    expect(outcome.note).toContain('could not remember the folder');
  });

  it('persists a remembered folder without the session-only note', () => {
    const outcome = folderChoiceOutcome(true);
    expect(outcome.folder).toBe('granted');
    expect(outcome.keepHandleForSession).toBe(true);
    expect(outcome.persistName).toBe(true);
    expect(outcome.note).toBeNull();
  });
});

describe('an explicit persist() request', () => {
  it('leaves no note when the browser grants persistent storage', () => {
    expect(persistNoteAfter(true)).toBeNull();
  });

  it('explains a declined request instead of flipping back silently', () => {
    expect(persistNoteAfter(false)).toBe(PERSIST_DECLINED_NOTE);
    expect(PERSIST_DECLINED_NOTE).toContain('declined persistent storage');
    expect(PERSIST_DECLINED_NOTE).toContain('Export backups regularly');
  });

  it('counts and timestamps every settled declined attempt', () => {
    const firstAt = new Date(2026, 11, 6, 9, 0, 1);
    const secondAt = new Date(2026, 11, 6, 9, 0, 2);
    const first = persistFeedbackAfter(false, EMPTY_PERSIST_FEEDBACK, firstAt);
    expect(first.persistNote).toBe(PERSIST_DECLINED_NOTE);
    expect(first.persistChecks).toBe(1);
    expect(first.persistCheckedAt).toBe(firstAt.toISOString());

    const second = persistFeedbackAfter(false, first, secondAt);
    expect(second.persistNote).toBe(PERSIST_DECLINED_NOTE);
    expect(second.persistChecks).toBe(2);
    expect(second.persistCheckedAt).toBe(secondAt.toISOString());
  });

  it('clears the note and counters once the browser grants persistent storage', () => {
    const declined = persistFeedbackAfter(
      false,
      EMPTY_PERSIST_FEEDBACK,
      new Date(2026, 11, 6, 9, 0, 1),
    );
    expect(
      persistFeedbackAfter(true, declined, new Date(2026, 11, 6, 9, 0, 2)),
    ).toEqual(EMPTY_PERSIST_FEEDBACK);
  });

  it('stamps a rejected request as a settled attempt without keeping a note', () => {
    const declined = persistFeedbackAfter(
      false,
      EMPTY_PERSIST_FEEDBACK,
      new Date(2026, 11, 6, 9, 0, 1),
    );
    const rejectedAt = new Date(2026, 11, 6, 9, 0, 2);
    const rejected = persistFailureAfter(declined, rejectedAt);
    expect(rejected.persistNote).toBeNull();
    expect(rejected.persistChecks).toBe(2);
    expect(rejected.persistCheckedAt).toBe(rejectedAt.toISOString());
  });
});

describe('another tab replacing the record', () => {
  it('reloads at once when the channel says so, with no delay window', () => {
    const channels: Array<{ onmessage: ((event: MessageEvent) => void) | null; closed: boolean }> = [];
    class FakeChannel {
      onmessage: ((event: MessageEvent) => void) | null = null;
      closed = false;
      constructor(_name: string) {
        channels.push(this);
      }
      postMessage() {
        // The sender never receives its own message.
      }
      close() {
        this.closed = true;
      }
    }
    const reload = { called: 0 };
    const previous = globalThis.BroadcastChannel;
    const previousLocation = globalThis.location;
    (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel = FakeChannel;
    (globalThis as { location?: unknown }).location = {
      reload: () => {
        reload.called += 1;
      },
    };
    try {
      const stop = watchForReload();
      expect(channels).toHaveLength(1);
      // Synchronously: another tab must not be able to write against the
      // replaced record while this one waits out a delay.
      channels[0]!.onmessage?.({} as MessageEvent);
      expect(reload.called).toBe(1);
      stop();
      expect(channels[0]!.closed).toBe(true);
    } finally {
      (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel = previous;
      (globalThis as { location?: unknown }).location = previousLocation;
    }
  });
});

describe('the Export now sentence', () => {
  const summary = {
    filename: 'backup-2026-12-06.zip',
    bytes: 2048,
    files: 3,
    eventCount: 2,
    lastSeq: 2,
    exportedAt: NOW.toISOString(),
  };

  it('says saved, sent to downloads, or cancelled honestly', () => {
    expect(exportOutcomeNote('saved', summary)).toBe(
      'Saved backup-2026-12-06.zip · 2 events · 3 files · 2.0 KB · verified',
    );
    expect(exportOutcomeNote('handed-off', summary)).toBe(
      'Sent backup-2026-12-06.zip to browser downloads · 2 events · 3 files · 2.0 KB · verified',
    );
    expect(exportOutcomeNote(null)).toBe('Export cancelled.');
  });
});

describe('a preference write', () => {
  it('is claimed only when setItem returned', () => {
    const refused = {
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    } as unknown as Storage;
    expect(writePreferences(refused, EMPTY_PREFERENCES)).toBe(false);

    const written: string[] = [];
    const accepted = {
      setItem: (_key: string, value: string) => {
        written.push(value);
      },
    } as unknown as Storage;
    expect(writePreferences(accepted, EMPTY_PREFERENCES)).toBe(true);
    expect(written).toHaveLength(1);

    // No storage at all is a refusal, not a silent success.
    expect(writePreferences(null, EMPTY_PREFERENCES)).toBe(false);
  });
});

describe('an import whose answer was lost', () => {
  const archiveRow: EventRow = {
    seq: 1,
    id: '018f0000-0000-7000-8000-000000000001',
    ts: '2026-12-04T09:00:00.000Z',
    kind: 'block.created',
    payload: '{"dayKey":"2026-12-04"}',
    schema: 1,
  };
  const previousRow: EventRow = { ...archiveRow, id: '018f0000-0000-7000-8000-000000000009', kind: 'note.written' };

  it('recognises the abort a timed-out write answers with', () => {
    expect(isAbortFailure(new DOMException('timed out', 'TimeoutError'))).toBe(true);
    expect(isAbortFailure(new DOMException('aborted', 'AbortError'))).toBe(true);
    expect(isAbortFailure(new Error('state.sqlite does not match'))).toBe(false);
    expect(isAbortFailure(null)).toBe(false);
  });

  it('re-reads and reports replaced when the archive landed before the abort', async () => {
    // Abort-after-commit: the worker committed the swap, then the answer was
    // lost (the old 800 ms read deadline on importArchive). The panel must
    // discover this by re-reading, not claim "Nothing was replaced."
    await expect(
      importOutcomeAfterAbort([archiveRow], async () => [{ ...archiveRow }]),
    ).resolves.toBe('replaced');
  });

  it('reports unchanged only when the re-read still shows the previous record', async () => {
    await expect(
      importOutcomeAfterAbort([archiveRow], async () => [{ ...previousRow }]),
    ).resolves.toBe('unchanged');
  });

  it('reports unknown, never unchanged, when the re-read itself fails', async () => {
    await expect(
      importOutcomeAfterAbort([archiveRow], async () => {
        throw new Error('data worker unavailable');
      }),
    ).resolves.toBe('unknown');
  });
});

describe('after the record is replaced', () => {
  it('clears the snapshots before it tells the other tabs and reloads this one', () => {
    // The order is the fix: a snapshot left in place would be rendered — and
    // re-cached — against the replaced record until the new worker answers.
    const order: string[] = [];
    afterRecordReplaced(
      () => order.push('clear'),
      () => order.push('announce'),
      () => order.push('reload'),
    );
    expect(order).toEqual(['clear', 'announce', 'reload']);
  });
});
