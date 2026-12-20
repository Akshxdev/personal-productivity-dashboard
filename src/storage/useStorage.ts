/**
 * The Storage surface's behaviour: what the browser allows, when the last
 * export was, the backup folder, import, and the wipe.
 *
 * The rule this file keeps is the one the product is built on: nothing claims
 * to be saved, exported or deleted before it is. Every fact the panel draws
 * comes from an answer — `persisted()`, `estimate()`, the archive read back
 * from its own bytes, the import's reported count — and every failure lands in
 * a sentence on the panel rather than in a console nobody reads.
 *
 * It is a hook rather than a component so the shell can own the trigger and the
 * banners (`Export now`, `Re-authorise`) while the drawer owns the whole
 * surface. Nothing here reads the log until the panel is opened: the new tab
 * must not pay for a full event listing on every page load.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { EventRow } from '../../core/events';
import { clearSnapshots } from '../cache';
import { exportArchive, exportEvents, importArchive, wipeAll } from '../api';
import { readArchive } from './archive';
import { autoExport, exportNow, saveBytes, type ExportSummary } from './exportFlow';
import {
  chooseBackupFolder,
  folderPermission,
  loadFolderHandle,
  requestFolderPermission,
  supportsBackupFolder,
  writeBackup,
  type BackupDirectoryHandle,
  type Permission,
} from './folder';
import {
  autoExportedToday,
  BACKUPS_KEPT,
  daysSince,
  EMPTY_PREFERENCES,
  lastBackupInfo,
  nudgeDue,
  nudgeElapsed,
  parsePreferences,
  serializePreferences,
  setAutoBackupEnabled as withAutoBackup,
  setBackupFolder,
  setBackupMode as withBackupMode,
  snoozeNudge,
  STORAGE_PREFERENCES_KEY,
} from './preferences';
import type { BackupMode, StoragePreferences } from './preferences';

/** `persist()` status, as the panel names it. */
export type PersistState = 'reading' | 'persisted' | 'best-effort' | 'unsupported' | 'asking';

/** Where the backup folder stands. */
export type FolderState =
  | 'unsupported'
  | 'none'
  | 'granted'
  | 'needs-permission'
  | 'denied'
  | 'asking';

export interface StorageFacts {
  readonly eventCount: number;
  readonly lastSeq: number;
  /** The day keys the log covers, taken from the events themselves. */
  readonly firstDay: string | null;
  readonly lastDay: string | null;
}

export interface ImportPreview {
  readonly filename: string;
  readonly eventCount: number;
  readonly lastSeq: number;
  readonly exportedAt: string;
  readonly firstTs: string | null;
  readonly lastTs: string | null;
}

export interface StorageEngine {
  /** `localStorage` read failed, or the page has no storage at all. */
  readonly preferencesWritable: boolean;
  /** The record, as a count and a date range. `null` until the panel opens. */
  readonly facts: StorageFacts | null;
  readonly factsState: 'idle' | 'reading' | 'ready' | 'unavailable';
  readonly factsError: string | null;
  readonly usageBytes: number | null;
  readonly quotaBytes: number | null;
  readonly persist: PersistState;
  readonly requestPersist: () => void;
  /** Why an explicit `persist()` request came back best-effort, or null. */
  readonly persistNote: string | null;
  /** Settled explicit `requestPersist()` attempts since the last grant. */
  readonly persistChecks: number;
  /** ISO time of the last settled explicit `requestPersist()` attempt, or null. */
  readonly persistCheckedAt: string | null;
  readonly preferences: StoragePreferences;
  readonly daysSinceExport: number | null;
  readonly lastExportLabel: string;
  readonly lastBackupAt: string | null;
  readonly lastBackupKind: 'manual' | 'auto' | null;
  readonly autoBackupEnabled: boolean;
  readonly setAutoBackupEnabled: (enabled: boolean) => void;
  readonly backupMode: BackupMode;
  readonly setBackupMode: (mode: BackupMode) => void;
  readonly exportBusy: boolean;
  readonly exportError: string | null;
  readonly exportNote: string | null;
  readonly runExport: () => void;
  readonly importBusy: boolean;
  /** What the import is actually doing, so the copy can say which one. */
  readonly importStage: 'reading' | 'replacing' | null;
  readonly importError: string | null;
  readonly importNote: string | null;
  readonly importPreview: ImportPreview | null;
  readonly proposeImport: (file: File | null) => void;
  readonly cancelImport: () => void;
  readonly confirmImport: () => void;
  readonly wipeTyped: string;
  readonly setWipeTyped: (value: string) => void;
  readonly wipeReady: boolean;
  readonly wipeBusy: boolean;
  readonly wipeError: string | null;
  readonly wipe: () => void;
  readonly folder: FolderState;
  readonly folderName: string | null;
  readonly chooseFolder: () => void;
  readonly reauthorise: () => void;
  readonly autoExportNote: string | null;
  readonly nudge: boolean;
  /** The nudge's own elapsed days, from the same clock `nudgeDue` reads. */
  readonly nudgeDays: number | null;
  readonly snooze: () => void;
  readonly backupsKept: number;
  readonly supportsFolder: boolean;
  readonly supportsPersist: boolean;
}

/** The word a person has to type. Not a checkbox: a decision costs a sentence. */
export const WIPE_WORD = 'wipe';

/**
 * What the panel says when the browser answers an explicit `persist()` request
 * with `false`. Chromium often resolves `false` immediately without prompting;
 * the person pressed a button, so the panel must answer with a sentence rather
 * than silently flipping back to best-effort.
 */
export const PERSIST_DECLINED_NOTE =
  'Browser declined persistent storage silently (Chrome/Brave decide without a popup — bookmarking or repeated visits usually grant it). Export backups regularly.';

/** The note an explicit request leaves behind, or null when it was granted. */
export function persistNoteAfter(granted: boolean): string | null {
  return granted ? null : PERSIST_DECLINED_NOTE;
}

/** What an explicit `persist()` attempt leaves on the panel. */
export interface PersistFeedback {
  readonly persistNote: string | null;
  readonly persistChecks: number;
  readonly persistCheckedAt: string | null;
}

export const EMPTY_PERSIST_FEEDBACK: PersistFeedback = {
  persistNote: null,
  persistChecks: 0,
  persistCheckedAt: null,
};

/**
 * One settled explicit `persist()` attempt. A refusal keeps the sentence and
 * stamps the attempt, so a repeat click changes the live text even when the
 * browser answers `false` again; a grant clears the warning and resets the
 * count.
 */
export function persistFeedbackAfter(
  granted: boolean,
  previous: PersistFeedback,
  now: Date,
): PersistFeedback {
  if (granted) return EMPTY_PERSIST_FEEDBACK;
  return {
    persistNote: persistNoteAfter(false),
    persistChecks: previous.persistChecks + 1,
    persistCheckedAt: now.toISOString(),
  };
}

/** A rejected explicit request is still a settled attempt: stamp it, drop the note. */
export function persistFailureAfter(previous: PersistFeedback, now: Date): PersistFeedback {
  return {
    persistNote: null,
    persistChecks: previous.persistChecks + 1,
    persistCheckedAt: now.toISOString(),
  };
}

/**
 * The channel that tells every other open tab to reload. An import or a wipe
 * replaces the record under them; a tab that kept drawing the old one would be
 * showing a state that no longer exists.
 */
const RELOAD_CHANNEL = 'ppd.storage.reload';

/**
 * What confirming an import (or a wipe) does to this tab once the record has
 * been replaced: drop every cached read of the old record, tell the other
 * tabs, then reload. The order is the point — a snapshot left behind would
 * be rendered, and re-cached, against the replaced record until the worker
 * answers. Extracted so a test can prove the order without a DOM.
 */
export function afterRecordReplaced(clear: () => void, tellTabs: () => void, reload: () => void): void {
  clear();
  tellTabs();
  reload();
}

function announceReload(): void {
  try {
    if (typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel(RELOAD_CHANNEL);
    channel.postMessage('reload');
    channel.close();
  } catch {
    // A browser without a BroadcastChannel still reloads this tab.
  }
}

/** Exported so a test can prove the reload is immediate, not on a timer. */
export function watchForReload(): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => undefined;
  let channel: BroadcastChannel;
  try {
    channel = new BroadcastChannel(RELOAD_CHANNEL);
  } catch {
    return () => undefined;
  }
  channel.onmessage = () => {
    // Only a message from another tab arrives here; the sender does not get it.
    // The import or wipe has already committed, so reloading at once leaves no
    // window in which this tab can draw or commit against the replaced record.
    globalThis.location?.reload();
  };
  return () => channel.close();
}

function reasonOf(error: unknown): string {
  if (error instanceof Error) {
    const detail = (error as { detail?: unknown }).detail;
    if (typeof detail === 'string' && detail !== '') return detail;
    return error.message;
  }
  return String(error);
}

/**
 * Whether a failure is a lost answer rather than a refusal: the caller's
 * signal aborted, or a deadline fired (`AbortSignal.timeout` answers with a
 * `TimeoutError`). Abandoning the promise does not cancel the request in the
 * worker, so the commit may already have landed when this arrives — which is
 * why an abort must never be reported the way a refusal is. Exported for the
 * same reason as `afterRecordReplaced`: the rule can be proved without a DOM.
 */
export function isAbortFailure(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const name = (error as { name?: unknown }).name;
  return name === 'AbortError' || name === 'TimeoutError';
}

export type ImportOutcomeAfterAbort = 'replaced' | 'unchanged' | 'unknown';

function sameEvent(a: EventRow, b: EventRow): boolean {
  return (
    a.seq === b.seq &&
    a.id === b.id &&
    a.ts === b.ts &&
    a.kind === b.kind &&
    a.payload === b.payload &&
    a.schema === b.schema
  );
}

/**
 * What an aborted import actually did, settled by re-reading the record
 * instead of assuming. `replaced` only when the re-read log is exactly the
 * archive's events; `unchanged` only when the re-read succeeded and shows
 * something else; `unknown` when the re-read itself failed. A caller may
 * claim "was replaced" only in the first case and "nothing was
 * replaced" only in the second — never from the abort alone.
 */
export async function importOutcomeAfterAbort(
  archiveEvents: readonly EventRow[],
  readCurrent: () => Promise<readonly EventRow[]>,
): Promise<ImportOutcomeAfterAbort> {
  let current: readonly EventRow[];
  try {
    current = await readCurrent();
  } catch {
    return 'unknown';
  }
  if (current.length !== archiveEvents.length) return 'unchanged';
  return current.every((row, index) => sameEvent(row, archiveEvents[index]!))
    ? 'replaced'
    : 'unchanged';
}

function storageOf(): Storage | null {
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage ?? null;
  } catch {
    // Private mode, a blocked profile, a page with no origin.
    return null;
  }
}

/**
 * Write the device state, and say whether it landed. Nothing in the hook may
 * update `preferences` on anything but a successful `setItem`: a full or
 * blocked profile still opens the page, but the panel must not claim the
 * preference was remembered.
 */
export function writePreferences(
  store: Storage | null,
  next: StoragePreferences,
): boolean {
  if (store === null) return false;
  try {
    store.setItem(STORAGE_PREFERENCES_KEY, serializePreferences(next));
    return true;
  } catch {
    return false;
  }
}

function loadPreferences(): { preferences: StoragePreferences; writable: boolean } {
  const store = storageOf();
  if (!store) return { preferences: EMPTY_PREFERENCES, writable: false };
  let raw: string | null = null;
  try {
    raw = store.getItem(STORAGE_PREFERENCES_KEY);
  } catch {
    return { preferences: EMPTY_PREFERENCES, writable: false };
  }
  const preferences = parsePreferences(raw);
  if (preferences.firstSeenAt === null) {
    const first = { ...preferences, firstSeenAt: new Date().toISOString() };
    try {
      store.setItem(STORAGE_PREFERENCES_KEY, serializePreferences(first));
    } catch {
      return { preferences: first, writable: false };
    }
    return { preferences: first, writable: true };
  }
  return { preferences, writable: true };
}

function dayKeys(events: readonly EventRow[]): {
  firstDay: string | null;
  lastDay: string | null;
} {
  let first: string | null = null;
  let last: string | null = null;
  for (const event of events) {
    if (first === null || event.ts < first) first = event.ts;
    if (last === null || event.ts > last) last = event.ts;
  }
  return { firstDay: first, lastDay: last };
}

function factsOf(events: readonly EventRow[]): StorageFacts {
  const lastSeq = events.reduce((max, event) => (event.seq > max ? event.seq : max), 0);
  const { firstDay, lastDay } = dayKeys(events);
  return { eventCount: events.length, lastSeq, firstDay, lastDay };
}

export interface UseStorageOptions {
  /** The panel is open: only then is the log listed. */
  readonly open: boolean;
  /** The day on screen is sealed, which is the daily backup's cue. */
  readonly sealedToday: boolean;
}

/**
 * Where the folder state goes back to when the picker is cancelled, or when a
 * handle cannot be remembered. A cancel is not a downgrade: a granted folder
 * stays granted, because nothing about its permission changed.
 */
export function folderAfterCancel(before: FolderState, hasHandle: boolean): FolderState {
  if (before !== 'asking') return before;
  return hasHandle ? 'needs-permission' : 'none';
}

/** What choosing a folder settles, whether or not its handle was kept. */
export interface FolderChoiceOutcome {
  readonly folder: FolderState;
  /** Keep the handle in this tab, usable until it closes. */
  readonly keepHandleForSession: boolean;
  /** Persist the folder's name as the remembered backup folder. */
  readonly persistName: boolean;
  /** The sentence that says the folder was not remembered, or null. */
  readonly note: string | null;
}

/**
 * A folder this browser could not commit to IndexedDB is not no folder:
 * `folder.ts` promises it can still be used for this session, so the
 * choice is granted and the handle kept, while nothing claims the name
 * was remembered and the note says it will have to be chosen again next
 * time. A remembered folder persists its name and needs no such note.
 */
export function folderChoiceOutcome(remembered: boolean): FolderChoiceOutcome {
  if (remembered) {
    return { folder: 'granted', keepHandleForSession: true, persistName: true, note: null };
  }
  return {
    folder: 'granted',
    keepHandleForSession: true,
    persistName: false,
    note: 'This browser could not remember the folder, so it will have to be chosen again next time.',
  };
}

/**
 * The auto-export's due rule: once per local day, and only when the day is
 * sealed or a day has passed since the last automatic copy. A page opens for
 * seconds at a time, so "on the first day.sealed" can only be observed at the
 * next open — which is exactly when this runs.
 */
export function autoExportDue(
  preferences: StoragePreferences,
  now: Date,
  sealedToday: boolean,
): boolean {
  if (!preferences.autoBackupEnabled) return false;
  if (autoExportedToday(preferences, now)) return false;
  if (preferences.lastAutoExportAt === null) return true;
  if (sealedToday) return true;
  const since = daysSince(preferences.lastAutoExportAt, now);
  return since === null ? true : since >= 1;
}

export function useStorage(options: UseStorageOptions): StorageEngine {
  const { open, sealedToday } = options;
  // Read once, on the first render: `localStorage` is synchronous but it is not
  // free, and a value that changes under the hook must not re-render it.
  const [initial] = useState(loadPreferences);

  const [preferences, setPreferences] = useState<StoragePreferences>(initial.preferences);
  const preferencesRef = useRef(preferences);
  preferencesRef.current = preferences;
  const [preferencesWritable, setPreferencesWritable] = useState(initial.writable);

  const [facts, setFacts] = useState<StorageFacts | null>(null);
  const [factsState, setFactsState] = useState<StorageEngine['factsState']>('idle');
  const [factsError, setFactsError] = useState<string | null>(null);

  const [usageBytes, setUsageBytes] = useState<number | null>(null);
  const [quotaBytes, setQuotaBytes] = useState<number | null>(null);
  const [persist, setPersist] = useState<PersistState>('reading');
  const [persistFeedback, setPersistFeedback] =
    useState<PersistFeedback>(EMPTY_PERSIST_FEEDBACK);

  const [exportBusy, setExportBusy] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportNote, setExportNote] = useState<string | null>(null);

  const [importBusy, setImportBusy] = useState(false);
  const [importStage, setImportStage] = useState<'reading' | 'replacing' | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [importNote, setImportNote] = useState<string | null>(null);
  const [importPreview, setImportPreview] = useState<ImportPreview | null>(null);
  const pendingArchive = useRef<{ name: string; bytes: Uint8Array } | null>(null);

  const [wipeTyped, setWipeTyped] = useState('');
  const [wipeBusy, setWipeBusy] = useState(false);
  const [wipeError, setWipeError] = useState<string | null>(null);

  const [folder, setFolder] = useState<FolderState>(() =>
    supportsBackupFolder() ? 'none' : 'unsupported',
  );
  const [folderName, setFolderName] = useState<string | null>(
    initial.preferences.backupFolderName,
  );
  const [autoExportNote, setAutoExportNote] = useState<string | null>(null);
  const handle = useRef<BackupDirectoryHandle | null>(null);
  const autoInFlight = useRef(false);
  const mounted = useRef(true);

  const supportsFolder = supportsBackupFolder();
  const canPersist =
    typeof navigator !== 'undefined' &&
    typeof navigator.storage?.persist === 'function';

  const persistPreferences = useCallback((next: StoragePreferences) => {
    preferencesRef.current = next;
    const written = writePreferences(storageOf(), next);
    setPreferencesWritable(written);
    if (written) setPreferences(next);
  }, []);

  const setAutoBackupEnabled = useCallback(
    (enabled: boolean) => {
      persistPreferences(withAutoBackup(preferencesRef.current, enabled));
    },
    [persistPreferences],
  );

  const setBackupMode = useCallback(
    (mode: BackupMode) => {
      persistPreferences(withBackupMode(preferencesRef.current, mode));
    },
    [persistPreferences],
  );

  /* ------------------------------ persist ----------------------------- */

  useEffect(() => {
    if (!canPersist) {
      setPersist('unsupported');
      return;
    }
    let live = true;
    navigator.storage
      .persisted()
      .then((yes) => {
        if (!live) return;
        setPersist(yes ? 'persisted' : 'best-effort');
        if (yes) setPersistFeedback(EMPTY_PERSIST_FEEDBACK);
      })
      .catch(() => {
        if (live) setPersist('unsupported');
      });
    return () => {
      live = false;
    };
  }, [canPersist]);

  useEffect(() => {
    const estimate = navigator.storage?.estimate;
    if (typeof estimate !== 'function') return;
    let live = true;
    estimate
      .call(navigator.storage)
      .then((value) => {
        if (!live) return;
        if (typeof value.usage === 'number') setUsageBytes(value.usage);
        if (typeof value.quota === 'number') setQuotaBytes(value.quota);
      })
      .catch(() => {
        // An estimate is a nicety; its absence is not an error state.
      });
    return () => {
      live = false;
    };
  }, []);

  const requestPersist = useCallback(() => {
    if (!canPersist) return;
    setPersist('asking');
    setPersistFeedback((previous) => ({ ...previous, persistNote: null }));
    navigator.storage
      .persist()
      .then((yes) => {
        const settledAt = new Date();
        setPersist(yes ? 'persisted' : 'best-effort');
        setPersistFeedback((previous) => persistFeedbackAfter(yes, previous, settledAt));
      })
      .catch(() => {
        const settledAt = new Date();
        setPersist('unsupported');
        setPersistFeedback((previous) => persistFailureAfter(previous, settledAt));
      });
  }, [canPersist]);

  /* ------------------------------- facts ------------------------------ */

  const readFacts = useCallback(() => {
    setFactsState('reading');
    setFactsError(null);
    exportEvents()
      .then((events) => {
        if (!mounted.current) return;
        setFacts(factsOf(events));
        setFactsState('ready');
      })
      .catch((error: unknown) => {
        if (!mounted.current) return;
        setFacts(null);
        setFactsState('unavailable');
        setFactsError(reasonOf(error));
      });
  }, []);

  useEffect(() => {
    if (!open) return;
    readFacts();
  }, [open, readFacts]);

  /* ------------------------------- export ----------------------------- */

  const runExport = useCallback(() => {
    if (exportBusy) return;
    setExportBusy(true);
    setExportError(null);
    setExportNote(null);
    exportNow(preferences, {
      exportArchive,
      now: () => new Date(),
      deliver: (bytes, filename) =>
        saveBytes(bytes, filename, 'application/zip', 'Verified backup archive', '.zip'),
    })
      .then((result) => {
        if (!mounted.current) return;
        if (result === null) {
          setExportNote(exportOutcomeNote(null));
          return;
        }
        persistPreferences(result.preferences);
        setExportNote(exportOutcomeNote(result.outcome, result.summary));
      })
      .catch((error: unknown) => {
        if (!mounted.current) return;
        // Nothing was recorded as exported: the last-export line still shows
        // the previous export, because there is no new one.
        setExportError(reasonOf(error));
      })
      .finally(() => {
        if (mounted.current) setExportBusy(false);
      });
  }, [exportBusy, persistPreferences, preferences]);

  /* ------------------------------- import ----------------------------- */

  const proposeImport = useCallback((file: File | null) => {
    if (!file) return;
    setImportError(null);
    setImportNote(null);
    setImportPreview(null);
    setImportBusy(true);
    setImportStage('reading');
    pendingArchive.current = null;
    file
      .arrayBuffer()
      .then((buffer) => {
        const bytes = new Uint8Array(buffer);
        return readArchive(bytes).then((archive) => ({ bytes, archive }));
      })
      .then(({ bytes, archive }) => {
        if (!mounted.current) return;
        pendingArchive.current = { name: file.name, bytes };
        const stamps = dayKeys(archive.events);
        setImportPreview({
          filename: file.name,
          eventCount: archive.manifest.eventCount,
          lastSeq: archive.manifest.lastSeq,
          exportedAt: archive.manifest.exportedAt,
          firstTs: stamps.firstDay,
          lastTs: stamps.lastDay,
        });
      })
      .catch((error: unknown) => {
        if (!mounted.current) return;
        pendingArchive.current = null;
        setImportError(reasonOf(error));
      })
      .finally(() => {
        if (!mounted.current) return;
        setImportStage(null);
        setImportBusy(false);
      });
  }, []);

  const cancelImport = useCallback(() => {
    // While the record is being replaced there is nothing left to cancel: the
    // button is disabled, and this guard keeps a stale click from hiding it.
    if (importStage === 'replacing') return;
    pendingArchive.current = null;
    setImportPreview(null);
    setImportError(null);
    setImportNote(null);
  }, [importStage]);

  const confirmImport = useCallback(() => {
    const pending = pendingArchive.current;
    if (!pending || importBusy) return;
    setImportBusy(true);
    setImportStage('replacing');
    setImportError(null);
    importArchive(pending.bytes)
      .then((result) => {
        if (!mounted.current) return;
        setImportNote(
          `Imported ${result.imported} events · last seq ${result.lastSeq}. Reloading the page.`,
        );
        setImportPreview(null);
        pendingArchive.current = null;
        // The replaced record's cached reads go with it, before the reload:
        // until the worker answers (or if it never starts), this page would
        // otherwise render — and re-cache — the record this import replaced.
        afterRecordReplaced(clearSnapshots, announceReload, () => globalThis.location?.reload());
      })
      .catch(async (error: unknown) => {
        if (!mounted.current) return;
        if (isAbortFailure(error)) {
          // A lost answer is not a refusal: abandoning the promise does not
          // cancel the worker, so the swap may have committed after the abort
          // (the old 800 ms read deadline made exactly that window). Re-read
          // the record and say only what the re-read proves.
          let archiveEvents: readonly EventRow[] | null = null;
          let outcome: ImportOutcomeAfterAbort = 'unknown';
          try {
            archiveEvents = (await readArchive(pending.bytes)).events;
            outcome = await importOutcomeAfterAbort(archiveEvents, () =>
              exportEvents(),
            );
          } catch {
            outcome = 'unknown';
          }
          if (!mounted.current) return;
          if (outcome === 'replaced' && archiveEvents !== null) {
            const lastSeq = archiveEvents.reduce(
              (max, event) => (event.seq > max ? event.seq : max),
              0,
            );
            setImportNote(
              `Imported ${archiveEvents.length} events · last seq ${lastSeq}. The import answer was lost, but a re-read shows the archive landed. Reloading the page.`,
            );
            setImportPreview(null);
            pendingArchive.current = null;
            afterRecordReplaced(clearSnapshots, announceReload, () =>
              globalThis.location?.reload(),
            );
            return;
          }
          if (outcome === 'unchanged') {
            setImportError(`${reasonOf(error)} Nothing was replaced.`);
            return;
          }
          setImportError(
            `${reasonOf(error)} The outcome is unknown: the record may have been replaced. Reload the page to check.`,
          );
          return;
        }
        // The engine proved the whole generation before its single committed
        // swap, so a refusal here means the record is untouched; the sentence
        // says so. (An abort is not a refusal and never reaches this line.)
        setImportError(`${reasonOf(error)} Nothing was replaced.`);
      })
      .finally(() => {
        if (!mounted.current) return;
        setImportStage(null);
        setImportBusy(false);
      });
  }, [importBusy]);

  /* -------------------------------- wipe ------------------------------ */

  const wipeReady = wipeTyped === WIPE_WORD;

  const wipe = useCallback(() => {
    if (!wipeReady || wipeBusy) return;
    setWipeBusy(true);
    setWipeError(null);
    wipeAll()
      .then(() => {
        if (!mounted.current) return;
        setFacts({ eventCount: 0, lastSeq: 0, firstDay: null, lastDay: null });
        setWipeTyped('');
        // The record is gone, so every cached read of it goes too. Without
        // this, a slow or absent data worker would draw the deleted data again.
        clearSnapshots();
        announceReload();
        globalThis.location?.reload();
      })
      .catch((error: unknown) => {
        if (!mounted.current) return;
        setWipeError(reasonOf(error));
      })
      .finally(() => {
        if (mounted.current) setWipeBusy(false);
      });
  }, [wipeBusy, wipeReady]);

  /* ------------------------------ the folder -------------------------- */

  const runAutoExport = useCallback(
    (directory: BackupDirectoryHandle) => {
      if (autoInFlight.current) return;
      const current = preferencesRef.current;
      if (!current.autoBackupEnabled) return;
      if (!autoExportDue(current, new Date(), sealedToday)) return;
      autoInFlight.current = true;
      const mode = current.backupMode;
      autoExport(
        current,
        {
          exportArchive,
          now: () => new Date(),
          saveBackup: (name, bytes) => writeBackup(directory, name, bytes, mode),
        },
        mode,
      )
        .then((result) => {
          if (!mounted.current || result === null) return;
          persistPreferences(result.preferences);
          setAutoExportNote(
            mode === 'overwrite'
              ? `Auto-exported ${result.summary.filename} · overwriting one file`
              : `Auto-exported ${result.summary.filename} · keeping the last ${BACKUPS_KEPT}`,
          );
        })
        .catch((error: unknown) => {
          if (!mounted.current) return;
          setAutoExportNote(`Automatic export failed: ${reasonOf(error)}`);
        })
        .finally(() => {
          autoInFlight.current = false;
        });
    },
    [persistPreferences, sealedToday],
  );

  const autoExportLatest = useRef(runAutoExport);
  autoExportLatest.current = runAutoExport;

  useEffect(() => {
    if (!supportsFolder || folder !== 'granted') return;
    const stored = handle.current;
    if (stored) autoExportLatest.current(stored);
  }, [supportsFolder, folder, preferences.autoBackupEnabled, facts?.eventCount, sealedToday]);

  useEffect(() => {
    if (!supportsFolder || typeof document === 'undefined') return;
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      const stored = handle.current;
      if (!stored) return;
      void folderPermission(stored).then((permission) => {
        if (permission === 'granted' && mounted.current) autoExportLatest.current(stored);
      });
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [supportsFolder]);

  useEffect(() => {
    if (!supportsFolder) return;
    let live = true;
    loadFolderHandle()
      .then(async (stored) => {
        if (!live) return;
        if (!stored) {
          setFolder('none');
          return;
        }
        handle.current = stored;
        setFolderName(stored.name);
        const permission: Permission = await folderPermission(stored);
        if (!live) return;
        if (permission === 'granted') {
          setFolder('granted');
          return;
        }
        setFolder(permission === 'denied' ? 'denied' : 'needs-permission');
      })
      .catch(() => {
        if (live) setFolder('none');
      });
    return () => {
      live = false;
    };
    // The folder is read once per mount; the day it exports belongs to a mount.
  }, [supportsFolder]);

  const chooseFolder = useCallback(() => {
    const before = folder;
    setFolder('asking');
    chooseBackupFolder()
      .then((chosen) => {
        if (!mounted.current) return;
        if (!chosen) {
          // A cancelled picker is not an error and not a new grant: the panel
          // goes back to exactly where it was, so cancelling cannot downgrade a
          // granted folder into a permission prompt.
          setFolder(folderAfterCancel(before, handle.current !== null));
          return;
        }
        // Kept for the session either way (`folder.ts` promises that much):
        // an unremembered handle is granted and usable now, its name is
        // just not persisted and the note says so. Discarding it here
        // would contradict that promise and strand a folder the person
        // just picked.
        const outcome = folderChoiceOutcome(chosen.remembered);
        if (outcome.keepHandleForSession) handle.current = chosen.handle;
        setFolderName(chosen.handle.name);
        setFolder(outcome.folder);
        if (outcome.persistName) {
          persistPreferences(setBackupFolder(preferences, chosen.handle.name));
        }
        if (outcome.note !== null) setAutoExportNote(outcome.note);
        autoExportLatest.current(chosen.handle);
      })
      .catch((error: unknown) => {
        if (!mounted.current) return;
        setFolder(folderAfterCancel(before, handle.current !== null));
        setAutoExportNote(`The folder could not be used: ${reasonOf(error)}`);
      });
  }, [folder, persistPreferences, preferences, runAutoExport]);

  const reauthorise = useCallback(() => {
    const stored = handle.current;
    if (!stored) return;
    setFolder('asking');
    requestFolderPermission(stored)
      .then((permission) => {
        if (!mounted.current) return;
        if (permission === 'granted') {
          setFolder('granted');
          return;
        }
        setFolder(permission === 'denied' ? 'denied' : 'needs-permission');
      })
      .catch(() => {
        if (mounted.current) setFolder('needs-permission');
      });
  }, [runAutoExport]);

  /* ------------------------------ the nudge --------------------------- */

  useEffect(() => {
    mounted.current = true;
    const stop = watchForReload();
    return () => {
      mounted.current = false;
      stop();
    };
  }, []);

  const now = new Date();
  const daysSinceExport = daysSince(preferences.lastExportAt, now);
  const lastBackup = lastBackupInfo(preferences, now);
  const lastBackupDays = daysSince(lastBackup.at, now);
  const lastBackupAge =
    lastBackupDays === null
      ? 'never'
      : lastBackupDays === 0
        ? 'today'
        : lastBackupDays === 1
          ? 'yesterday'
          : `${lastBackupDays} days ago`;
  const lastExportLabel =
    lastBackup.kind === 'auto' ? `${lastBackupAge} (auto)` : lastBackupAge;
  // Only where a folder is impossible: on Chromium the folder is the answer,
  // and a second reminder on top of it would be noise.
  const nudge = !supportsFolder && nudgeDue(preferences, now);
  // The sentence beside the nudge reads the same clock the rule does, so it
  // cannot say "0+ days" for a person who has never exported.
  const nudgeDays = nudge ? nudgeElapsed(preferences, now) : null;

  const snooze = useCallback(() => {
    persistPreferences(snoozeNudge(preferences, new Date()));
  }, [persistPreferences, preferences]);

  return {
    preferencesWritable,
    facts,
    factsState,
    factsError,
    usageBytes,
    quotaBytes,
    persist,
    requestPersist,
    persistNote: persistFeedback.persistNote,
    persistChecks: persistFeedback.persistChecks,
    persistCheckedAt: persistFeedback.persistCheckedAt,
    preferences,
    daysSinceExport,
    lastExportLabel,
    lastBackupAt: lastBackup.at,
    lastBackupKind: lastBackup.kind,
    autoBackupEnabled: preferences.autoBackupEnabled,
    setAutoBackupEnabled,
    backupMode: preferences.backupMode,
    setBackupMode,
    exportBusy,
    exportError,
    exportNote,
    runExport,
    importBusy,
    importStage,
    importError,
    importNote,
    importPreview,
    proposeImport,
    cancelImport,
    confirmImport,
    wipeTyped,
    setWipeTyped,
    wipeReady,
    wipeBusy,
    wipeError,
    wipe,
    folder,
    folderName,
    chooseFolder,
    reauthorise,
    autoExportNote,
    nudge,
    nudgeDays,
    snooze,
    backupsKept: BACKUPS_KEPT,
    supportsFolder,
    supportsPersist: canPersist,
  };
}

/** What Export now says once the browser answered. */
export function exportOutcomeNote(
  outcome: 'saved' | 'handed-off' | null,
  summary?: ExportSummary,
): string {
  if (outcome === null || summary === undefined) return 'Export cancelled.';
  const lead = outcome === 'saved' ? 'Saved' : 'Sent';
  const tail = outcome === 'handed-off' ? ' to browser downloads' : '';
  return `${lead} ${summary.filename}${tail} · ${summary.eventCount} events · ${summary.files} files · ${formatBytes(summary.bytes)} · verified`;
}

/** Human bytes, for a size a person can compare with a disk. */
export function formatBytes(bytes: number | null): string {
  if (bytes === null) return 'unknown';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}
