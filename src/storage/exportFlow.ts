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

export interface ExportDeps {
  /** `api.exportArchive()`: the record as a zip, built by the worker transport. */
  readonly exportArchive: () => Promise<Blob>;
  readonly now: () => Date;
  /** Hand the finished bytes to the browser as a download. */
  readonly deliver: (bytes: Uint8Array, filename: string) => void;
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
): Promise<{ preferences: StoragePreferences; summary: ExportSummary }> {
  const at = deps.now();
  const { bytes, summary } = await verifiedArchive(deps.exportArchive);
  const filename = archiveFilename(at);
  deps.deliver(bytes, filename);
  return {
    preferences: recordExport(preferences, at),
    summary: { ...summary, filename },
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

/**
 * Hand a file to the browser: a Blob, a temporary object URL, one click, and
 * the URL revoked. No server, no upload, no dependency — the same pattern the
 * `.ics` snapshot uses.
 */
export function downloadBytes(bytes: Uint8Array, filename: string): void {
  if (typeof document === 'undefined') return;
  const blob = new Blob([bytes as unknown as BlobPart], { type: 'application/zip' });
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
