import type { ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  StorageBanners,
  StoragePanel,
  WipeConfirmDialog,
  formatCheckTime,
  formatSpan,
  formatWhen,
  wipeAlertText,
} from './StoragePanel';
import { EMPTY_PREFERENCES } from './preferences';
import type { StorageEngine } from './useStorage';

/**
 * Static markup is the first paint, and this surface's whole promise is that it
 * says what is true before anything has been asked. These tests read the
 * sentences: both `persist()` answers, the age of the last export, the folder
 * that needs permission, the nudge that only appears where a folder is
 * impossible, the import preview, and the wipe that stays disabled until the
 * word is typed.
 */

function engine(overrides: Partial<StorageEngine> = {}): StorageEngine {
  return {
    preferencesWritable: true,
    facts: { eventCount: 132, lastSeq: 132, firstDay: '2026-11-02T08:00:00.000Z', lastDay: '2026-12-06T09:00:00.000Z' },
    factsState: 'ready',
    factsError: null,
    usageBytes: 2_400_000,
    quotaBytes: 40_000_000_000,
    persist: 'persisted',
    requestPersist: () => undefined,
    persistNote: null,
    persistChecks: 0,
    persistCheckedAt: null,
    preferences: EMPTY_PREFERENCES,
    daysSinceExport: null,
    lastExportLabel: 'never',
    lastBackupAt: null,
    lastBackupKind: null,
    autoBackupEnabled: true,
    setAutoBackupEnabled: () => undefined,
    backupMode: 'stack',
    setBackupMode: () => undefined,
    exportBusy: false,
    exportError: null,
    exportNote: null,
    runExport: () => undefined,
    importBusy: false,
    importStage: null,
    importError: null,
    importNote: null,
    importPreview: null,
    proposeImport: () => undefined,
    cancelImport: () => undefined,
    confirmImport: () => undefined,
    wipeTyped: '',
    setWipeTyped: () => undefined,
    wipeReady: false,
    wipeBusy: false,
    wipeError: null,
    wipe: () => undefined,
    folder: 'unsupported',
    folderName: null,
    chooseFolder: () => undefined,
    reauthorise: () => undefined,
    autoExportNote: null,
    nudge: false,
    nudgeDays: null,
    snooze: () => undefined,
    backupsKept: 14,
    supportsFolder: false,
    supportsPersist: true,
    ...overrides,
  };
}

type CalendarSnapshot = NonNullable<
  ComponentProps<typeof StoragePanel>['calendarSnapshot']
>;

function render(
  overrides: Partial<StorageEngine> = {},
  calendarSnapshot?: CalendarSnapshot,
): string {
  return renderToStaticMarkup(
    <StoragePanel
      storage={engine(overrides)}
      {...(calendarSnapshot === undefined ? {} : { calendarSnapshot })}
    />,
  );
}

describe('where the data is', () => {
  it('names the count, the span and the space as hairline rows', () => {
    const html = render();
    expect(html).toContain('132 events');
    expect(html).not.toContain('to seq 132');
    // The span is formatted for the reader's locale, so only the shape is
    // asserted here; `formatSpan` has its own test for the words.
    expect(html).toContain('2026 → ');
    expect(html).toContain('2.3 MB');
    expect(html).toContain('class="storage-facts"');
    expect(html).not.toContain('storage-facts-grid');
    expect(html).not.toContain('storage-stat');
    expect(html.match(/class="storage-fact-row"/g)).toHaveLength(3);
    expect(html).toContain('<dt>Events</dt>');
    expect(html).toContain('<dt>Span</dt>');
    expect(html).toContain('<dt>Used</dt>');
  });

  it('writes the reading, empty and unreadable states', () => {
    expect(render({ factsState: 'reading', facts: null })).toContain('Reading…');
    expect(
      render({
        facts: { eventCount: 0, lastSeq: 0, firstDay: null, lastDay: null },
      }),
    ).toContain('No events yet');
    const unreadable = render({
      factsState: 'unavailable',
      facts: null,
      factsError: 'the data worker did not answer',
    });
    expect(unreadable).toContain('Could not be read');
    expect(unreadable).toContain('the data worker did not answer');
  });

  it('uses singular grammar for one event and plural for more', () => {
    const one = render({
      facts: {
        eventCount: 1,
        lastSeq: 1,
        firstDay: '2026-12-01T08:00:00.000Z',
        lastDay: '2026-12-01T09:00:00.000Z',
      },
    });
    expect(one).toContain('1 event');
    expect(one).not.toContain('1 events');
    expect(one).not.toContain('0 events');

    const none = render({
      facts: { eventCount: 0, lastSeq: 0, firstDay: null, lastDay: null },
    });
    expect(none).toContain('No events yet');
    expect(none).not.toContain('0 events');
    expect(render()).toContain('132 events');
  });
});

describe('the persist() status', () => {
  it('says what a granted promise means and offers nothing to ask for', () => {
    const html = render({ persist: 'persisted' });
    expect(html).toContain('Protection');
    expect(html).toContain('>Protected</span>');
    expect(html).toContain('Protected from automatic browser cleanup');
    expect(html).toContain('data-persist="persisted"');
    expect(html).not.toContain('Request persistent storage');
  });

  it('says what best-effort means and offers the one-click request', () => {
    const html = render({ persist: 'best-effort' });
    expect(html).toContain('>Best-effort</span>');
    expect(html).toContain('May be cleared if disk space runs low');
    expect(html).toContain('Request persistent storage');
    expect(html).toContain('Browsers decide silently without a popup');
    expect(html).toContain('bookmarking this page usually enables protection');
  });

  it('does not offer a request the browser cannot answer', () => {
    const html = render({ persist: 'unsupported', supportsPersist: false });
    expect(html).toContain('>Unsupported</span>');
    expect(html).toContain('Browser cleanup protection is unsupported');
    expect(html).not.toContain('Request persistent storage');
  });

  it('answers a declined request with the note and keeps a way to check again', () => {
    const html = render({
      persist: 'best-effort',
      persistNote: 'The browser declined persistent storage right now.',
      persistChecks: 2,
      persistCheckedAt: '2026-12-06T09:00:01.000Z',
    });
    expect(html).toContain('The browser declined persistent storage right now.');
    expect(html).toContain('role="status"');
    expect(html).toContain('storage-persist-note');
    expect(html).toContain('Checked ');
    expect(html).toContain('(attempt 2)');
    expect(html).toContain('Re-check protection');
    expect(html).not.toContain('Request persistent storage');
    expect(html).not.toContain('Browsers decide silently');
  });

  it('offers the silent-decision explanation before the first click', () => {
    const html = render({ persist: 'best-effort', persistNote: null });
    expect(html).not.toContain('role="status"');
    expect(html).toContain('Request persistent storage');
    expect(html).toContain('Browsers decide silently without a popup — bookmarking this page usually enables protection. Export backups regularly.');
  });

  it('disables the action and says Checking while waiting for the browser', () => {
    const html = render({ persist: 'asking' });
    expect(html).toContain('>Checking…</span>');
    expect(html).toContain('Waiting for browser answer…');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Checking…<\/button>/);
    expect(html).not.toContain('Request persistent storage');
    expect(html).not.toContain('Re-check protection');
  });
});

describe('the calendar snapshot', () => {
  it('renders nothing when the shell does not provide one', () => {
    const html = render();
    expect(html).not.toContain('Calendar snapshot');
    expect(html).not.toContain('Export calendar');
  });

  it('exports the Day or Week that is loaded, with the one-way caption', () => {
    const day = render({}, { scope: 'day', canExport: true, onExport: () => undefined });
    expect(day).toContain('Calendar snapshot');
    expect(day).toContain('One-way snapshot for Google, Apple, or Outlook Calendar.');
    expect(day).toMatch(/<button[^>]*>Export Day \.ics<\/button>/);
    expect(day).not.toContain('Open Day or Week');

    const week = render(
      {},
      { scope: 'week', canExport: true, onExport: () => undefined },
    );
    expect(week).toMatch(/<button[^>]*>Export Week \.ics<\/button>/);
  });

  it('stays disabled with an explanation on Cadence or while the view loads', () => {
    const cadence = render(
      {},
      { scope: null, canExport: false, onExport: () => undefined },
    );
    expect(cadence).toMatch(
      /<button[^>]*disabled=""[^>]*>Export calendar \(\.ics\)<\/button>/,
    );
    expect(cadence).toContain('Open Day or Week to export that view as a calendar file.');

    const loading = render(
      {},
      { scope: 'day', canExport: false, onExport: () => undefined },
    );
    expect(loading).toMatch(/<button[^>]*disabled=""[^>]*>Export Day \.ics<\/button>/);
    expect(loading).toContain('The day or week is still loading.');
  });

  it('shows saved, cancelled and failed calendar snapshot statuses', () => {
    const exported = render(
      {},
      {
        scope: 'day',
        canExport: true,
        onExport: () => undefined,
        note: 'Saved ppd-day-2026-12-20.ics · 3 blocks',
      },
    );
    expect(exported).toContain('class="storage-note" role="status"');
    expect(exported).toContain('Saved ppd-day-2026-12-20.ics · 3 blocks');
    expect(
      render(
        {},
        {
          scope: 'day',
          canExport: true,
          onExport: () => undefined,
          note: 'Export cancelled.',
        },
      ),
    ).toContain('Export cancelled.');
    expect(
      render(
        {},
        {
          scope: 'day',
          canExport: true,
          onExport: () => undefined,
          note: 'Export failed: picker blocked',
        },
      ),
    ).toContain('Export failed: picker blocked');
  });
});

describe('the last export', () => {
  it('says never, then how long ago, and marks automatic backups', () => {
    expect(render({ lastExportLabel: 'never', daysSinceExport: null })).toContain(
      'Last backup: <strong>never</strong>',
    );
    const three = render({
      lastExportLabel: '3 days ago',
      daysSinceExport: 3,
      lastBackupAt: '2026-12-03T09:00:00.000Z',
      lastBackupKind: 'manual',
      preferences: { ...EMPTY_PREFERENCES, lastExportAt: '2026-12-03T09:00:00.000Z' },
    });
    expect(three).toContain('Last backup: <strong>3 days ago</strong>');
    expect(three).toContain('Export now');
    expect(
      render({
        lastExportLabel: 'today (auto)',
        lastBackupAt: '2026-12-06T09:00:00.000Z',
        lastBackupKind: 'auto',
      }),
    ).toContain('Last backup: <strong>today (auto)</strong>');
  });

  it('styles Export now as the warm-amber primary action', () => {
    const html = render();
    expect(html).toMatch(
      /<button[^>]*class="storage-action storage-action-primary"[^>]*>Export now<\/button>/,
    );
    const nudge = render({ nudge: true, supportsFolder: false, daysSinceExport: 20 });
    expect(nudge).toMatch(
      /<button[^>]*class="storage-action storage-action-primary"[^>]*>Export now<\/button>/,
    );
  });

  it('reports what was written, a cancel, and a failure as a failure', () => {
    expect(
      render({ exportNote: 'backup-2026-12-06.zip · 132 events · 3 files · 24.1 KB · verified' }),
    ).toContain('verified');
    expect(render({ exportNote: 'Export cancelled.' })).toContain(
      'class="storage-note" role="status">Export cancelled.',
    );
    expect(render({ exportError: 'state.sqlite does not match' })).toContain(
      'Export failed',
    );
  });
});

describe('the backup folder, where there is one', () => {
  it('offers to choose a folder and says what it will do', () => {
    const html = render({ supportsFolder: true, folder: 'none' });
    expect(html).toContain('Choose backup folder');
    expect(html).toContain('Saves <code>backup-YYYY-MM-DD.zip</code>');
    expect(html).toContain('keeps the last 14');
    expect(html).toContain('role="switch"');
    expect(html).toContain('Auto-backup');
    expect(html).toContain('Keep daily history (14)');
    expect(html).toContain('Overwrite single file');
  });

  it('shows overwrite mode, disabled auto-backup and the latest filename', () => {
    const overwrite = render({
      supportsFolder: true,
      folder: 'granted',
      folderName: 'Backups',
      autoBackupEnabled: false,
      backupMode: 'overwrite',
    });
    expect(overwrite).toContain('Automatic backup is turned off.');
    expect(overwrite).toContain('Saves <code>backup-latest.zip</code>');
    expect(overwrite).not.toContain('keeps the last 14');
  });

  it('offers one click to re-authorise a forgotten permission', () => {
    const html = render({
      supportsFolder: true,
      folder: 'needs-permission',
      folderName: 'Backups',
    });
    expect(html).toContain('Permission is needed');
    expect(html).toContain('Re-authorise backup folder');
    expect(html).toContain('<strong>Backups</strong>');
  });

  it('shows the automatic export it just wrote', () => {
    expect(
      render({
        supportsFolder: true,
        folder: 'granted',
        folderName: 'Backups',
        autoExportNote: 'Auto-exported backup-2026-12-06.zip · keeping the last 14',
      }),
    ).toContain('Auto-exported backup-2026-12-06.zip');
  });
});

describe('elsewhere, the nudge', () => {
  it('appears only where a folder is impossible', () => {
    expect(render({ nudge: true, supportsFolder: false, daysSinceExport: 20 })).toContain(
      'Not for two weeks',
    );
    expect(render({ nudge: false })).not.toContain('Not for two weeks');
    expect(render({ nudge: true, supportsFolder: true, folder: 'none' })).not.toContain(
      'Not for two weeks',
    );
  });

  it('counts the days it has actually been, not a never-exported zero', () => {
    const html = render({
      nudge: true,
      supportsFolder: false,
      daysSinceExport: null,
      nudgeDays: 16,
    });
    expect(html).toContain('It has been 16 days since your last backup.');
    expect(html).not.toContain('0+ days');
  });
});

describe('import', () => {
  it('shows the incoming counts beside the current ones before anything is replaced', () => {
    const html = render({
      importPreview: {
        filename: 'backup-2026-12-01.zip',
        eventCount: 41,
        lastSeq: 41,
        exportedAt: '2026-12-01T18:00:00.000Z',
        firstTs: '2026-11-02T08:00:00.000Z',
        lastTs: '2026-12-01T17:00:00.000Z',
      },
    });
    expect(html).toContain('<strong>41 events</strong>');
    expect(html).not.toContain('to seq 41');
    expect(html).toContain('<strong>132 events</strong>');
    expect(html).toContain('Replace everything · 41 events');
    expect(html).toContain('backup-2026-12-01.zip');
  });

  it('uses singular grammar for a one-event archive', () => {
    const html = render({
      importPreview: {
        filename: 'backup-2026-12-01.zip',
        eventCount: 1,
        lastSeq: 1,
        exportedAt: '2026-12-01T18:00:00.000Z',
        firstTs: '2026-12-01T17:00:00.000Z',
        lastTs: '2026-12-01T17:00:00.000Z',
      },
    });
    expect(html).toContain('<strong>1 event</strong>');
    expect(html).toContain('Replace everything · 1 event</button>');
    expect(html).not.toContain('1 events');
  });

  it('reports a refusal and says the record was not replaced', () => {
    const html = render({
      importError: '"state.sqlite" does not match the hash. Nothing was replaced.',
    });
    expect(html).toContain('Import refused');
    expect(html).toContain('Nothing was replaced');
  });

  it('is busy while it reads, and cannot be confirmed twice', () => {
    const preview = {
      filename: 'backup-2026-12-01.zip',
      eventCount: 41,
      lastSeq: 41,
      exportedAt: '2026-12-01T18:00:00.000Z',
      firstTs: '2026-11-02T08:00:00.000Z',
      lastTs: '2026-12-01T17:00:00.000Z',
    };
    const reading = render({
      importBusy: true,
      importStage: 'reading',
      importPreview: preview,
    });
    expect(reading).toContain('Checking backup archive');
    expect(reading).toMatch(
      /<button[^>]*disabled=""[^>]*>Replace everything · 41 events<\/button>/,
    );
    // The preview is the focus target that replaces the file input once the
    // archive has been read; it must accept programmatic focus.
    expect(reading).toContain('class="storage-preview" tabindex="-1"');

    // During the swap the copy must say what is happening, and Cancel must not
    // offer to stop something the page can no longer stop.
    const replacing = render({
      importBusy: true,
      importStage: 'replacing',
      importPreview: preview,
    });
    expect(replacing).toContain('Replacing local data');
    expect(replacing).toMatch(/<button[^>]*disabled=""[^>]*>Cancel<\/button>/);
    expect(replacing).toMatch(/<input[^>]*type="file"[^>]*disabled=""/);
  });
});

describe('the wipe', () => {
  it('keeps the button disabled until the word is typed', () => {
    const cold = render();
    expect(cold).toContain('Type <code>wipe</code> to confirm');
    expect(cold).toContain('aria-describedby="storage-wipe-hint"');
    expect(cold).toMatch(/<button[^>]*disabled=""[^>]*>Wipe all local data<\/button>/);
  });

  it('arms once the word matches, and offers an export first', () => {
    const armed = render({ wipeTyped: 'wipe', wipeReady: true });
    expect(armed).toContain('Export first');
    expect(armed).toMatch(/<button[^>]*>Wipe all local data<\/button>/);
    expect(armed).not.toMatch(/<button[^>]*disabled=""[^>]*>Wipe all local data<\/button>/);
  });

  it('shows the typed value it was given', () => {
    expect(render({ wipeTyped: 'wipe' })).toContain('value="wipe"');
  });

  it('opens a confirmation dialog that names the count and starts focus on Cancel', () => {
    const html = renderToStaticMarkup(
      <WipeConfirmDialog
        open
        onOpenChange={() => undefined}
        storage={engine({ wipeTyped: 'wipe', wipeReady: true })}
      />,
    );
    expect(html).toContain('Delete all local data?');
    expect(html).toContain('Permanently deletes 132 events');
    expect(html).toContain('id="storage-wipe-cancel"');
    expect(html).toContain('Cancel');
    expect(html).toContain('Delete everything permanently');
    expect(html).not.toContain('window.confirm');
  });

  it('says all local data when the count is unknown, and shows busy and failure states', () => {
    const unknown = renderToStaticMarkup(
      <WipeConfirmDialog
        open
        onOpenChange={() => undefined}
        storage={engine({ facts: null, factsState: 'unavailable' })}
      />,
    );
    expect(unknown).toContain('all local data stored in this browser');

    const busy = renderToStaticMarkup(
      <WipeConfirmDialog
        open
        onOpenChange={() => undefined}
        storage={engine({ wipeBusy: true, wipeReady: true })}
      />,
    );
    expect(busy).toMatch(/<button[^>]*disabled=""[^>]*>Cancel<\/button>/);
    expect(busy).toMatch(/<button[^>]*disabled=""[^>]*>Wiping…<\/button>/);

    const failed = renderToStaticMarkup(
      <WipeConfirmDialog
        open
        onOpenChange={() => undefined}
        storage={engine({ wipeError: 'database locked', wipeReady: true })}
      />,
    );
    expect(failed).toContain('Wipe failed: database locked');
  });

  it('offers two explicit Cancel-first modes when Sync is paired (default: unlink local only)', () => {
    const noop = async () => undefined;
    const defaultHtml = renderToStaticMarkup(
      <WipeConfirmDialog
        open
        onOpenChange={() => undefined}
        storage={engine({ wipeTyped: 'wipe', wipeReady: true })}
        syncWipe={{
          paired: true,
          onUnlink: noop,
          onDeleteRemoteAndUnlink: noop,
        }}
      />,
    );
    expect(defaultHtml).toContain('Unlink or wipe synced data?');
    expect(defaultHtml).toContain('id="storage-wipe-cancel"');
    expect(defaultHtml).toContain('Unlink this device &amp; wipe local data');
    expect(defaultHtml).toContain('Wipe synced copy &amp; all devices');
    expect(defaultHtml).toMatch(/checked=""[^>]*value="unlink-local"|value="unlink-local"[^>]*checked=""/);
    expect(defaultHtml).toContain('Unlink &amp; wipe');
    expect(defaultHtml).not.toContain('id="storage-remote-wipe-confirm"');

    // Selecting remote wipe requires typing `wipe` inside the dialog.
    const remoteHtml = renderToStaticMarkup(
      <WipeConfirmDialog
        open
        onOpenChange={() => undefined}
        storage={engine({ wipeTyped: 'wipe', wipeReady: true })}
        defaultMode="wipe-all"
        syncWipe={{
          paired: true,
          onUnlink: noop,
          onDeleteRemoteAndUnlink: noop,
        }}
      />,
    );
    expect(remoteHtml).toMatch(/checked=""[^>]*value="wipe-all"|value="wipe-all"[^>]*checked=""/);
    expect(remoteHtml).toContain('id="storage-remote-wipe-confirm"');
    expect(remoteHtml).toMatch(
      /<button[^>]*disabled=""[^>]*>Wipe everywhere<\/button>/,
    );
  });

  it('updates the Storage lede copy honestly when Sync is paired', () => {
    const noop = async () => undefined;
    const html = renderToStaticMarkup(
      <StoragePanel
        storage={engine()}
        syncWipe={{ paired: true, onUnlink: noop, onDeleteRemoteAndUnlink: noop }}
      />,
    );
    expect(html).toContain('backed up end-to-end encrypted via Sync');
    expect(html).not.toContain('no account, server, or cloud sync');
  });

  it('reports honest partial-failure alerts when remote delete or unlink succeeds and local wipe fails', () => {
    expect(wipeAlertText('network down', null, null)).toBe('network down Nothing was wiped.');
    expect(wipeAlertText(null, 'IndexedDB locked', null)).toBe('Wipe failed: IndexedDB locked');
    expect(wipeAlertText(null, 'IndexedDB locked', 'remote')).toBe(
      'Remote mailbox deleted; local data remains (IndexedDB locked).',
    );
    expect(wipeAlertText(null, 'IndexedDB locked', 'unlink')).toBe(
      'Device unlinked; local data remains (IndexedDB locked).',
    );
    expect(wipeAlertText(null, null, 'remote')).toBeNull();
  });
});

describe('the sentences the panel formats', () => {
  it('reads a span as one day, or as a range, or says there is nothing', () => {
    expect(formatSpan(null, null)).toBe('no events yet');
    expect(formatSpan('2026-12-06T09:00:00.000Z', '2026-12-06T18:00:00.000Z')).not.toContain('→');
    expect(formatSpan('2026-11-02T08:00:00.000Z', '2026-12-06T09:00:00.000Z')).toContain('→');
    expect(formatSpan('not a date', 'rubbish')).toBe('unreadable dates');
  });

  it('formats a timestamp to the minute, and nothing from nothing', () => {
    expect(formatWhen(null)).toBeNull();
    expect(formatWhen('not a date')).toBeNull();
    const formatted = formatWhen('2026-12-06T09:30:00.000Z');
    expect(formatted).not.toBeNull();
    expect(String(formatted)).toMatch(/2026/);
  });

  it('formats a check time to the second, and nothing from nothing', () => {
    expect(formatCheckTime(null)).toBeNull();
    expect(formatCheckTime('not a date')).toBeNull();
    const formatted = formatCheckTime('2026-12-06T09:30:15.000Z');
    expect(formatted).not.toBeNull();
    expect(String(formatted)).toMatch(/\d{2}:\d{2}:\d{2}/);
  });
});

describe('the shell banners', () => {
  it('asks for the folder permission again, with one button', () => {
    const html = renderToStaticMarkup(
      <StorageBanners storage={engine({ supportsFolder: true, folder: 'needs-permission', folderName: 'Backups' })} />,
    );
    expect(html).toContain('storage-banner');
    expect(html).toContain('has forgotten permission for “Backups”');
    expect(html).toContain('Re-authorise backup folder');
    // A live region must not contain the buttons it announces; the status is
    // the sentence, and the actions sit beside it.
    expect(html).toContain('<span class="storage-banner-text" role="status">');
    expect(html).not.toContain('<div class="storage-banner" role="status">');
  });

  it('says nothing while the folder works', () => {
    const html = renderToStaticMarkup(
      <StorageBanners storage={engine({ supportsFolder: true, folder: 'granted', folderName: 'Backups' })} />,
    );
    expect(html).toBe('');
  });

  it('nudges where a folder is impossible, and can be put away', () => {
    const html = renderToStaticMarkup(
      <StorageBanners storage={engine({ nudge: true, lastExportLabel: '20 days ago', daysSinceExport: 20 })} />,
    );
    expect(html).toContain('Last export 20 days ago');
    expect(html).toContain('Export now');
    expect(html).toContain('Not for two weeks');
  });

  it('says nothing when no nudge is due', () => {
    expect(renderToStaticMarkup(<StorageBanners storage={engine()} />)).toBe('');
  });

  it('wraps the archive file field hint inside .storage-file-field beside the drop card', () => {
    const html = render();
    expect(html).toMatch(
      /<div class="storage-file-field">[\s\S]*<label class="storage-file-drop">[\s\S]*Choose verified \.zip backup[\s\S]*Drop a \.zip archive here or click to browse[\s\S]*<input id="storage-archive-file"[^>]*accept="\.zip,application\/zip"[^>]*class="storage-file-input"[\s\S]*<\/label>[\s\S]*<p class="keyboard-hint" id="storage-file-keys">[\s\S]*<\/div>/,
    );
  });

  it('names the selected archive on the drop card when a preview is present', () => {
    const html = render({
      importPreview: {
        filename: 'backup-2026-12-01.zip',
        eventCount: 41,
        lastSeq: 41,
        exportedAt: '2026-12-01T18:00:00.000Z',
        firstTs: '2026-11-02T08:00:00.000Z',
        lastTs: '2026-12-01T17:00:00.000Z',
      },
    });
    expect(html).toContain('storage-file-drop-title');
    expect(html).toContain('backup-2026-12-01.zip');
    expect(html).toContain('Click to choose a different archive');
  });

  it('says Estimate unavailable instead of 0 B when events exist and estimate is zero', () => {
    const html = render({
      usageBytes: 0,
      quotaBytes: null,
      facts: { eventCount: 4, firstDay: '2026-12-01', lastDay: '2026-12-06', lastSeq: 4 },
    });
    expect(html).toContain('Estimate unavailable');
    expect(html).not.toContain('0 B');
  });
});
