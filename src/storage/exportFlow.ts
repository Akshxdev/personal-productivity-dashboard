/**
 * The two ways an export leaves the page: the file a person downloads, and the
 * daily backup written into the folder they chose.
 *
 * Both go through the same three steps, in this order: build the archive,
 * *read it back* to prove the bytes on their way out are the bytes a future
 * import will verify, and only then write them somewhere. A page that says
 * "exported" without that check would be able to promise a copy that is not
 * there, and this surface exists so that it never has to be believed.
 *
 * Both are pure apart from the dependencies handed in, so a test can prove what
 * they write and what they record without a browser.
 */

import { archiveFilename, readArchive } from './archive';
import {
  autoExportedToday,
  LATEST_BACKUP_NAME,
  recordAutoExport,
  recordExport,
} from './preferences';
import type { BackupMode, StoragePreferences } from './preferences';

/** What one export produced, for the sentence the panel shows afterwards. */
export interface ExportSummary {
  readonly filename: string;
  readonly bytes: number;
  readonly files: number;
  readonly eventCount: number;
  readonly lastSeq: number;
  readonly exportedAt: string;
}

/** What the save picker or download fallback did with the bytes. */
export type SaveOutcome = 'saved' | 'cancelled' | 'handed-off';

export interface ExportDeps {
  /** `api.exportArchive()`: the record as a zip, built by the worker transport. */
  readonly exportArchive: () => Promise<Blob>;
  readonly now: () => Date;
  /** Hand the finished bytes to the browser as a download. */
  readonly deliver: (
    bytes: Uint8Array,
    filename: string,
  ) => SaveOutcome | Promise<SaveOutcome>;
}

export interface AutoExportDeps {
  readonly exportArchive: () => Promise<Blob>;
  readonly now: () => Date;
  /** Write the file into the chosen folder, pruning in stack mode. */
  readonly saveBackup: (name: string, bytes: Uint8Array, mode: BackupMode) => Promise<void>;
}

/** The archive, verified from its own bytes. Throws when the check fails. */
export async function verifiedArchive(
  exportArchive: () => Promise<Blob>,
): Promise<{ bytes: Uint8Array; summary: Omit<ExportSummary, 'filename'> }> {
  const blob = await exportArchive();
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const archive = await readArchive(bytes);
  return {
    bytes,
    summary: {
      bytes: bytes.length,
      files: 3,
      eventCount: archive.manifest.eventCount,
      lastSeq: archive.manifest.lastSeq,
      exportedAt: archive.manifest.exportedAt,
    },
  };
}

/**
 * `Export now`: build, verify, hand over, then remember when. The preference is
 * written last, so a download that never happened is never recorded as one.
 */
export async function exportNow(
  preferences: StoragePreferences,
  deps: ExportDeps,
): Promise<{
  preferences: StoragePreferences;
  summary: ExportSummary;
  outcome: 'saved' | 'handed-off';
} | null> {
  const at = deps.now();
  const { bytes, summary } = await verifiedArchive(deps.exportArchive);
  const filename = archiveFilename(at);
  const outcome = await deps.deliver(bytes, filename);
  if (outcome === 'cancelled') return null;
  return {
    preferences: recordExport(preferences, at),
    summary: { ...summary, filename },
    outcome,
  };
}

/**
 * The daily auto-export. It runs at most once per local day and only when the
 * record is not empty: a backup of nothing is a file that says nothing, and it
 * would push a useful backup out of the fourteen the folder keeps.
 *
 * @returns the new preferences and what was written, or `null` when nothing ran.
 */
export async function autoExport(
  preferences: StoragePreferences,
  deps: AutoExportDeps,
  mode: BackupMode = 'stack',
): Promise<{ preferences: StoragePreferences; summary: ExportSummary } | null> {
  const at = deps.now();
  if (autoExportedToday(preferences, at)) return null;

  const { bytes, summary } = await verifiedArchive(deps.exportArchive);
  if (summary.eventCount === 0) return null;

  const filename = mode === 'overwrite' ? LATEST_BACKUP_NAME : archiveFilename(at);
  await deps.saveBackup(filename, bytes, mode);
  return {
    preferences: recordAutoExport(preferences, at),
    summary: { ...summary, filename },
  };
}

function isAbort(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}

/**
 * Save bytes through the browser's save picker where one exists, so a
 * cancelled dialog is a decision rather than a claim that a file was written.
 * Browsers without the picker hand the file to their downloads instead.
 */
export async function saveBytes(
  bytes: Uint8Array,
  filename: string,
  mime: string,
  description: string,
  ext: string,
): Promise<SaveOutcome> {
  const picker = (
    globalThis as {
      showSaveFilePicker?: (options: {
        suggestedName: string;
        types: { description: string; accept: Record<string, string[]> }[];
      }) => Promise<{
        createWritable: () => Promise<{
          write: (data: BufferSource) => Promise<void>;
          close: () => Promise<void>;
        }>;
      }>;
    }
  ).showSaveFilePicker;
  if (typeof picker === 'function') {
    let file;
    try {
      file = await picker({
        suggestedName: filename,
        types: [{ description, accept: { [mime]: [ext] } }],
      });
    } catch (error) {
      if (isAbort(error)) return 'cancelled';
      throw error;
    }
    const writable = await file.createWritable();
    await writable.write(bytes as unknown as BufferSource);
    await writable.close();
    return 'saved';
  }
  downloadBytes(bytes, filename, mime);
  return 'handed-off';
}

/**
 * Hand a file to the browser: a Blob, a temporary object URL, one click, and
 * the URL revoked. No server, no upload, no dependency — the same pattern the
 * `.ics` snapshot uses.
 */
export function downloadBytes(
  bytes: Uint8Array,
  filename: string,
  mime = 'application/zip',
): void {
  if (typeof document === 'undefined') return;
  const blob = new Blob([bytes as unknown as BlobPart], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  globalThis.setTimeout(() => URL.revokeObjectURL(url), 0);
}
