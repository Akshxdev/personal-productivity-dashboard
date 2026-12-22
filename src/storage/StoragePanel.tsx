import { useEffect, useRef, useState } from 'react';
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@ui-sdk/react/dialog';
import { WIPE_WORD } from './useStorage';
import type { StorageEngine } from './useStorage';
import { formatBytes } from './useStorage';
import './StoragePanel.css';
import { FieldHint } from '../app/FieldHint';

/**
 * The Storage surface. It answers four questions in the order a person asks
 * them — where is my data, will the browser keep it, how do I take it with me,
 * what deletes it — and it answers them with facts it has, not with reassurance.
 *
 * Every state is written: reading, ready, unavailable, exporting, exported,
 * failed, folder missing, folder not permitted, import proposed, import
 * refused, wipe armed. Nothing animates on arrival; only the press of a
 * control moves, and `prefers-reduced-motion` turns that off.
 *
 * The panel is a pure function of the engine it is given, so a test can draw
 * any of those states without a browser.
 */

const PERSIST_SENTENCE: Record<StorageEngine['persist'], string> = {
  reading: 'Checking browser protection…',
  persisted: 'Protected from automatic browser cleanup.',
  'best-effort': 'May be cleared if disk space runs low.',
  unsupported: 'Browser cleanup protection is unsupported.',
  asking: 'Waiting for browser answer…',
};

const PERSIST_BADGE: Record<StorageEngine['persist'], string> = {
  reading: 'Reading…',
  persisted: 'Protected',
  'best-effort': 'Best-effort',
  unsupported: 'Unsupported',
  asking: 'Checking…',
};

const BTN_Q = 'storage-action storage-action-quiet';
const BTN_P = 'storage-action storage-action-primary';
const BTN_D = 'storage-action storage-action-danger';
const PERSIST_HELP =
  'Browsers decide silently without a popup — bookmarking this page usually enables protection. Export backups regularly.';

/** A count a person reads, with the singular where it belongs. */
export function eventCountLabel(count: number): string {
  return count === 1 ? '1 event' : `${count} events`;
}

const FOLDER_SENTENCE: Record<StorageEngine['folder'], string> = {
  unsupported: 'Automatic folder backup is not supported here.',
  none: 'No backup folder chosen yet.',
  granted: 'Saving daily backups to your chosen folder.',
  'needs-permission': 'Permission is needed to write to your backup folder again.',
  denied: 'Permission to write to the backup folder was declined.',
  asking: 'Waiting for folder permission…',
};

function parseIsoDate(iso: string | null): Date | null {
  if (iso === null) return null;
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? null : at;
}

const fmt = (at: Date, opts: Intl.DateTimeFormatOptions): string =>
  new Intl.DateTimeFormat(undefined, opts).format(at);

/** A local timestamp, to the minute: enough to tell two exports apart. */
export function formatWhen(iso: string | null): string | null {
  const at = parseIsoDate(iso);
  return at && fmt(at, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** A check timestamp with seconds, so two clicks in one minute still differ. */
export function formatCheckTime(iso: string | null): string | null {
  const at = parseIsoDate(iso);
  return at && fmt(at, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
}

/** The span a log covers, so an import can be compared with what it replaces. */
export function formatSpan(first: string | null, last: string | null): string {
  if (first === null || last === null) return 'no events yet';
  const from = parseIsoDate(first);
  const to = parseIsoDate(last);
  if (!from || !to) return 'unreadable dates';
  const day = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  const a = day.format(from);
  const b = day.format(to);
  return a === b ? a : `${a} → ${b}`;
}

export interface SyncWipeControl {
  readonly paired: boolean;
  readonly onUnlink: () => Promise<void>;
  readonly onDeleteRemoteAndUnlink: () => Promise<void>;
}

export interface StoragePanelProps {
  readonly storage: StorageEngine;
  /** Optional sync actions when this device is paired to an Encrypted mailbox. */
  readonly syncWipe?: SyncWipeControl;
  /** The current view's calendar snapshot, when the shell offers one. */
  readonly calendarSnapshot?: {
    readonly scope: 'day' | 'week' | null;
    readonly canExport: boolean;
    readonly onExport: () => void;
    readonly note?: string | null;
  };
}

export function StoragePanel({ storage, syncWipe, calendarSnapshot }: StoragePanelProps) {
  const facts = storage.facts;
  const persistStatusRef = useRef<HTMLSpanElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const exportNowRef = useRef<HTMLButtonElement>(null);
  const [wipeOpen, setWipeOpen] = useState(false);

  // A control that unmounts on activation must hand focus somewhere, or a
  // keyboard user is dropped back at the top of the page (WCAG 2.4.3).
  useEffect(() => {
    if (storage.persist === 'asking') persistStatusRef.current?.focus();
  }, [storage.persist]);

  useEffect(() => {
    if (storage.importPreview !== null) previewRef.current?.focus();
  }, [storage.importPreview]);
  const countSentence =
    storage.factsState === 'reading'
      ? 'Reading…'
      : storage.factsState === 'unavailable'
        ? `Could not be read: ${storage.factsError ?? 'data worker unavailable'}`
        : facts === null
          ? 'Not read yet.'
          : facts.eventCount === 0
            ? 'No events yet.'
            : eventCountLabel(facts.eventCount);

  const lastExportAt = formatWhen(storage.lastBackupAt);

  const persistCheckLabel =
    storage.persistChecks > 0
      ? `Checked ${formatCheckTime(storage.persistCheckedAt) ?? 'just now'} (attempt ${storage.persistChecks}) · `
      : null;
  const showPersistAction =
    storage.supportsPersist &&
    (storage.persist === 'best-effort' || storage.persist === 'asking');
  const persistActionLabel =
    storage.persist === 'asking'
      ? 'Checking…'
      : storage.persistChecks > 0 || storage.persistNote !== null
        ? 'Re-check protection'
        : 'Request persistent storage';
  const showPersistHelp =
    storage.persist === 'best-effort' &&
    storage.persistNote === null &&
    storage.persistChecks === 0;

  // The calendar snapshot is a one-way `.ics` export of whatever view is open:
  // Day or Week. Cadence has no snapshot, and a view that has not loaded yet
  // has nothing to export, so the control says why it is disabled.
  const snapshotScope = calendarSnapshot?.scope ?? null;
  const canSnapshot =
    calendarSnapshot !== undefined &&
    snapshotScope !== null &&
    calendarSnapshot.canExport;
  const snapshotLabel =
    snapshotScope === 'day'
      ? 'Export Day .ics'
      : snapshotScope === 'week'
        ? 'Export Week .ics'
        : 'Export calendar (.ics)';
  const snapshotBlockedReason =
    snapshotScope === null
      ? 'Open Day or Week to export that view as a calendar file.'
      : 'The day or week is still loading. Try again once it is ready.';

  return (
    <div className="storage-panel" data-testid="storage-panel">
      <p className="storage-lede">
        {syncWipe?.paired
          ? 'Stored locally and backed up end-to-end encrypted via Sync.'
          : 'Stored locally. Optional accountless E2EE Sync is off.'}
      </p>

      <section className="storage-block storage-where" aria-labelledby="storage-where">
        <h3 className="storage-title" id="storage-where">
          Local data
        </h3>
        <dl className="storage-facts">
          <div className="storage-fact-row">
            <dt>Events</dt>
            <dd>{countSentence}</dd>
          </div>
          <div className="storage-fact-row">
            <dt>Span</dt>
            <dd>
              {facts === null ? '—' : formatSpan(facts.firstDay, facts.lastDay)}
            </dd>
          </div>
          <div className="storage-fact-row">
            <dt>Used</dt>
            <dd>
              {storage.usageBytes === 0 && facts !== null && facts.eventCount > 0
                ? 'Estimate unavailable'
                : formatBytes(storage.usageBytes)}
            </dd>
          </div>
        </dl>
        <div className="storage-safety">
          <p className="storage-safety-line">
            <span className="storage-safety-label">Protection</span>
            <span
              className="storage-safety-badge"
              data-persist={storage.persist}
              ref={persistStatusRef}
              tabIndex={-1}
            >
              {PERSIST_BADGE[storage.persist]}
            </span>
          </p>
          <p className="storage-safety-sentence">{PERSIST_SENTENCE[storage.persist]}</p>
          {showPersistAction ? (
            <button
              type="button"
              className="storage-action"
              onClick={storage.requestPersist}
              disabled={storage.persist === 'asking'}
            >
              {persistActionLabel}
            </button>
          ) : null}
        </div>
        {storage.persistNote !== null ? (
          <p className="storage-hint storage-persist-note" role="status">
            {persistCheckLabel === null ? null : (
              <span className="storage-persist-check">{persistCheckLabel}</span>
            )}
            {storage.persistNote}
          </p>
        ) : showPersistHelp ? (
          <p className="storage-hint storage-persist-help">{PERSIST_HELP}</p>
        ) : null}
      </section>

      <section className="storage-block" aria-labelledby="storage-export">
        <h3 className="storage-title" id="storage-export">
          Backup
        </h3>
        <p className="storage-body">
          Downloads a verified <code>.zip</code> backup of your schedule, notes, and habits.
        </p>

        <p className="storage-last">
          Last backup: <strong>{storage.lastExportLabel}</strong>
          {lastExportAt === null ? null : (
            <span className="storage-last-when"> · {lastExportAt}</span>
          )}
        </p>

        <div className="storage-actions">
          <button
            type="button"
            className={BTN_P}
            onClick={storage.runExport}
            disabled={storage.exportBusy}
            ref={exportNowRef}
          >
            {storage.exportBusy ? 'Exporting…' : 'Export now'}
          </button>
        </div>

        {storage.exportNote === null ? null : (
          <p className="storage-note" role="status">
            {storage.exportNote}
          </p>
        )}
        {storage.exportError === null ? null : (
          <p className="storage-error" role="alert">
            Export failed: {storage.exportError}
          </p>
        )}
        {storage.preferencesWritable ? null : (
          <p className="storage-warn">
            This browser cannot save preferences, so the last export time resets on reload.
          </p>
        )}

        {calendarSnapshot === undefined ? null : (
          <div className="storage-calendar">
            <h4 className="storage-subtitle">Calendar snapshot</h4>
            <p className="storage-body">
              One-way snapshot for Google, Apple, or Outlook Calendar.
            </p>
            <div className="storage-actions">
              <button
                type="button"
                className="storage-action"
                onClick={calendarSnapshot.onExport}
                disabled={!canSnapshot}
              >
                {snapshotLabel}
              </button>
            </div>
            {canSnapshot ? null : (
              <p className="storage-hint">{snapshotBlockedReason}</p>
            )}
            {calendarSnapshot.note ? (
              <p className="storage-note" role="status">
                {calendarSnapshot.note}
              </p>
            ) : null}
          </div>
        )}

        {storage.supportsFolder ? (
          <div className="storage-folder">
            <h4 className="storage-subtitle">Automatic backup</h4>
            <p className="storage-body">
              {storage.folder === 'granted' && !storage.autoBackupEnabled
                ? 'Automatic backup is turned off.'
                : FOLDER_SENTENCE[storage.folder]}
            </p>
            {storage.folderName === null ? null : (
              <p className="storage-fact-line">
                Folder: <strong>{storage.folderName}</strong>
              </p>
            )}
            <label className="storage-toggle" htmlFor="storage-auto-backup">
              <input
                id="storage-auto-backup"
                type="checkbox"
                role="switch"
                checked={storage.autoBackupEnabled}
                onChange={(event) => storage.setAutoBackupEnabled(event.target.checked)}
              />
              <span>Auto-backup</span>
            </label>
            <fieldset className="storage-modes" disabled={!storage.autoBackupEnabled}>
              <legend className="storage-file-label">Backup mode</legend>
              <label className="storage-mode">
                <input
                  type="radio"
                  name="storage-backup-mode"
                  checked={storage.backupMode === 'stack'}
                  onChange={() => storage.setBackupMode('stack')}
                />
                <span>Keep daily history ({storage.backupsKept})</span>
              </label>
              <label className="storage-mode">
                <input
                  type="radio"
                  name="storage-backup-mode"
                  checked={storage.backupMode === 'overwrite'}
                  onChange={() => storage.setBackupMode('overwrite')}
                />
                <span>Overwrite single file</span>
              </label>
            </fieldset>
            <p className="storage-hint">
              {storage.backupMode === 'overwrite' ? (
                <>
                  Saves <code>backup-latest.zip</code> once per day, overwriting the previous
                  file.
                </>
              ) : (
                <>
                  Saves <code>backup-YYYY-MM-DD.zip</code> once per day (keeps the last{' '}
                  {storage.backupsKept}).
                </>
              )}
            </p>
            <div className="storage-actions">
              {storage.folder === 'none' || storage.folder === 'unsupported' ? null : (
                <button
                  type="button"
                  className="storage-action"
                  onClick={storage.reauthorise}
                  disabled={storage.folder === 'asking' || storage.folder === 'granted'}
                >
                  Re-authorise backup folder
                </button>
              )}
              <button
                type="button"
                className={BTN_Q}
                onClick={storage.chooseFolder}
                disabled={storage.folder === 'asking'}
              >
                {storage.folderName === null ? 'Choose backup folder' : 'Choose another folder'}
              </button>
            </div>
            {storage.autoExportNote === null ? null : (
              <p className="storage-note" role="status">
                {storage.autoExportNote}
              </p>
            )}
          </div>
        ) : storage.nudge ? (
          <div className="storage-nudge" role="note">
            <p className="storage-body">
              {storage.nudgeDays === null
                ? 'Back up occasionally so browser cleanup cannot erase your data.'
                : `It has been ${storage.nudgeDays} days since your last backup.`}
            </p>
            <div className="storage-actions">
              <button
                type="button"
                className={BTN_P}
                onClick={storage.runExport}
              >
                Export now
              </button>
              <button
                type="button"
                className={BTN_Q}
                onClick={() => {
                  storage.snooze();
                  exportNowRef.current?.focus();
                }}
              >
                Not for two weeks
              </button>
            </div>
          </div>
        ) : null}
      </section>

      <section className="storage-block" aria-labelledby="storage-import">
        <h3 className="storage-title" id="storage-import">
          Restore from backup
        </h3>
        <p className="storage-body">
          Verified before replacing anything currently on this device.
        </p>

        <div className="storage-file-field">
          <label className="storage-file-drop">
            <span className="storage-file-drop-title">
              {storage.importPreview === null
                ? 'Choose verified .zip backup'
                : storage.importPreview.filename}
            </span>
            <span className="storage-file-drop-caption">
              {storage.importPreview === null
                ? 'Drop a .zip archive here or click to browse'
                : 'Click to choose a different archive'}
            </span>
            <input
              id="storage-archive-file"
              type="file"
              aria-describedby="storage-file-keys"
              accept=".zip,application/zip"
              className="storage-file-input"
              ref={fileInputRef}
              disabled={storage.importBusy}
              onChange={(event) => storage.proposeImport(event.target.files?.[0] ?? null)}
            />
          </label>
          <FieldHint id="storage-file-keys">
            Verified before any data changes. Esc leaves this control.
          </FieldHint>
        </div>

        {storage.importBusy ? (
          <p className="storage-note" role="status">
            {storage.importStage === 'replacing'
              ? 'Replacing local data…'
              : 'Checking backup archive…'}
          </p>
        ) : null}

        {storage.importPreview === null ? null : (
          <div className="storage-preview" ref={previewRef} tabIndex={-1}>
            <p className="storage-fact-line">
              Incoming: <strong>{eventCountLabel(storage.importPreview.eventCount)}</strong> ·{' '}
              {formatSpan(storage.importPreview.firstTs, storage.importPreview.lastTs)}
            </p>
            <p className="storage-fact-line">
              Current: <strong>{eventCountLabel(facts?.eventCount ?? 0)}</strong> ·{' '}
              {formatSpan(facts?.firstDay ?? null, facts?.lastDay ?? null)}
            </p>
            <p className="storage-hint">
              Saved {formatWhen(storage.importPreview.exportedAt) ?? 'unknown time'} ·{' '}
              {storage.importPreview.filename}
            </p>
            <div className="storage-actions">
              <button
                type="button"
                className={BTN_D}
                onClick={storage.confirmImport}
                disabled={storage.importBusy}
              >
                Replace everything · {eventCountLabel(storage.importPreview.eventCount)}
              </button>
              <button
                type="button"
                className={BTN_Q}
                onClick={() => {
                  storage.cancelImport();
                  fileInputRef.current?.focus();
                }}
                disabled={storage.importStage === 'replacing'}
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {storage.importNote === null ? null : (
          <p className="storage-note" role="status">
            {storage.importNote}
          </p>
        )}
        {storage.importError === null ? null : (
          <p className="storage-error" role="alert">
            Import refused: {storage.importError}
          </p>
        )}
      </section>

      <section className="storage-block storage-wipe" aria-labelledby="storage-wipe">
        <h3 className="storage-title" id="storage-wipe">
          Reset
        </h3>
        <p className="storage-body">
          Permanently deletes all local data in this browser. There is no undo.
        </p>

        <div className="storage-actions">
          <button
            type="button"
            className={BTN_Q}
            onClick={storage.runExport}
            disabled={storage.exportBusy}
          >
            Export first
          </button>
        </div>

        <label className="storage-file storage-confirm" htmlFor="storage-wipe-confirm">
          <span className="storage-file-label">
            Type <code>{WIPE_WORD}</code> to confirm
          </span>
          <input
            id="storage-wipe-confirm"
            type="text"
            value={storage.wipeTyped}
            autoComplete="off"
            spellCheck={false}
            aria-describedby="storage-wipe-hint"
            onChange={(event) => storage.setWipeTyped(event.target.value)}
          />
        </label>
        <p className="storage-hint" id="storage-wipe-hint">
          Lowercase, no spaces. Esc leaves the box.
        </p>

        <div className="storage-actions">
          <button
            type="button"
            className={BTN_D}
            onClick={() => setWipeOpen(true)}
            disabled={!storage.wipeReady || storage.wipeBusy}
          >
            Wipe all local data
          </button>
        </div>

      </section>

      <WipeConfirmDialog
        open={wipeOpen}
        onOpenChange={(next) => {
          if (!storage.wipeBusy) setWipeOpen(next);
        }}
        storage={storage}
        {...(syncWipe ? { syncWipe } : {})}
      />
    </div>
  );
}

export type WipeMode = 'unlink-local' | 'wipe-all';

export type WipeDialogStorage = Pick<
  StorageEngine,
  'facts' | 'wipeBusy' | 'wipeError' | 'wipe'
>;

export function wipeAlertText(
  syncError: string | null,
  wipeError: string | null,
  syncDone: 'remote' | 'unlink' | null,
): string | null {
  if (syncError !== null) return `${syncError} Nothing was wiped.`;
  if (wipeError === null) return null;
  return syncDone
    ? `${syncDone === 'remote' ? 'Remote mailbox deleted' : 'Device unlinked'}; local data remains (${wipeError}).`
    : `Wipe failed: ${wipeError}`;
}

export function WipeConfirmDialog({
  open,
  onOpenChange,
  storage,
  syncWipe,
  defaultMode = 'unlink-local',
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly storage: WipeDialogStorage;
  readonly syncWipe?: SyncWipeControl;
  readonly defaultMode?: WipeMode;
}) {
  const facts = storage.facts;
  const syncPaired = Boolean(syncWipe?.paired);
  const [mode, setMode] = useState<WipeMode>(defaultMode);
  const [remoteConfirm, setRemoteConfirm] = useState('');
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [syncDone, setSyncDone] = useState<'remote' | 'unlink' | null>(null);

  useEffect(() => {
    if (open) {
      setMode(defaultMode);
      setRemoteConfirm('');
      setSyncError(null);
      setSyncDone(null);
    }
  }, [open, defaultMode]);

  const busy = storage.wipeBusy || syncBusy;
  const remoteReady = remoteConfirm === WIPE_WORD;
  const confirmDisabled = busy || (syncPaired && mode === 'wipe-all' && !remoteReady);
  const alertText = wipeAlertText(syncError, storage.wipeError, syncDone);

  const handleConfirm = async (): Promise<void> => {
    if (confirmDisabled) return;
    if (!syncPaired || !syncWipe) {
      storage.wipe();
      return;
    }
    setSyncBusy(true);
    setSyncError(null);
    try {
      if (!syncDone) {
        const all = mode === 'wipe-all';
        await (all ? syncWipe.onDeleteRemoteAndUnlink() : syncWipe.onUnlink());
        setSyncDone(all ? 'remote' : 'unlink');
      }
      storage.wipe();
    } catch (error) {
      setSyncError(error instanceof Error ? error.message : String(error));
    } finally {
      setSyncBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => onOpenChange(next)}
      dismissible={!busy}
    >
      <DialogBackdrop className="storage-dialog-backdrop" />
      <DialogContent
        className="storage-dialog"
        initialFocus="#storage-wipe-cancel"
      >
        <DialogTitle className="storage-dialog-title">
          {syncPaired ? 'Unlink or wipe synced data?' : 'Delete all local data?'}
        </DialogTitle>
        <DialogDescription className="storage-dialog-desc">
          {syncPaired
            ? 'Choose how to wipe this paired device.'
            : `Permanently deletes ${
                facts === null
                  ? 'all local data stored in this browser'
                  : eventCountLabel(facts.eventCount)
              }. There is no undo.`}
        </DialogDescription>
        {syncPaired ? (
          <fieldset className="storage-wipe-modes" disabled={busy}>
            <legend className="visually-hidden">Wipe mode</legend>
            {(
              [
                ['unlink-local', 'Unlink this device & wipe local data', 'Keeps remote mailbox.', ''],
                ['wipe-all', 'Wipe synced copy & all devices', 'Deletes remote mailbox.', ' storage-wipe-option-danger'],
              ] as const
            ).map(([value, title, desc, extra]) => (
              <label
                key={value}
                className={`storage-wipe-option${extra}`}
                data-selected={mode === value ? 'true' : undefined}
              >
                <input
                  type="radio"
                  name="storage-wipe-mode"
                  value={value}
                  checked={mode === value}
                  onChange={() => {
                    setMode(value);
                    setSyncError(null);
                  }}
                />
                <span className="storage-wipe-option-copy">
                  <span className="storage-wipe-option-title">{title}</span>
                  <span className="storage-wipe-option-desc">{desc}</span>
                </span>
              </label>
            ))}
            {mode === 'wipe-all' ? (
              <label className="storage-file storage-confirm" htmlFor="storage-remote-wipe-confirm">
                <span className="storage-file-label">
                  Type <code>{WIPE_WORD}</code> to confirm
                </span>
                <input
                  id="storage-remote-wipe-confirm"
                  type="text"
                  value={remoteConfirm}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy}
                  onChange={(event) => setRemoteConfirm(event.target.value)}
                />
              </label>
            ) : null}
          </fieldset>
        ) : null}
        {alertText === null ? null : (
          <p className="storage-error" role="alert">
            {alertText}
          </p>
        )}
        <div className="storage-actions storage-dialog-actions">
          <DialogClose
            id="storage-wipe-cancel"
            className={BTN_Q}
            disabled={busy}
          >
            Cancel
          </DialogClose>
          <button
            type="button"
            className={BTN_D}
            onClick={() => void handleConfirm()}
            disabled={confirmDisabled}
          >
            {busy
              ? 'Wiping…'
              : syncPaired
                ? mode === 'wipe-all'
                  ? 'Wipe everywhere'
                  : 'Unlink & wipe'
                : 'Delete everything permanently'}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Move focus to the drawer's trigger when a banner button removes the banner
 * it sat in. The trigger is the stable control the banner belongs to, so a
 * keyboard user is not dropped at the top of the document.
 */
function focusTrigger(): void {
  if (typeof document === 'undefined') return;
  document.querySelector<HTMLElement>('.shell-storage-trigger')?.focus();
}

/**
 * The two things the shell has to say outside the panel: the backup folder
 * needs permission again, or it has been two weeks and there is no folder to
 * write to on this browser. Both are one line and one button, and neither
 * blocks the page: a backup is important, not urgent.
 */
export function StorageBanners({ storage }: StoragePanelProps) {
  if (storage.supportsFolder) {
    if (storage.folder !== 'needs-permission' && storage.folder !== 'denied') return null;
    return (
      <div className="storage-banner">
        <span className="storage-banner-text" role="status">
          {`${
            storage.folder === 'denied'
              ? 'The backup folder refused permission'
              : `The browser has forgotten permission for “${storage.folderName ?? 'the backup folder'}”`
          }, so automatic backups are paused.`}
        </span>
        <span className="storage-banner-actions">
          <button
            type="button"
            className="storage-action"
            onClick={() => {
              storage.reauthorise();
              focusTrigger();
            }}
          >
            Re-authorise backup folder
          </button>
          <button
            type="button"
            className={BTN_Q}
            onClick={() => {
              storage.chooseFolder();
              focusTrigger();
            }}
          >
            Choose another folder
          </button>
        </span>
      </div>
    );
  }

  if (!storage.nudge) return null;
  return (
    <div className="storage-banner">
      <span className="storage-banner-text" role="status">
        {`${storage.lastExportLabel === 'never' ? 'No export yet' : `Last export ${storage.lastExportLabel}`}. A cleared browser takes every event with it.`}
      </span>
      <span className="storage-banner-actions">
        <button
          type="button"
          className={BTN_P}
          onClick={storage.runExport}
        >
          Export now
        </button>
        <button
          type="button"
          className={BTN_Q}
          onClick={() => {
            storage.snooze();
            focusTrigger();
          }}
        >
          Not for two weeks
        </button>
      </span>
    </div>
  );
}
