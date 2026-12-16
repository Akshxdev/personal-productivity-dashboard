#!/usr/bin/env node
/**
 * Report the entry bundle's raw and gzipped size against the 300,000-byte
 * budget. The default run prints the exact margin or overage and passes; pass
 * `--strict` to make an over-budget bundle fail the command.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const BUDGET = 300_000;
const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const assets = join(root, 'dist', 'assets');
const strict = process.argv.includes('--strict');

if (!existsSync(assets)) {
  console.error('[bundle] dist/assets is missing; run npm run build first.');
  process.exit(1);
}

const candidates = readdirSync(assets)
  .filter((name) => /^index-.*\.js$/.test(name))
  .map((name) => join(assets, name))
  .sort((a, b) => statSync(b).size - statSync(a).size);

if (candidates.length === 0) {
  console.error('[bundle] no dist/assets/index-*.js found; run npm run build first.');
  process.exit(1);
}

const file = candidates[0];
const buffer = readFileSync(file);
const raw = buffer.length;
const gzipped = gzipSync(buffer, { level: 9 }).length;
const delta = gzipped - BUDGET;
const state = delta > 0 ? 'over' : 'within';

console.log(`[bundle] ${file}`);
console.log(`[bundle] raw:  ${raw} B`);
console.log(`[bundle] gzip: ${gzipped} B (level 9)`);
console.log(
  `[bundle] budget: ${BUDGET} B -> ${delta > 0 ? `${delta} B over` : `${Math.abs(delta)} B margin`} (${state})`,
);

if (strict && delta > 0) {
  console.error(`[bundle] FAIL (--strict): gzip ${gzipped} B exceeds ${BUDGET} B by ${delta} B.`);
  process.exitCode = 1;
}
