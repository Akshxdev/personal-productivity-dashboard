/**
 * A minimal ZIP, written by hand: method 0 (stored), CRC-32, one central
 * directory. No library, no compression, no extra fields.
 *
 * The archive in #28 is a backup, not a build artefact. Storing the files
 * uncompressed keeps the writer and the reader small enough to read in one
 * sitting, and keeps the failure modes honest: a truncated file is caught by
 * the central directory's bounds, a corrupted one by the CRC, and a file
 * another tool wrote with deflate is refused by name instead of decoded
 * wrongly. `state.sqlite` is already compact; the JSONL gains little from
 * deflate at the size a person's log reaches.
 *
 * The layout, once, so the code below reads:
 *
 *   local header   30 bytes + name, then the file bytes
 *   central dir    signature 0x02014b50, 46 bytes + name, one per file
 *   end record     signature 0x06054b50, 22 bytes, at the very end
 */

/** A refused archive. The message is a sentence a person can act on. */
export class ZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipError';
  }
}

export interface ZipEntry {
  /** The path inside the archive. `/` separates, and it must be non-empty. */
  readonly name: string;
  readonly bytes: Uint8Array;
}

const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const END_SIGNATURE = 0x06054b50;
const LOCAL_HEADER_BYTES = 30;
const CENTRAL_HEADER_BYTES = 46;
const END_RECORD_BYTES = 22;
/** The end record is followed by a comment of at most 65,535 bytes. */
const MAX_COMMENT_BYTES = 0xffff;
/** ZIP stores sizes as 32-bit fields. One archive, one memory budget. */
export const MAX_ARCHIVE_BYTES = 0xffffffff;
/**
 * A backup holds three files. Reading far more entries than that only gives a
 * malformed archive more headers to point at the same bytes, so keep a small
 * ceiling that still leaves room for archive tools that add metadata.
 */
export const MAX_ZIP_ENTRIES = 64;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

/** CRC-32, as ZIP defines it: reflected, polynomial 0xedb88320, pre/post XOR. */
export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc = (CRC_TABLE[(crc ^ bytes[index]!) & 0xff]! ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * MS-DOS time and date, which is what a ZIP header carries. Two-second
 * resolution, and 1980 is the earliest year the format can write.
 */
function dosStamp(at: Date): { time: number; date: number } {
  const year = Math.min(Math.max(at.getFullYear(), 1980), 2107);
  const date = ((year - 1980) << 9) | ((at.getMonth() + 1) << 5) | at.getDate();
  const time =
    (at.getHours() << 11) | (at.getMinutes() << 5) | Math.floor(at.getSeconds() / 2);
  return { time, date };
}

function writeU16(view: DataView, offset: number, value: number): void {
  view.setUint16(offset, value & 0xffff, true);
}

function writeU32(view: DataView, offset: number, value: number): void {
  view.setUint32(offset, value >>> 0, true);
}

export interface CreateZipOptions {
  /** The modified time written on every entry. Defaults to now. */
  readonly modifiedAt?: Date;
}

/**
 * Write the entries into one archive. An empty list writes a valid empty
 * archive — a legal ZIP with no files — because "there is nothing to back up"
 * is a state the page must be able to hand over without inventing a file.
 */
export function createZip(
  entries: readonly ZipEntry[],
  options: CreateZipOptions = {},
): Uint8Array {
  const encoder = new TextEncoder();
  const stamp = dosStamp(options.modifiedAt ?? new Date());

  const names: Uint8Array[] = [];
  const contents: Uint8Array[] = [];
  const crcs: number[] = [];
  let localBytes = 0;
  let centralBytes = 0;

  for (const entry of entries) {
    if (entry.name === '') throw new ZipError('A file in the archive has no name.');
    const name = encoder.encode(entry.name);
    const bytes = entry.bytes;
    if (localBytes + LOCAL_HEADER_BYTES + name.length + bytes.length > MAX_ARCHIVE_BYTES) {
      throw new ZipError('The archive would be larger than 4 GB, which ZIP cannot write.');
    }
    names.push(name);
    contents.push(bytes);
    crcs.push(crc32(bytes));
    localBytes += LOCAL_HEADER_BYTES + name.length + bytes.length;
    centralBytes += CENTRAL_HEADER_BYTES + name.length;
  }

  if (entries.length > 0xffff) {
    throw new ZipError('The archive would hold more than 65,535 files.');
  }

  const total = localBytes + centralBytes + END_RECORD_BYTES;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  const offsets: number[] = [];
  let cursor = 0;

  for (let index = 0; index < entries.length; index += 1) {
    const name = names[index]!;
    const bytes = contents[index]!;
    const crc = crcs[index]!;
    offsets.push(cursor);

    writeU32(view, cursor, LOCAL_SIGNATURE);
    writeU16(view, cursor + 4, 20); // version needed: 2.0
    writeU16(view, cursor + 6, 0); // flags: no encryption, no data descriptor
    writeU16(view, cursor + 8, 0); // method 0: stored
    writeU16(view, cursor + 10, stamp.time);
    writeU16(view, cursor + 12, stamp.date);
    writeU32(view, cursor + 14, crc);
    writeU32(view, cursor + 18, bytes.length); // compressed
    writeU32(view, cursor + 22, bytes.length); // uncompressed
    writeU16(view, cursor + 26, name.length);
    writeU16(view, cursor + 28, 0); // no extra field
    out.set(name, cursor + LOCAL_HEADER_BYTES);
    out.set(bytes, cursor + LOCAL_HEADER_BYTES + name.length);
    cursor += LOCAL_HEADER_BYTES + name.length + bytes.length;
  }

  const centralStart = cursor;
  for (let index = 0; index < entries.length; index += 1) {
    const name = names[index]!;
    const bytes = contents[index]!;
    const crc = crcs[index]!;

    writeU32(view, cursor, CENTRAL_SIGNATURE);
    writeU16(view, cursor + 4, 20); // version made by: 2.0, MS-DOS
    writeU16(view, cursor + 6, 20); // version needed
    writeU16(view, cursor + 8, 0);
    writeU16(view, cursor + 10, 0);
    writeU16(view, cursor + 12, stamp.time);
    writeU16(view, cursor + 14, stamp.date);
    writeU32(view, cursor + 16, crc);
    writeU32(view, cursor + 20, bytes.length);
    writeU32(view, cursor + 24, bytes.length);
    writeU16(view, cursor + 28, name.length);
    writeU16(view, cursor + 30, 0); // extra
    writeU16(view, cursor + 32, 0); // comment
    writeU16(view, cursor + 34, 0); // disk number
    writeU16(view, cursor + 36, 0); // internal attributes
    writeU32(view, cursor + 38, 0); // external attributes
    writeU32(view, cursor + 42, offsets[index]!);
    out.set(name, cursor + CENTRAL_HEADER_BYTES);
    cursor += CENTRAL_HEADER_BYTES + name.length;
  }

  writeU32(view, cursor, END_SIGNATURE);
  writeU16(view, cursor + 4, 0); // this disk
  writeU16(view, cursor + 6, 0); // disk with the central directory
  writeU16(view, cursor + 8, entries.length);
  writeU16(view, cursor + 10, entries.length);
  writeU32(view, cursor + 12, centralBytes);
  writeU32(view, cursor + 16, centralStart);
  writeU16(view, cursor + 20, 0); // no archive comment

  return out;
}

function readName(bytes: Uint8Array, offset: number, length: number): string {
  return new TextDecoder().decode(bytes.subarray(offset, offset + length));
}

function isUnsafeEntryName(name: string): boolean {
  if (name === '' || name.startsWith('/') || name.includes('\\') || name.includes('\0')) {
    return true;
  }
  return name.split('/').includes('..');
}

/**
 * Read an archive written by `createZip`, and refuse anything else with the
 * reason rather than a decoded guess. Every bound is checked before it is used,
 * so a truncated download fails on its first missing byte instead of throwing a
 * range error from inside a loop.
 */
export function readZip(bytes: Uint8Array): ZipEntry[] {
  if (bytes.length < END_RECORD_BYTES) {
    throw new ZipError('The file is too short to be a .zip archive.');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // The end record is the last thing in the file, but it may carry a comment:
  // scan back over at most 64 KiB for its signature.
  let end = -1;
  const earliest = Math.max(0, bytes.length - END_RECORD_BYTES - MAX_COMMENT_BYTES);
  for (let at = bytes.length - END_RECORD_BYTES; at >= earliest; at -= 1) {
    if (view.getUint32(at, true) === END_SIGNATURE) {
      end = at;
      break;
    }
  }
  if (end < 0) {
    throw new ZipError(
      'The archive is truncated, or this is not a .zip file at all: it has no end record.',
    );
  }

  const entryCount = view.getUint16(end + 10, true);
  const centralSize = view.getUint32(end + 12, true);
  const centralOffset = view.getUint32(end + 16, true);
  const commentLength = view.getUint16(end + 20, true);

  if (entryCount > MAX_ZIP_ENTRIES) {
    throw new ZipError(
      `The archive holds ${entryCount} files, more than the ${MAX_ZIP_ENTRIES} this build reads.`,
    );
  }
  if (end + END_RECORD_BYTES + commentLength !== bytes.length) {
    throw new ZipError(
      'The archive is truncated: bytes are missing after its end record.',
    );
  }
  if (centralOffset + centralSize > end) {
    throw new ZipError(
      'The archive is truncated: its central directory is not all here.',
    );
  }

  const entries: ZipEntry[] = [];
  const seenNames = new Set<string>();
  /** Byte spans already claimed by an entry's local header and data. */
  const seenRanges: Array<{ start: number; end: number }> = [];
  let cursor = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + CENTRAL_HEADER_BYTES > end) {
      throw new ZipError('The archive is truncated inside its central directory.');
    }
    if (view.getUint32(cursor, true) !== CENTRAL_SIGNATURE) {
      throw new ZipError('The archive is malformed: a directory entry is missing.');
    }

    const method = view.getUint16(cursor + 10, true);
    const crc = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const entryCommentLength = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);

    const nameStart = cursor + CENTRAL_HEADER_BYTES;
    if (nameStart + nameLength > end) {
      throw new ZipError('The archive is truncated inside a file name.');
    }
    const name = readName(bytes, nameStart, nameLength);
    cursor = nameStart + nameLength + extraLength + entryCommentLength;

    if (isUnsafeEntryName(name)) {
      throw new ZipError('The archive contains an unsafe file path and cannot be read.');
    }

    if (seenNames.has(name)) {
      throw new ZipError(`The archive lists "${name}" more than once.`);
    }
    seenNames.add(name);

    if (method !== 0) {
      throw new ZipError(
        `"${name}" is compressed with method ${method}. This build only reads stored files.`,
      );
    }

    if (localOffset + LOCAL_HEADER_BYTES > bytes.length) {
      throw new ZipError(`The archive is truncated: "${name}" has no header.`);
    }
    if (view.getUint32(localOffset, true) !== LOCAL_SIGNATURE) {
      throw new ZipError(`The archive is malformed: "${name}" has no header.`);
    }
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + LOCAL_HEADER_BYTES + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > bytes.length) {
      throw new ZipError(`The archive is truncated: "${name}" is cut short.`);
    }
    for (const range of seenRanges) {
      if (localOffset < range.end && range.start < dataEnd) {
        throw new ZipError(
          `The archive is malformed: "${name}" overlaps the bytes of another entry.`,
        );
      }
    }
    seenRanges.push({ start: localOffset, end: dataEnd });
    if (
      readName(bytes, localOffset + LOCAL_HEADER_BYTES, localNameLength) !== name
    ) {
      throw new ZipError(`The archive is malformed: "${name}" does not match its header.`);
    }
    if (compressedSize !== uncompressedSize) {
      throw new ZipError(`"${name}" claims a size its stored bytes cannot have.`);
    }

    const data = bytes.slice(dataStart, dataEnd);
    if (crc32(data) !== crc) {
      throw new ZipError(`"${name}" is corrupted: its checksum does not match.`);
    }
    entries.push({ name, bytes: data });
  }

  return entries;
}

/** The first entry with this name, or `null`. A duplicate name is not merged. */
export function findEntry(
  entries: readonly ZipEntry[],
  name: string,
): Uint8Array | null {
  for (const entry of entries) {
    if (entry.name === name) return entry.bytes;
  }
  return null;
}
