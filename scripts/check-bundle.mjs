#!/usr/bin/env node
/**
 * Report each page's entry bundle raw and gzipped size. The Dashboard
 * (`dashboard-*.js`, falling back to `index-*.js` for an older single-entry
 * build) is measured against the 300,000-byte budget; `--strict` makes an
 * over-budget Dashboard fail the command.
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

const assetFiles = readdirSync(assets);

function pickBundle(name, fallback = null) {
  const matches = (pattern) =>
    assetFiles
      .filter((file) => pattern.test(file))
      .map((file) => join(assets, file))
      .sort((a, b) => statSync(b).size - statSync(a).size);
  const candidates = matches(new RegExp(`^${name}-.*\\.js$`));
  if (candidates.length > 0) return candidates[0];
  if (fallback !== null) {
    const older = matches(new RegExp(`^${fallback}-.*\\.js$`));
    if (older.length > 0) return older[0];
  }
  return null;
}

function measure(file) {
  const buffer = readFileSync(file);
  return {
    raw: buffer.length,
    gzipped: gzipSync(buffer, { level: 9 }).length,
  };
}

const dashboardFile = pickBundle('dashboard', 'index');
if (dashboardFile === null) {
  console.error('[bundle] no dist/assets/dashboard-*.js (or index-*.js) found; run npm run build first.');
  process.exit(1);
}

const dashboard = measure(dashboardFile);
const delta = dashboard.gzipped - BUDGET;
const state = delta > 0 ? 'over' : 'within';

console.log(`[bundle] Dashboard: ${dashboardFile}`);
console.log(`[bundle] raw:  ${dashboard.raw} B`);
console.log(`[bundle] gzip: ${dashboard.gzipped} B (level 9)`);
console.log(
  `[bundle] budget: ${BUDGET} B -> ${delta > 0 ? `${delta} B over` : `${Math.abs(delta)} B margin`} (${state})`,
);

for (const [label, name] of [
  ['Landing', 'landing'],
  ['Manual', 'manual'],
  ['Sync', 'sync'],
]) {
  const file = pickBundle(name);
  if (file === null) {
    console.log(`[bundle] ${label}: not built (no dist/assets/${name}-*.js)`);
    continue;
  }
  const size = measure(file);
  console.log(`[bundle] ${label}: ${file}`);
  console.log(`[bundle] raw:  ${size.raw} B`);
  console.log(`[bundle] gzip: ${size.gzipped} B (level 9)`);
}

if (strict && delta > 0) {
  console.error(`[bundle] FAIL (--strict): gzip ${dashboard.gzipped} B exceeds ${BUDGET} B by ${delta} B.`);
  process.exitCode = 1;
}
