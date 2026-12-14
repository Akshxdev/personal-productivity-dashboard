import { useEffect, useRef } from 'react';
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
  reading: 'Asking the browser whether it will keep this data…',
  persisted: 'The browser has promised to keep this data when space is short.',
  'best-effort': 'The browser may delete this data if the disk fills.',
  unsupported: 'This browser cannot promise to keep data, so clearing it deletes it.',
  asking: 'Waiting for the browser to answer…',
};

const FOLDER_SENTENCE: Record<StorageEngine['folder'], string> = {
  unsupported: 'This browser cannot write to a folder you choose.',
  none: 'No backup folder yet.',
  granted: 'Backing up into the folder you chose.',
  'needs-permission': 'The browser has forgotten the permission for the backup folder.',
  denied: 'Permission to write to the backup folder was refused.',
  asking: 'Waiting for the browser…',
};

/** A local timestamp, to the minute: enough to tell two exports apart. */
export function formatWhen(iso: string | null): string | null {
  if (iso === null) return null;
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  return new Intl.DateTimeFormat(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(at);
}

/** The span a log covers, so an import can be compared with what it replaces. */
export function formatSpan(first: string | null, last: string | null): string {
  if (first === null || last === null) return 'no events yet';
  const from = new Date(first);
  const to = new Date(last);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return 'unreadable dates';
  const day = new Intl.DateTimeFormat(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
  const firstDay = day.format(from);
  const lastDay = day.format(to);
  return firstDay === lastDay ? firstDay : `${firstDay} → ${lastDay}`;
}

export interface StoragePanelProps {
  readonly storage: StorageEngine;
}

export function StoragePanel({ storage }: StoragePanelProps) {
  const facts = storage.facts;
  const persistStatusRef = useRef<HTMLParagraphElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const exportNowRef = useRef<HTMLButtonElement>(null);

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
      ? 'Reading the record…'
      : storage.factsState === 'unavailable'
        ? `The record could not be read: ${storage.factsError ?? 'the data worker did not answer'}`
        : facts === null
          ? 'Not read yet.'
          : facts.eventCount === 0
            ? 'No events yet.'
            : `${facts.eventCount} events, to seq ${facts.lastSeq}`;

  const lastExportAt = formatWhen(storage.preferences.lastExportAt);

  return (
    <div className="storage-panel" data-testid="storage-panel">
      <p className="storage-lede">
        Everything here lives in this browser, on this device. There is no account,
        no server and no sync.
      </p>

      <section className="storage-block" aria-labelledby="storage-where">
        <h3 className="storage-title" id="storage-where">
          Where it lives
        </h3>
        <p className="storage-body">
          IndexedDB in this browser&rsquo;s profile, under this page&rsquo;s address,
          with a SQLite view rebuilt from it every time the page opens. It is not in
          a file you can find in a folder.
        </p>
        <dl className="storage-facts">
          <div className="storage-fact">
            <dt>Record</dt>
            <dd>{countSentence}</dd>
          </div>
          <div className="storage-fact">
            <dt>Covers</dt>
            <dd>
              {facts === null ? '—' : formatSpan(facts.firstDay, facts.lastDay)}
            </dd>
          </div>
          <div className="storage-fact">
            <dt>Space used</dt>
            <dd>
              {storage.usageBytes === 0 && facts !== null && facts.eventCount > 0
                ? 'Estimate unavailable'
                : `${formatBytes(storage.usageBytes)}${
                    storage.quotaBytes === null ? '' : ` of ${formatBytes(storage.quotaBytes)}`
                  }`}
            </dd>
          </div>
        </dl>
        <p className="storage-warn">
          Clearing this site&rsquo;s data, clearing browsing data, or uninstalling the
          browser deletes every event. An export is the only copy that survives it.
        </p>
      </section>

      <section className="storage-block" aria-labelledby="storage-keep">
        <h3 className="storage-title" id="storage-keep">
          Kept on this device
        </h3>
        <p
          className="storage-body"
          data-persist={storage.persist}
          ref={persistStatusRef}
          tabIndex={-1}
        >
          {PERSIST_SENTENCE[storage.persist]}
        </p>
        {storage.persist === 'best-effort' && storage.supportsPersist ? (
          <button
            type="button"
            className="storage-action"
            onClick={storage.requestPersist}
          >
            Ask the browser to keep it
          </button>
        ) : null}
      </section>

      <section className="storage-block" aria-labelledby="storage-export">
        <h3 className="storage-title" id="storage-export">
          Export
        </h3>
        <p className="storage-body">
          One <code>.zip</code>: <code>events.jsonl</code>, <code>state.sqlite</code>,
          and a <code>manifest.json</code> with the counts and a SHA-256 of each file.
          The page checks the archive&rsquo;s own bytes before it hands you the file.
        </p>

        <p className="storage-last">
          Last export: <strong>{storage.lastExportLabel}</strong>
          {lastExportAt === null ? null : (
            <span className="storage-last-when"> · {lastExportAt}</span>
          )}
        </p>

        <div className="storage-actions">
          <button
            type="button"
            className="storage-action"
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
            This browser will not remember when you last exported, so the line above
            will read &ldquo;never&rdquo; next time.
          </p>
        )}

        {storage.supportsFolder ? (
          <div className="storage-folder">
            <h4 className="storage-subtitle">Automatic backup</h4>
            <p className="storage-body">{FOLDER_SENTENCE[storage.folder]}</p>
            {storage.folderName === null ? null : (
              <p className="storage-fact-line">
                Folder: <strong>{storage.folderName}</strong>
              </p>
            )}
            <p className="storage-hint">
              Once a day, on the first open of the day, whenever the record is not
              empty, into <code>backup-YYYY-MM-DD.zip</code>. The last{' '}
              {storage.backupsKept} are kept.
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
                className="storage-action storage-action-quiet"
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
                ? 'A backup is the only copy that survives a cleared browser; this one cannot write to a folder by itself.'
                : `It has been ${storage.nudgeDays} days. A backup is the only copy that survives a cleared browser; this one cannot write to a folder by itself.`}
            </p>
            <div className="storage-actions">
              <button type="button" className="storage-action" onClick={storage.runExport}>
                Export now
              </button>
              <button
                type="button"
                className="storage-action storage-action-quiet"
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
          Import
        </h3>
        <p className="storage-body">
          Replaces everything with an archive&rsquo;s record. The file is checked
          first — its hashes, its counts, its seq order and its database header — and
          a file that fails any check is refused without touching what is here. Every
          other open tab reloads, so no tab keeps drawing a record that is gone.
        </p>

        <div className="storage-file-field">
          <label className="storage-file">
            <span className="storage-file-label">Choose an archive</span>
            <input
              id="storage-archive-file"
              type="file"
              aria-describedby="storage-file-keys"
              accept=".zip,application/zip"
              ref={fileInputRef}
              disabled={storage.importBusy}
              onChange={(event) => storage.proposeImport(event.target.files?.[0] ?? null)}
            />
          </label>
          <FieldHint id="storage-file-keys">
            Choosing opens the file picker; the archive is checked before anything is
            replaced. Esc leaves this control.
          </FieldHint>
        </div>

        {storage.importBusy ? (
          <p className="storage-note" role="status">
            {storage.importStage === 'replacing'
              ? 'Replacing the record…'
              : 'Reading and checking the archive…'}
          </p>
        ) : null}

        {storage.importPreview === null ? null : (
          <div className="storage-preview" ref={previewRef} tabIndex={-1}>
            <p className="storage-fact-line">
              Incoming: <strong>{storage.importPreview.eventCount} events</strong>, to
              seq {storage.importPreview.lastSeq} ·{' '}
              {formatSpan(storage.importPreview.firstTs, storage.importPreview.lastTs)}
            </p>
            <p className="storage-fact-line">
              Now: <strong>{facts?.eventCount ?? 0} events</strong>, to seq{' '}
              {facts?.lastSeq ?? 0} · {formatSpan(facts?.firstDay ?? null, facts?.lastDay ?? null)}
            </p>
            <p className="storage-hint">
              Written {formatWhen(storage.importPreview.exportedAt) ?? 'at an unknown time'} by{' '}
              {storage.importPreview.filename}.
            </p>
            <div className="storage-actions">
              <button
                type="button"
                className="storage-action storage-action-danger"
                onClick={storage.confirmImport}
                disabled={storage.importBusy}
              >
                Replace everything · {storage.importPreview.eventCount} events
              </button>
              <button
                type="button"
                className="storage-action storage-action-quiet"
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
          Wipe all local data
        </h3>
        <p className="storage-body">
          Deletes every event and the checkpoint in this browser. There is no undo. A
          backup taken first is the only way back.
        </p>

        <div className="storage-actions">
          <button
            type="button"
            className="storage-action storage-action-quiet"
            onClick={storage.runExport}
            disabled={storage.exportBusy}
          >
            Export first
          </button>
        </div>

        <label className="storage-file storage-confirm">
          <span className="storage-file-label">
            Type <code>{WIPE_WORD}</code> to confirm
          </span>
          <input
            type="text"
            value={storage.wipeTyped}
            autoComplete="off"
            spellCheck={false}
            aria-describedby="storage-wipe-hint"
            onChange={(event) => storage.setWipeTyped(event.target.value)}
          />
        </label>
        <p className="storage-hint" id="storage-wipe-hint">
          The button stays disabled until the word matches exactly: lower case, no
          spaces. Letters type here; Esc leaves the box.
        </p>

        <div className="storage-actions">
          <button
            type="button"
            className="storage-action storage-action-danger"
            onClick={storage.wipe}
            disabled={!storage.wipeReady || storage.wipeBusy}
          >
            {storage.wipeBusy ? 'Wiping…' : 'Wipe all local data'}
          </button>
        </div>

        {storage.wipeError === null ? null : (
          <p className="storage-error" role="alert">
            Wipe failed: {storage.wipeError}
          </p>
        )}
      </section>
    </div>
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
          {storage.folder === 'denied'
            ? 'The backup folder refused permission, so automatic backups are paused.'
            : `The browser has forgotten permission for “${storage.folderName ?? 'the backup folder'}”, so automatic backups are paused.`}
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
            className="storage-action storage-action-quiet"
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
        {storage.lastExportLabel === 'never'
          ? 'No export yet. A cleared browser takes every event with it.'
          : `Last export ${storage.lastExportLabel}. A cleared browser takes every event with it.`}
      </span>
      <span className="storage-banner-actions">
        <button type="button" className="storage-action" onClick={storage.runExport}>
          Export now
        </button>
        <button
          type="button"
          className="storage-action storage-action-quiet"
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
