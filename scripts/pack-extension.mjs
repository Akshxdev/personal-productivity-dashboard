#!/usr/bin/env node
/**
 * Copy the extension's own files into dist/ so the build output can be loaded
 * as an unpacked extension. Run after `npm run build`.
 *
 * The whole `extension/` directory is copied, not just the manifest: the page
 * ships there, and so do the service worker and its icon.
 */
import { access, copyFile, mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const extensionDir = join(root, 'extension');
const distDir = join(root, 'dist');
const target = join(distDir, 'manifest.json');

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

if (!(await exists(join(distDir, 'index.html')))) {
  console.error('[pack-extension] dist/index.html is missing. Run `npm run build` first.');
  process.exit(1);
}

await mkdir(distDir, { recursive: true });

const entries = await readdir(extensionDir, { withFileTypes: true });
const copied = [];
for (const entry of entries) {
  if (!entry.isFile()) continue;
  await copyFile(join(extensionDir, entry.name), join(distDir, entry.name));
  copied.push(entry.name);
}

const manifest = JSON.parse(await readFile(target, 'utf8'));
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));

if (manifest.chrome_url_overrides?.newtab !== 'index.html') {
  console.error('[pack-extension] manifest does not override the new tab with index.html.');
  process.exit(1);
}

// A service worker that is listed but missing from dist/ fails at load time,
// long after the packaging step. Refuse to produce that bundle.
if (manifest.background?.service_worker !== 'background.js') {
  console.error('[pack-extension] manifest does not name background.js as its service worker.');
  process.exit(1);
}
if (!copied.includes(manifest.background.service_worker)) {
  console.error('[pack-extension] background.js is missing from extension/.');
  process.exit(1);
}
for (const size of Object.values(manifest.icons ?? {})) {
  if (!copied.includes(size)) {
    console.error(`[pack-extension] icon ${size} is missing from extension/.`);
    process.exit(1);
  }
}

if (manifest.version !== pkg.version) {
  console.error(
    `[pack-extension] version mismatch: package.json ${pkg.version}, manifest ${manifest.version}.`,
  );
  process.exit(1);
}

console.log(`[pack-extension] copied extension/ (${copied.sort().join(', ')}) to dist/`);
