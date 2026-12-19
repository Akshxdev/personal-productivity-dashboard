import { describe, expect, it } from 'vitest';
import { createZip, crc32, findEntry, MAX_ZIP_ENTRIES, readZip, ZipError } from './zip';

/**
 * The container is written by hand, so its tests are about the bytes: a file
 * another tool can open, and a reader that refuses a file that was cut short
 * rather than decoding a guess.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function entry(name: string, text: string) {
  return { name, bytes: encoder.encode(text) };
}

describe('crc32', () => {
  it('matches the published checksums', () => {
    expect(crc32(encoder.encode(''))).toBe(0);
    expect(crc32(encoder.encode('a'))).toBe(0xe8b7be43);
    expect(crc32(encoder.encode('123456789'))).toBe(0xcbf43926);
  });

  it('changes when one byte changes', () => {
    const bytes = encoder.encode('the record');
    const before = crc32(bytes);
    const changed = new Uint8Array(bytes);
    changed[0] = changed[0]! ^ 0x01;
    expect(crc32(changed)).not.toBe(before);
  });
});

describe('the zip writer and reader', () => {
  it('round-trips three files, byte for byte', () => {
    const files = [
      entry('manifest.json', '{"formatVersion":1}'),
      entry('events.jsonl', '{"seq":1}\n{"seq":2}\n'),
      entry('state.sqlite', 'SQLite format 3\u0000 binary-ish \u0001\u0002'),
    ];
    const zip = createZip(files, { modifiedAt: new Date(2026, 11, 6, 9, 30, 0) });

    const read = readZip(zip);
    expect(read.map((item) => item.name)).toEqual([
      'manifest.json',
      'events.jsonl',
      'state.sqlite',
    ]);
    for (const file of files) {
      expect(decoder.decode(findEntry(read, file.name)!)).toBe(decoder.decode(file.bytes));
    }
  });

  it('writes one local header and one directory entry per file', () => {
    const zip = createZip([entry('a.txt', 'one'), entry('b.txt', 'two')]);
    // Two local headers, two central entries, one end record: 4 of each
    // signature, in that order, and the end record's counts agree.
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    let local = 0;
    let central = 0;
    for (let at = 0; at <= zip.length - 4; at += 1) {
      const signature = view.getUint32(at, true);
      if (signature === 0x04034b50) local += 1;
      if (signature === 0x02014b50) central += 1;
    }
    expect(local).toBe(2);
    expect(central).toBe(2);
    expect(view.getUint16(zip.length - 12, true)).toBe(2);
    expect(view.getUint16(zip.length - 2, true)).toBe(0); // no comment
  });

  it('writes a valid archive with no files at all', () => {
    const zip = createZip([], { modifiedAt: new Date(2026, 0, 1) });
    expect(zip.length).toBe(22);
    expect(readZip(zip)).toEqual([]);
  });

  it('keeps an empty file as a file, not as an absence', () => {
    const zip = createZip([entry('events.jsonl', '')]);
    const read = readZip(zip);
    expect(read).toHaveLength(1);
    expect(read[0]!.bytes.length).toBe(0);
  });

  it('refuses a file that was cut in half', () => {
    const zip = createZip([entry('events.jsonl', 'x'.repeat(400))]);
    const cut = zip.subarray(0, 200);
    expect(() => readZip(cut)).toThrow(ZipError);
    expect(() => readZip(cut)).toThrow(/truncated|too short/i);
  });

  it('refuses bytes that are not a zip', () => {
    expect(() => readZip(encoder.encode('not a zip at all, no signature here'))).toThrow(
      ZipError,
    );
    expect(() => readZip(new Uint8Array(0))).toThrow(/too short/i);
  });

  it('refuses a file whose bytes were changed after it was written', () => {
    const zip = createZip([entry('events.jsonl', 'the record')]);
    const tampered = new Uint8Array(zip);
    // The first file's data starts after the 30-byte header and the name.
    const dataAt = 30 + 'events.jsonl'.length;
    tampered[dataAt] = tampered[dataAt]! ^ 0x01;
    expect(() => readZip(tampered)).toThrow(/checksum/i);
  });

  it('refuses a deflated entry it cannot read rather than guessing', () => {
    const zip = createZip([entry('a.txt', 'hello')]);
    // The method a reader trusts is the one in the central directory: its
    // signature is 0x02014b50 and the method is ten bytes in.
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    let central = -1;
    for (let at = 0; at <= zip.length - 4; at += 1) {
      if (view.getUint32(at, true) === 0x02014b50) {
        central = at;
        break;
      }
    }
    expect(central).toBeGreaterThan(0);
    zip[central + 10] = 8;
    expect(() => readZip(zip)).toThrow(/compressed with method 8/);
  });

  it('refuses a name that does not match its header', () => {
    const zip = createZip([entry('events.jsonl', 'one')]);
    const renamed = new Uint8Array(zip);
    // The local header's copy of the name starts at byte 30.
    renamed[30] = 0x61;
    expect(() => readZip(renamed)).toThrow(/does not match/i);
  });

  it('refuses a nameless entry at write time', () => {
    expect(() => createZip([{ name: '', bytes: new Uint8Array() }])).toThrow(ZipError);
  });

  it('refuses an archive that lists one name twice', () => {
    const zip = createZip([entry('a.txt', 'one'), entry('a.txt', 'two')]);
    expect(() => readZip(zip)).toThrow(ZipError);
    expect(() => readZip(zip)).toThrow(/more than once/i);
  });

  it('refuses overlapping entry byte ranges', () => {
    const zip = createZip([entry('a.txt', 'one'), entry('b.txt', 'two')]);
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    const centrals: number[] = [];
    for (let at = 0; at <= zip.length - 4; at += 1) {
      if (view.getUint32(at, true) === 0x02014b50) centrals.push(at);
    }
    expect(centrals).toHaveLength(2);
    // Point the second entry's local header at the first entry's bytes.
    view.setUint32(centrals[1]! + 42, view.getUint32(centrals[0]! + 42, true), true);
    expect(() => readZip(zip)).toThrow(ZipError);
    expect(() => readZip(zip)).toThrow(/overlap/i);
  });

  it('caps the number of entries an archive may hold', () => {
    const files = Array.from({ length: MAX_ZIP_ENTRIES + 1 }, (_, index) =>
      entry(`f${index}.txt`, 'x'),
    );
    expect(readZip(createZip(files.slice(0, MAX_ZIP_ENTRIES)))).toHaveLength(MAX_ZIP_ENTRIES);
    expect(() => readZip(createZip(files))).toThrow(ZipError);
    expect(() => readZip(createZip(files))).toThrow(/more than/i);
  });

  it('refuses entry names with path traversal, backslashes, NUL bytes, or leading slashes', () => {
    const unsafe = [
      '../evil.txt',
      'a/../b.txt',
      'a/..',
      '..',
      '/etc/passwd',
      'dir\\file.txt',
      'bad\0name.txt',
    ];
    for (const name of unsafe) {
      const zip = createZip([entry(name, 'x')]);
      expect(() => readZip(zip), `expected "${name}" to be refused`).toThrow(ZipError);
      expect(() => readZip(zip), `expected "${name}" message`).toThrow(/unsafe/i);
    }

    // Safe filenames containing double dots inside a segment still pass.
    const safe = createZip([entry('backup..v1.txt', 'ok')]);
    expect(readZip(safe).map((item) => item.name)).toEqual(['backup..v1.txt']);
  });
});
