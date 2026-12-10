/**
 * The archive: one `.zip` that is the whole record, and the reader that refuses
 * anything it cannot prove (spec v2, decision 6).
 *
 * Three files, and only three:
 *
 *   events.jsonl   one Event per line, in seq order, exactly as journalled
 *   state.sqlite   the checkpoint the view replayed, so a restore is fast
 *   manifest.json  formatVersion, appVersion, exportedAt, eventCount, lastSeq,
 *                  and the byte length and SHA-256 of each of the two above
 *
 * The manifest is what makes the file checkable rather than merely readable.
 * `readArchive` verifies the hashes, the counts, the seq order and the SQLite
 * magic before it returns anything, so an import never starts from a file that
 * was cut short, edited, or written by a newer build. Nothing here writes: an
 * archive that fails a check is refused with a sentence, and the record it was
 * about to replace is still there.
 *
 * No dependency, no compression: `zip.ts` writes the container, `crypto.subtle`
 * hashes the contents.
 */

import { SUPPORTED_SCHEMA, assertEventRow } from '../../core/events';
import type { EventRow } from '../../core/events';
import { createZip, findEntry, readZip, ZipError } from './zip';
import type { ZipEntry } from './zip';

/** The archive layout this build writes and reads. */
export const ARCHIVE_FORMAT_VERSION = 1;

/** The three names inside the archive. Nothing else is written. */
export const EVENTS_FILE = 'events.jsonl';
export const STATE_FILE = 'state.sqlite';
export const MANIFEST_FILE = 'manifest.json';

const APP_VERSION = '0.1.0';
const REQUIRED_FILES = [EVENTS_FILE, STATE_FILE] as const;

/** The first four bytes of every SQLite 3 database. */
const SQLITE_MAGIC = [0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00];

/** A refused archive. The message is the reason, in a sentence. */
export class ArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArchiveError';
  }
}

export interface ArchiveFile {
  readonly bytes: number;
  /** Lower-case hex SHA-256 of the file's bytes. */
  readonly sha256: string;
}

export interface ArchiveManifest {
  readonly formatVersion: number;
  readonly appVersion: string;
  readonly exportedAt: string;
  readonly eventCount: number;
  readonly lastSeq: number;
  readonly files: Record<string, ArchiveFile>;
}

export interface ArchiveContents {
  readonly manifest: ArchiveManifest;
  readonly events: readonly EventRow[];
  /** The raw `events.jsonl` bytes, so an importer proves the same text again. */
  readonly eventsBytes: Uint8Array;
  readonly stateBytes: Uint8Array;
}

export interface BuildArchiveInput {
  /** The log, in seq order. */
  readonly events: readonly EventRow[];
  /** The checkpoint bytes: `exportState()` over the worker or the service. */
  readonly stateBytes: Uint8Array;
  /** Overridable so a test can pin the archive it builds. */
  readonly exportedAt?: Date;
  readonly appVersion?: string;
}

function toHex(digest: ArrayBuffer): string {
  let hex = '';
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new ArchiveError(
      'This browser cannot hash a file, so it cannot write an archive it can verify.',
    );
  }
  return toHex(await subtle.digest('SHA-256', bytes as unknown as BufferSource));
}

/** One line per Event. `payload` stays the JSON text the journal stored. */
export function eventsToJsonl(events: readonly EventRow[]): string {
  if (events.length === 0) return '';
  const lines = events.map((event) =>
    JSON.stringify({
      seq: event.seq,
      id: event.id,
      ts: event.ts,
      kind: event.kind,
      payload: event.payload,
      schema: event.schema,
    }),
  );
  return `${lines.join('\n')}\n`;
}

/** `backup-2026-12-06.zip`, in the person's local calendar day. */
export function archiveFilename(at: Date): string {
  const month = `${at.getMonth() + 1}`.padStart(2, '0');
  const day = `${at.getDate()}`.padStart(2, '0');
  return `backup-${at.getFullYear()}-${month}-${day}.zip`;
}

/**
 * Build the archive and return its bytes. The manifest is computed from the
 * bytes that go into the zip, not from the caller's numbers, so a manifest can
 * never describe a file the archive does not hold.
 */
export async function buildArchive(input: BuildArchiveInput): Promise<Uint8Array> {
  const at = input.exportedAt ?? new Date();
  const eventsBytes = new TextEncoder().encode(eventsToJsonl(input.events));
  const lastSeq = input.events.reduce(
    (max, event) => (event.seq > max ? event.seq : max),
    0,
  );

  const manifest: ArchiveManifest = {
    formatVersion: ARCHIVE_FORMAT_VERSION,
    appVersion: input.appVersion ?? APP_VERSION,
    exportedAt: at.toISOString(),
    eventCount: input.events.length,
    lastSeq,
    files: {
      [EVENTS_FILE]: {
        bytes: eventsBytes.length,
        sha256: await sha256(eventsBytes),
      },
      [STATE_FILE]: {
        bytes: input.stateBytes.length,
        sha256: await sha256(input.stateBytes),
      },
    },
  };

  const manifestBytes = new TextEncoder().encode(
    `${JSON.stringify(manifest, null, 2)}\n`,
  );

  return createZip(
    [
      { name: MANIFEST_FILE, bytes: manifestBytes },
      { name: EVENTS_FILE, bytes: eventsBytes },
      { name: STATE_FILE, bytes: input.stateBytes },
    ],
    { modifiedAt: at },
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function parseManifest(text: string): ArchiveManifest {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ArchiveError('The archive\'s manifest.json is not JSON.');
  }
  if (!isRecord(value)) {
    throw new ArchiveError('The archive\'s manifest.json is not an object.');
  }

  const { formatVersion, appVersion, exportedAt, eventCount, lastSeq, files } = value;
  if (!isCount(formatVersion) || formatVersion < 1) {
    throw new ArchiveError('The archive does not say which format it is.');
  }
  if (formatVersion > ARCHIVE_FORMAT_VERSION) {
    throw new ArchiveError(
      `The archive was written in format ${formatVersion}; this build reads format ${ARCHIVE_FORMAT_VERSION}. Update the page before importing it.`,
    );
  }
  if (typeof appVersion !== 'string' || appVersion === '') {
    throw new ArchiveError('The archive does not say which build wrote it.');
  }
  if (typeof exportedAt !== 'string' || Number.isNaN(Date.parse(exportedAt))) {
    throw new ArchiveError('The archive does not say when it was written.');
  }
  if (!isCount(eventCount)) {
    throw new ArchiveError('The archive does not say how many events it holds.');
  }
  if (!isCount(lastSeq)) {
    throw new ArchiveError('The archive does not say which seq its log ends at.');
  }
  if (!isRecord(files)) {
    throw new ArchiveError('The archive does not list its files.');
  }

  const parsed: Record<string, ArchiveFile> = {};
  for (const [name, entry] of Object.entries(files)) {
    if (!isRecord(entry) || !isCount(entry.bytes) || !isSha256(entry.sha256)) {
      throw new ArchiveError(`The archive's manifest is malformed for "${name}".`);
    }
    parsed[name] = { bytes: entry.bytes, sha256: entry.sha256 };
  }
  for (const name of REQUIRED_FILES) {
    if (!parsed[name]) {
      throw new ArchiveError(`The archive's manifest does not cover "${name}".`);
    }
  }

  return {
    formatVersion,
    appVersion,
    exportedAt,
    eventCount,
    lastSeq,
    files: parsed,
  };
}

function parseEventLine(line: string, number: number): EventRow {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new ArchiveError(`events.jsonl line ${number} is not JSON.`);
  }
  if (!isRecord(value)) {
    throw new ArchiveError(`events.jsonl line ${number} is not an event.`);
  }
  const { seq, id, ts, kind, payload, schema } = value;
  if (
    typeof seq !== 'number' ||
    typeof id !== 'string' ||
    typeof ts !== 'string' ||
    typeof kind !== 'string' ||
    typeof payload !== 'string' ||
    typeof schema !== 'number'
  ) {
    throw new ArchiveError(`events.jsonl line ${number} is not an event this build reads.`);
  }
  const row: EventRow = { seq, id, ts, kind, payload, schema };
  // One rule for an Event row, wherever it is read: the archive may not accept
  // a row the journal would refuse, or an import could poison the record.
  try {
    assertEventRow(row);
  } catch (error) {
    throw new ArchiveError(
      `events.jsonl line ${number} is not an event this build reads: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (row.schema > SUPPORTED_SCHEMA) {
    throw new ArchiveError(
      `events.jsonl line ${number} uses schema ${row.schema}; this build reads schema ${SUPPORTED_SCHEMA}. Update the page before importing it.`,
    );
  }
  return row;
}

/**
 * Read and prove an archive. Every check happens here, before a caller can act
 * on the result: the zip's own CRC, the manifest's shape, the two SHA-256
 * hashes, the event count and the seq order, and the SQLite header of the
 * checkpoint. The first failure stops the read with its reason.
 */
export async function readArchive(file: Uint8Array): Promise<ArchiveContents> {
  let entries: ZipEntry[];
  try {
    entries = readZip(file);
  } catch (error) {
    if (error instanceof ZipError) throw new ArchiveError(error.message);
    throw error;
  }

  const manifestBytes = findEntry(entries, MANIFEST_FILE);
  if (!manifestBytes) {
    throw new ArchiveError(
      'This file is not an archive from this page: it has no manifest.json.',
    );
  }
  const manifest = parseManifest(new TextDecoder().decode(manifestBytes));

  for (const name of REQUIRED_FILES) {
    const expected = manifest.files[name]!;
    const bytes = findEntry(entries, name);
    if (!bytes) {
      throw new ArchiveError(`The archive is missing "${name}", which its manifest lists.`);
    }
    if (bytes.length !== expected.bytes) {
      throw new ArchiveError(
        `"${name}" is ${bytes.length} bytes, but the manifest says ${expected.bytes}.`,
      );
    }
    if ((await sha256(bytes)) !== expected.sha256) {
      throw new ArchiveError(
        `"${name}" does not match the hash in the manifest, so the file was changed after it was written.`,
      );
    }
  }

  const eventsBytes = findEntry(entries, EVENTS_FILE)!;
  const stateBytes = findEntry(entries, STATE_FILE)!;

  const text = new TextDecoder().decode(eventsBytes);
  const events: EventRow[] = [];
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line === '') continue;
    const event = parseEventLine(line, index + 1);
    const previous = events[events.length - 1];
    if (previous && event.seq !== previous.seq + 1) {
      throw new ArchiveError(
        `events.jsonl jumps from seq ${previous.seq} to ${event.seq}; an import cannot fill a gap.`,
      );
    }
    events.push(event);
  }

  if (manifest.eventCount !== events.length) {
    throw new ArchiveError(
      `The manifest counts ${manifest.eventCount} events, but events.jsonl holds ${events.length}.`,
    );
  }
  const lastSeq = events.length === 0 ? 0 : events[events.length - 1]!.seq;
  if (manifest.lastSeq !== lastSeq) {
    throw new ArchiveError(
      `The manifest ends the log at seq ${manifest.lastSeq}, but events.jsonl ends at ${lastSeq}.`,
    );
  }
  if (events.length > 0 && events[0]!.seq !== 1) {
    throw new ArchiveError(
      `events.jsonl starts at seq ${events[0]!.seq}; a complete log starts at 1.`,
    );
  }

  if (stateBytes.length < SQLITE_MAGIC.length) {
    throw new ArchiveError('state.sqlite is too short to be a database.');
  }
  for (let index = 0; index < SQLITE_MAGIC.length; index += 1) {
    if (stateBytes[index] !== SQLITE_MAGIC[index]) {
      throw new ArchiveError('state.sqlite is not a SQLite 3 database.');
    }
  }

  return { manifest, events, eventsBytes, stateBytes };
}
