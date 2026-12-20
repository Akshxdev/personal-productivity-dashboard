import { describe, expect, it } from 'vitest';
import {
  autoExportedToday,
  backupsToDelete,
  BACKUPS_KEPT,
  daysSince,
  EMPTY_PREFERENCES,
  lastBackupInfo,
  nudgeDue,
  parsePreferences,
  recordAutoExport,
  recordExport,
  serializePreferences,
  setAutoBackupEnabled,
  setBackupFolder,
  setBackupMode,
  snoozeNudge,
} from './preferences';

/**
 * Device state, not the record: these tests pin the two rules the surface
 * promises — when the nudge is allowed to speak, and that an import can never
 * overwrite the memory of the last export.
 */

const NOW = new Date(2026, 11, 6, 9, 0, 0);
const DAY = 24 * 60 * 60 * 1000;

describe('reading preferences', () => {
  it('reads an empty or missing value as nothing known', () => {
    expect(parsePreferences(null)).toEqual(EMPTY_PREFERENCES);
    expect(parsePreferences('')).toEqual(EMPTY_PREFERENCES);
    expect(parsePreferences('{ not json')).toEqual(EMPTY_PREFERENCES);
    expect(parsePreferences('[]')).toEqual(EMPTY_PREFERENCES);
    expect(parsePreferences('"a string"')).toEqual(EMPTY_PREFERENCES);
  });

  it('keeps the fields it can read and drops the ones it cannot', () => {
    const stored = JSON.stringify({
      lastExportAt: '2026-12-04T09:00:00.000Z',
      nudgeSnoozedUntil: 'not a date',
      backupFolderName: 'Backups',
      firstSeenAt: 12,
    });
    expect(parsePreferences(stored)).toEqual({
      lastExportAt: '2026-12-04T09:00:00.000Z',
      firstSeenAt: null,
      lastAutoExportAt: null,
      backupFolderName: 'Backups',
      nudgeSnoozedUntil: null,
      autoBackupEnabled: true,
      backupMode: 'stack',
    });
  });

  it('defaults auto-backup on and stack mode for older or malformed values', () => {
    expect(EMPTY_PREFERENCES.autoBackupEnabled).toBe(true);
    expect(EMPTY_PREFERENCES.backupMode).toBe('stack');
    expect(
      parsePreferences(
        JSON.stringify({
          autoBackupEnabled: 'no',
          backupMode: 'somewhere-else',
        }),
      ),
    ).toMatchObject({ autoBackupEnabled: true, backupMode: 'stack' });
    expect(
      parsePreferences(
        JSON.stringify({ autoBackupEnabled: false, backupMode: 'overwrite' }),
      ),
    ).toMatchObject({ autoBackupEnabled: false, backupMode: 'overwrite' });
  });

  it('round-trips through the one key', () => {
    const preferences = recordExport(EMPTY_PREFERENCES, NOW);
    expect(parsePreferences(serializePreferences(preferences))).toEqual(preferences);
  });
});

describe('the last export', () => {
  it('counts whole days, and never counts backwards', () => {
    expect(daysSince(null, NOW)).toBeNull();
    expect(daysSince('nonsense', NOW)).toBeNull();
    expect(daysSince(NOW.toISOString(), NOW)).toBe(0);
    expect(daysSince(new Date(NOW.getTime() - 3 * DAY).toISOString(), NOW)).toBe(3);
    expect(daysSince(new Date(NOW.getTime() + 5 * DAY).toISOString(), NOW)).toBe(0);
  });

  it('records the instant of the export and starts the nudge clock over', () => {
    const snoozed = snoozeNudge(EMPTY_PREFERENCES, NOW);
    expect(snoozed.nudgeSnoozedUntil).not.toBeNull();

    const exported = recordExport(snoozed, NOW);
    expect(exported.lastExportAt).toBe(NOW.toISOString());
    expect(exported.nudgeSnoozedUntil).toBeNull();
  });

  it('records the folder by name and an automatic export by time', () => {
    const withFolder = setBackupFolder(EMPTY_PREFERENCES, 'Backups');
    expect(withFolder.backupFolderName).toBe('Backups');
    expect(setBackupFolder(withFolder, null).backupFolderName).toBeNull();

    const automatic = recordAutoExport(EMPTY_PREFERENCES, NOW);
    expect(automatic.lastAutoExportAt).toBe(NOW.toISOString());
    expect(automatic.lastExportAt).toBeNull();
  });

  it('knows whether the automatic export already ran today', () => {
    const automatic = recordAutoExport(EMPTY_PREFERENCES, NOW);
    expect(autoExportedToday(automatic, new Date(2026, 11, 6, 23, 59))).toBe(true);
    expect(autoExportedToday(automatic, new Date(2026, 11, 7, 0, 1))).toBe(false);
    expect(autoExportedToday(EMPTY_PREFERENCES, NOW)).toBe(false);
    expect(autoExportedToday({ ...automatic, lastAutoExportAt: 'rubbish' }, NOW)).toBe(false);
  });

  it('reports the newer backup and whether it was manual or automatic', () => {
    const manual = recordExport(EMPTY_PREFERENCES, new Date(2026, 11, 1, 8, 0));
    expect(lastBackupInfo(manual, NOW)).toEqual({
      at: manual.lastExportAt,
      kind: 'manual',
    });

    const automatic = recordAutoExport(manual, NOW);
    expect(lastBackupInfo(automatic, NOW)).toEqual({
      at: automatic.lastAutoExportAt,
      kind: 'auto',
    });

    const olderAuto = recordAutoExport(
      recordExport(EMPTY_PREFERENCES, NOW),
      new Date(2026, 11, 1, 8, 0),
    );
    expect(lastBackupInfo(olderAuto, NOW).kind).toBe('manual');
    expect(lastBackupInfo(EMPTY_PREFERENCES, NOW)).toEqual({ at: null, kind: null });
  });

  it('toggles auto-backup and the backup mode without touching other fields', () => {
    const off = setAutoBackupEnabled(EMPTY_PREFERENCES, false);
    expect(off.autoBackupEnabled).toBe(false);
    const overwrite = setBackupMode(off, 'overwrite');
    expect(overwrite.backupMode).toBe('overwrite');
    expect(overwrite.autoBackupEnabled).toBe(false);
    expect(setAutoBackupEnabled(overwrite, true).autoBackupEnabled).toBe(true);
  });
});

describe('the nudge', () => {
  it('waits fourteen days after the last export', () => {
    const fresh = recordExport(EMPTY_PREFERENCES, NOW);
    expect(nudgeDue(fresh, new Date(NOW.getTime() + 13 * DAY))).toBe(false);
    expect(nudgeDue(fresh, new Date(NOW.getTime() + 14 * DAY))).toBe(true);
  });

  it('counts from the first run when nothing was ever exported', () => {
    const firstRun = { ...EMPTY_PREFERENCES, firstSeenAt: NOW.toISOString() };
    expect(nudgeDue(firstRun, new Date(NOW.getTime() + 13 * DAY))).toBe(false);
    expect(nudgeDue(firstRun, new Date(NOW.getTime() + 15 * DAY))).toBe(true);
    expect(nudgeDue(EMPTY_PREFERENCES, NOW)).toBe(false);
  });

  it('stays away while it is snoozed, and comes back after two weeks', () => {
    const seen = { ...EMPTY_PREFERENCES, firstSeenAt: NOW.toISOString() };
    const snoozed = snoozeNudge(seen, new Date(NOW.getTime() + 20 * DAY));
    expect(nudgeDue(snoozed, new Date(NOW.getTime() + 21 * DAY))).toBe(false);
    expect(nudgeDue(snoozed, new Date(NOW.getTime() + 34 * DAY))).toBe(true);
    expect(nudgeDue({ ...snoozed, nudgeSnoozedUntil: 'bad' }, NOW)).toBe(false);
  });
});

describe('pruning the backup folder', () => {
  it('keeps the newest fourteen and deletes the rest, oldest first', () => {
    const names: string[] = [];
    for (let day = 1; day <= 20; day += 1) {
      names.push(`backup-2026-11-${String(day).padStart(2, '0')}.zip`);
    }
    const doomed = backupsToDelete(names);
    expect(BACKUPS_KEPT).toBe(14);
    expect(doomed).toHaveLength(6);
    expect(doomed[0]).toBe('backup-2026-11-01.zip');
    expect(doomed[5]).toBe('backup-2026-11-06.zip');
  });

  it('never names a file this page did not write', () => {
    const names = [
      'notes.txt',
      'backup-2026-11-01.zip',
      'holiday-photo.jpg',
      'backup-2026-11-02.zip',
      'backup-2026-11-02 (copy).zip',
    ];
    expect(backupsToDelete(names, 1)).toEqual(['backup-2026-11-01.zip']);
    expect(backupsToDelete([], 14)).toEqual([]);
    expect(backupsToDelete(names, 0)).toEqual([
      'backup-2026-11-01.zip',
      'backup-2026-11-02.zip',
    ]);
  });
});
