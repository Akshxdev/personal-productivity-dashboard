#!/usr/bin/env node
/**
 * The extension icon, made from scratch: 128x128, one dark ground and one sage
 * square. No dependency, no image library, no external asset — zlib and Buffer
 * write the PNG bytes, and the CRC table is ten lines.
 *
 * Written once with `node scripts/make-icon.mjs` and committed. A browser
 * cannot show a notification without an icon, so this file is required; the
 * "no binary asset" rule in the ticket was about shipping media, not this.
 */
import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const SIZE = 128;
const GROUND = [0x10, 0x13, 0x12, 255];
const SAGE = [0x7f, 0xa9, 0x8a, 255];
/** A 64x64 square, centred: enough to read at 16px. */
const INSET = 32;

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([head, body, tail]);
}

// One filter byte (0 = none) before each row of RGBA pixels.
const stride = SIZE * 4;
const raw = Buffer.alloc((stride + 1) * SIZE);
for (let y = 0; y < SIZE; y += 1) {
  const row = y * (stride + 1);
  raw[row] = 0;
  for (let x = 0; x < SIZE; x += 1) {
    const inside =
      x >= INSET && x < SIZE - INSET && y >= INSET && y < SIZE - INSET;
    const colour = inside ? SAGE : GROUND;
    const at = row + 1 + x * 4;
    raw[at] = colour[0];
    raw[at + 1] = colour[1];
    raw[at + 2] = colour[2];
    raw[at + 3] = colour[3];
  }
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // colour type: RGBA
ihdr[10] = 0; // deflate
ihdr[11] = 0; // adaptive filtering
ihdr[12] = 0; // no interlace

const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);

const target = join(fileURLToPath(new URL('..', import.meta.url)), 'extension', 'icon-128.png');
writeFileSync(target, png);
console.log(`[make-icon] wrote ${target} (${png.length} bytes)`);
