#!/usr/bin/env node
/**
 * Copy the extension manifest into dist/ so the build output can be loaded as
 * an unpacked extension. Run after `npm run build`.
 */
import { access, copyFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const source = join(root, 'extension', 'manifest.json');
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
await copyFile(source, target);

const manifest = JSON.parse(await readFile(target, 'utf8'));
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));

if (manifest.chrome_url_overrides?.newtab !== 'index.html') {
  console.error('[pack-extension] manifest does not override the new tab with index.html.');
  process.exit(1);
}

if (manifest.version !== pkg.version) {
  console.error(
    `[pack-extension] version mismatch: package.json ${pkg.version}, manifest ${manifest.version}.`,
  );
  process.exit(1);
}

console.log('[pack-extension] copied extension/manifest.json to dist/manifest.json');
