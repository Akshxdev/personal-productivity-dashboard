import { describe, expect, it } from 'vitest';
import type { EventRow } from '../../core/events';
import {
  ARCHIVE_FORMAT_VERSION,
  ArchiveError,
  archiveFilename,
  buildArchive,
  EVENTS_FILE,
  eventsToJsonl,
  MANIFEST_FILE,
  readArchive,
  STATE_FILE,
} from './archive';
import { createZip, findEntry, readZip } from './zip';

/**
 * The archive is the copy that survives a wipe, so its tests are about
 * refusing: a hash that does not match, a count that disagrees, a truncated
 * download, a bundle written by a newer build. Every refusal must be a
 * sentence, and every refusal must leave the caller with nothing to import.
 */

const MAGIC = new Uint8Array([
  0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33,
  0x00,
]);

/** Enough of a checkpoint for the header check; the engine owns real replay. */
function sqliteBytes(fill = 32): Uint8Array {
  const bytes = new Uint8Array(MAGIC.length + fill);
  bytes.set(MAGIC, 0);
  for (let index = MAGIC.length; index < bytes.length; index += 1) {
    bytes[index] = index % 251;
  }
  return bytes;
}

function event(seq: number, kind = 'block.created'): EventRow {
  return {
    seq,
    id: `018f0000-0000-7000-8000-${String(seq).padStart(12, '0')}`,
    ts: '2026-12-06T09:00:00.000Z',
    kind,
    payload: JSON.stringify({ dayKey: '2026-12-06', title: `Event ${seq}` }),
    schema: 1,
  };
}

const AT = new Date(2026, 11, 6, 9, 30, 0);

async function archiveOf(events: readonly EventRow[], state = sqliteBytes()) {
  return buildArchive({ events, stateBytes: state, exportedAt: AT });
}

/** Replace one file inside a finished archive, keeping the zip valid. */
async function replaceEntry(
  file: Uint8Array,
  name: string,
  bytes: Uint8Array,
): Promise<Uint8Array> {
  const entries = readZip(file).map((entry) =>
    entry.name === name ? { name, bytes } : entry,
  );
  return createZip(entries);
}

function decode(bytes: Uint8Array | null): string {
  return bytes === null ? '' : new TextDecoder().decode(bytes);
}

describe('building an archive', () => {
  it('writes three files: the log, the checkpoint and the manifest', async () => {
    const file = await archiveOf([event(1), event(2, 'session.started')]);
    const names = readZip(file).map((entry) => entry.name);
    expect(names.sort()).toEqual([EVENTS_FILE, MANIFEST_FILE, STATE_FILE].sort());

    const manifest = JSON.parse(
      decode(findEntry(readZip(file), MANIFEST_FILE)),
    ) as Record<string, unknown>;
    expect(manifest.formatVersion).toBe(ARCHIVE_FORMAT_VERSION);
    expect(manifest.appVersion).toBe('0.1.0');
    expect(manifest.exportedAt).toBe(AT.toISOString());
    expect(manifest.eventCount).toBe(2);
    expect(manifest.lastSeq).toBe(2);
    const files = manifest.files as Record<string, { bytes: number; sha256: string }>;
    expect(files[EVENTS_FILE]!.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(files[STATE_FILE]!.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(files[STATE_FILE]!.bytes).toBe(sqliteBytes().length);
  });

  it('writes one JSON object per line and keeps the payload text', async () => {
    const events = [event(1), event(2)];
    expect(eventsToJsonl(events).split('\n')).toEqual([
      JSON.stringify(events[0]),
      JSON.stringify(events[1]),
      '',
    ]);
    expect(eventsToJsonl([])).toBe('');
  });

  it('round-trips: the reader returns what the writer put in', async () => {
    const events = [event(1), event(2), event(3, 'note.written')];
    const state = sqliteBytes(64);
    const read = await readArchive(await archiveOf(events, state));
    expect(read.manifest.eventCount).toBe(3);
    expect(read.manifest.lastSeq).toBe(3);
    expect(read.events).toEqual(events);
    expect(read.stateBytes).toEqual(state);
  });

  it('builds an archive of an empty record, and reads it back', async () => {
    const read = await readArchive(await archiveOf([]));
    expect(read.events).toEqual([]);
    expect(read.manifest.eventCount).toBe(0);
    expect(read.manifest.lastSeq).toBe(0);
  });

  it('names the file for the day it was written', () => {
    expect(archiveFilename(new Date(2026, 11, 6, 9, 30))).toBe('backup-2026-12-06.zip');
    expect(archiveFilename(new Date(2027, 0, 1, 0, 0))).toBe('backup-2027-01-01.zip');
  });
});

describe('refusing an archive that cannot be trusted', () => {
  it('refuses a hash that does not match', async () => {
    const file = await archiveOf([event(1), event(2)]);
    const events = readZip(file).find((entry) => entry.name === EVENTS_FILE)!;
    const edited = new TextEncoder().encode(
      decode(events.bytes).replace('Event 2', 'Event X'),
    );
    const changed = await replaceEntry(file, EVENTS_FILE, edited);

    await expect(readArchive(changed)).rejects.toThrow(ArchiveError);
    await expect(readArchive(changed)).rejects.toThrow(/does not match the hash/i);
  });

  it('refuses a checkpoint whose bytes were swapped', async () => {
    const file = await archiveOf([event(1)]);
    const swapped = sqliteBytes();
    swapped[20] = swapped[20]! ^ 0xff;
    const changed = await replaceEntry(file, STATE_FILE, swapped);
    await expect(readArchive(changed)).rejects.toThrow(/does not match the hash/i);
  });

  it('refuses a truncated archive', async () => {
    const file = await archiveOf([event(1), event(2), event(3)]);
    const cut = file.subarray(0, Math.floor(file.length * 0.8));
    await expect(readArchive(cut)).rejects.toThrow(ArchiveError);
    await expect(readArchive(cut)).rejects.toThrow(/truncated/i);
  });

  it('refuses bytes that are not an archive at all', async () => {
    await expect(readArchive(new TextEncoder().encode('hello'))).rejects.toThrow(
      ArchiveError,
    );
  });

  it('refuses a zip that is not one of ours', async () => {
    const other = createZip([
      { name: 'notes.txt', bytes: new TextEncoder().encode('hi') },
    ]);
    await expect(readArchive(other)).rejects.toThrow(/no manifest\.json/);
  });

  it('refuses a manifest whose count disagrees with the log', async () => {
    const file = await archiveOf([event(1), event(2)]);
    const manifest = JSON.parse(
      decode(findEntry(readZip(file), MANIFEST_FILE)),
    ) as Record<string, unknown>;
    manifest.eventCount = 5;

    const withWrongCount = await replaceEntry(
      file,
      MANIFEST_FILE,
      new TextEncoder().encode(JSON.stringify(manifest)),
    );
    await expect(readArchive(withWrongCount)).rejects.toThrow(/counts 5 events/i);
  });

  it('refuses a log with a gap in its seq order', async () => {
    const file = await archiveOf([event(1), event(3)]);
    await expect(readArchive(file)).rejects.toThrow(/has seq 3 where 2 was expected/i);
  });

  it('refuses a checkpoint that is not a SQLite database', async () => {
    const state = new TextEncoder().encode('this is not a database, it is a note');
    const file = await archiveOf([event(1)], state);
    await expect(readArchive(file)).rejects.toThrow(/not a SQLite 3 database/i);
  });

  it('refuses an archive written by a newer format', async () => {
    const file = await archiveOf([event(1)]);
    const manifest = JSON.parse(
      decode(findEntry(readZip(file), MANIFEST_FILE)),
    ) as Record<string, unknown>;
    manifest.formatVersion = ARCHIVE_FORMAT_VERSION + 1;
    const newer = await replaceEntry(
      file,
      MANIFEST_FILE,
      new TextEncoder().encode(JSON.stringify(manifest)),
    );
    await expect(readArchive(newer)).rejects.toThrow(/Update the page before importing/i);
  });

  it('refuses a row the journal would not accept, through the same rule', async () => {
    // `buildArchive` writes whatever it is given; the reader is the gate. A
    // schema of 0 passed the old hand-written field checks and must not now.
    const file = await archiveOf([{ ...event(1), schema: 0 }]);
    await expect(readArchive(file)).rejects.toThrow(/not an event this build reads/i);
  });

  it('refuses a manifest that is not JSON', async () => {
    const file = await archiveOf([event(1)]);
    const broken = await replaceEntry(
      file,
      MANIFEST_FILE,
      new TextEncoder().encode('{ not json'),
    );
    await expect(readArchive(broken)).rejects.toThrow(/not valid JSON/);
  });
});
