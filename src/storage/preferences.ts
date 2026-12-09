/**
 * Device state for the Storage surface: when the last export happened, whether
 * the bi-weekly nudge was snoozed, and which folder is the backup folder.
 *
 * It lives in `localStorage` under one key, and it is deliberately not part of
 * the record: an import replaces events and must not replace the fact that this
 * browser exported yesterday. A malformed value is read as "nothing known"
 * rather than as an error, because a page must still open when the profile has
 * been edited by hand.
 *
 * The folder's *handle* cannot live here — a `FileSystemDirectoryHandle` is not
 * a string — so only its name is remembered here and the handle itself is kept
 * in IndexedDB (`folder.ts`).
 */

export const STORAGE_PREFERENCES_KEY = 'ppd.storage';

/** How many daily backups the auto-export keeps. */
export const BACKUPS_KEPT = 14;

/** Days without an export before the nudge appears. */
export const NUDGE_AFTER_DAYS = 14;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface StoragePreferences {
  /** When the person last exported, ISO-8601. */
  readonly lastExportAt: string | null;
  /** The first time this page ran here: the nudge's clock when never exported. */
  readonly firstSeenAt: string | null;
  /** When the daily auto-export last wrote a file. */
  readonly lastAutoExportAt: string | null;
  /** The chosen backup folder's name, for the sentence that names it. */
  readonly backupFolderName: string | null;
  /** The nudge stays away until this instant, ISO-8601. */
  readonly nudgeSnoozedUntil: string | null;
}

export const EMPTY_PREFERENCES: StoragePreferences = {
  lastExportAt: null,
  firstSeenAt: null,
  lastAutoExportAt: null,
  backupFolderName: null,
  nudgeSnoozedUntil: null,
};

function asDate(value: unknown): string | null {
  if (typeof value !== 'string' || value === '') return null;
  return Number.isNaN(Date.parse(value)) ? null : value;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** Read a stored value. Anything unreadable is "nothing known yet". */
export function parsePreferences(raw: string | null | undefined): StoragePreferences {
  if (typeof raw !== 'string' || raw === '') return EMPTY_PREFERENCES;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return EMPTY_PREFERENCES;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return EMPTY_PREFERENCES;
  }
  const record = value as Record<string, unknown>;
  return {
    lastExportAt: asDate(record.lastExportAt),
    firstSeenAt: asDate(record.firstSeenAt),
    lastAutoExportAt: asDate(record.lastAutoExportAt),
    backupFolderName: asString(record.backupFolderName),
    nudgeSnoozedUntil: asDate(record.nudgeSnoozedUntil),
  };
}

export function serializePreferences(preferences: StoragePreferences): string {
  return JSON.stringify(preferences);
}

/** Record a manual export. The nudge's clock starts over with it. */
export function recordExport(
  preferences: StoragePreferences,
  at: Date,
): StoragePreferences {
  return {
    ...preferences,
    lastExportAt: at.toISOString(),
    nudgeSnoozedUntil: null,
  };
}

export function recordAutoExport(
  preferences: StoragePreferences,
  at: Date,
): StoragePreferences {
  return { ...preferences, lastAutoExportAt: at.toISOString() };
}

export function setBackupFolder(
  preferences: StoragePreferences,
  name: string | null,
): StoragePreferences {
  return { ...preferences, backupFolderName: name };
}

/** Whole days between two instants, or `null` when the earlier one is unknown. */
export function daysSince(iso: string | null, now: Date): number | null {
  if (iso === null) return null;
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return null;
  const days = Math.floor((now.getTime() - then) / DAY_MS);
  return days < 0 ? 0 : days;
}

/**
 * The nudge appears when nothing has been exported for fourteen days. With no
 * export at all the clock starts at the first run, so a person who never
 * exports is told once the habit has had two weeks to form, not on day one.
 */
export function nudgeDue(preferences: StoragePreferences, now: Date): boolean {
  if (preferences.nudgeSnoozedUntil !== null) {
    const until = Date.parse(preferences.nudgeSnoozedUntil);
    if (!Number.isNaN(until) && now.getTime() < until) return false;
  }
  const since = daysSince(
    preferences.lastExportAt ?? preferences.firstSeenAt,
    now,
  );
  if (since === null) return false;
  return since >= NUDGE_AFTER_DAYS;
}

/** Put the nudge away for another two weeks. */
export function snoozeNudge(
  preferences: StoragePreferences,
  now: Date,
): StoragePreferences {
  const until = new Date(now.getTime() + NUDGE_AFTER_DAYS * DAY_MS);
  return { ...preferences, nudgeSnoozedUntil: until.toISOString() };
}

/** True when the auto-export already ran on this local calendar day. */
export function autoExportedToday(
  preferences: StoragePreferences,
  now: Date,
): boolean {
  if (preferences.lastAutoExportAt === null) return false;
  const then = new Date(preferences.lastAutoExportAt);
  if (Number.isNaN(then.getTime())) return false;
  return (
    then.getFullYear() === now.getFullYear() &&
    then.getMonth() === now.getMonth() &&
    then.getDate() === now.getDate()
  );
}

const BACKUP_NAME = /^backup-\d{4}-\d{2}-\d{2}\.zip$/;

/**
 * Which daily backups to delete so that at most `keep` remain. Only files this
 * page wrote are named here: a folder the person picked may hold other things,
 * and deleting those is not ours to do.
 */
export function backupsToDelete(
  names: readonly string[],
  keep: number = BACKUPS_KEPT,
): string[] {
  const backups = names.filter((name) => BACKUP_NAME.test(name)).sort();
  const extra = backups.length - Math.max(keep, 0);
  return extra <= 0 ? [] : backups.slice(0, extra);
}
