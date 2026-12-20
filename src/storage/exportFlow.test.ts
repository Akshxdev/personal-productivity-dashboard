import { describe, expect, it } from 'vitest';
import type { EventRow } from '../../core/events';
import { buildArchive } from './archive';
import { autoExport, exportNow } from './exportFlow';
import { EMPTY_PREFERENCES, recordAutoExport, recordExport } from './preferences';

/**
 * An export must never be recorded before it happened, and a copy must never be
 * called a backup before it was read back. These tests pin both, with an
 * `exportArchive` that fails on purpose.
 */

const MAGIC = new Uint8Array([
  0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33,
  0x00,
]);
const NOW = new Date(2026, 11, 6, 9, 15, 0);

function stateBytes(): Uint8Array {
  const bytes = new Uint8Array(MAGIC.length + 16);
  bytes.set(MAGIC);
  return bytes;
}

function event(seq: number): EventRow {
  return {
    seq,
    id: `018f0000-0000-7000-8000-${String(seq).padStart(12, '0')}`,
    ts: '2026-12-06T09:00:00.000Z',
    kind: 'block.created',
    payload: '{"dayKey":"2026-12-06"}',
    schema: 1,
  };
}

async function realArchive(events: readonly EventRow[]): Promise<Blob> {
  const bytes = await buildArchive({
    events,
    stateBytes: stateBytes(),
    exportedAt: NOW,
  });
  return new Blob([bytes as unknown as BlobPart], { type: 'application/zip' });
}

describe('Export now', () => {
  it('writes the file, then records the export', async () => {
    const delivered: Array<{ filename: string; bytes: number }> = [];
    const result = await exportNow(EMPTY_PREFERENCES, {
      exportArchive: () => realArchive([event(1), event(2)]),
      now: () => NOW,
      deliver: (bytes, filename) => delivered.push({ filename, bytes: bytes.length }),
    });

    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.filename).toBe('backup-2026-12-06.zip');
    expect(delivered[0]!.bytes).toBeGreaterThan(0);
    // The last-export time is the moment the export ran, and the summary counts
    // what the archive itself says, not what the caller believed.
    expect(result.preferences.lastExportAt).toBe(NOW.toISOString());
    expect(result.summary.eventCount).toBe(2);
    expect(result.summary.lastSeq).toBe(2);
    expect(result.summary.files).toBe(3);
  });

  it('records nothing and delivers nothing when the archive will not verify', async () => {
    const delivered: string[] = [];
    const corrupt = async (): Promise<Blob> => {
      const bytes = new Uint8Array(await (await realArchive([event(1)])).arrayBuffer());
      return new Blob([bytes.subarray(0, 40) as unknown as BlobPart]);
    };

    await expect(
      exportNow(recordExport(EMPTY_PREFERENCES, new Date(2026, 11, 1)), {
        exportArchive: corrupt,
        now: () => NOW,
        deliver: (_bytes, filename) => delivered.push(filename),
      }),
    ).rejects.toThrow(/truncated|too short/i);
    expect(delivered).toEqual([]);
  });

  it('carries the earlier preferences through an export', async () => {
    const before = { ...EMPTY_PREFERENCES, backupFolderName: 'Backups', firstSeenAt: 'x' };
    const result = await exportNow(before, {
      exportArchive: () => realArchive([]),
      now: () => NOW,
      deliver: () => undefined,
    });
    expect(result.preferences.backupFolderName).toBe('Backups');
    expect(result.summary.eventCount).toBe(0);
  });
});

describe('the daily automatic export', () => {
  it('writes once a day and remembers the day', async () => {
    const written: Array<{ name: string; bytes: number }> = [];
    const result = await autoExport(EMPTY_PREFERENCES, {
      exportArchive: () => realArchive([event(1)]),
      now: () => NOW,
      saveBackup: async (name, bytes) => {
        written.push({ name, bytes: bytes.length });
      },
    });

    expect(written).toHaveLength(1);
    expect(written[0]!.name).toBe('backup-2026-12-06.zip');
    expect(result?.preferences.lastAutoExportAt).toBe(NOW.toISOString());
    expect(result?.summary.eventCount).toBe(1);
  });

  it('does nothing when it already ran today', async () => {
    let calls = 0;
    const result = await autoExport(recordAutoExport(EMPTY_PREFERENCES, NOW), {
      exportArchive: () => realArchive([event(1)]),
      now: () => new Date(2026, 11, 6, 22, 0, 0),
      saveBackup: async () => {
        calls += 1;
      },
    });
    expect(result).toBeNull();
    expect(calls).toBe(0);
  });

  it('does not write a backup of an empty record', async () => {
    let calls = 0;
    const result = await autoExport(EMPTY_PREFERENCES, {
      exportArchive: () => realArchive([]),
      now: () => NOW,
      saveBackup: async () => {
        calls += 1;
      },
    });
    expect(result).toBeNull();
    expect(calls).toBe(0);
  });

  it('writes one latest file in overwrite mode', async () => {
    const written: Array<{ name: string; mode: string }> = [];
    const result = await autoExport(
      EMPTY_PREFERENCES,
      {
        exportArchive: () => realArchive([event(1)]),
        now: () => NOW,
        saveBackup: async (name, _bytes, mode) => {
          written.push({ name, mode });
        },
      },
      'overwrite',
    );
    expect(written).toEqual([{ name: 'backup-latest.zip', mode: 'overwrite' }]);
    expect(result?.summary.filename).toBe('backup-latest.zip');
  });

  it('leaves the manual export time alone', async () => {
    const manual = recordExport(EMPTY_PREFERENCES, new Date(2026, 11, 1, 8, 0));
    const result = await autoExport(manual, {
      exportArchive: () => realArchive([event(1)]),
      now: () => NOW,
      saveBackup: async () => undefined,
    });
    expect(result?.preferences.lastExportAt).toBe(manual.lastExportAt);
    expect(result?.preferences.lastAutoExportAt).toBe(NOW.toISOString());
  });
});
