#!/usr/bin/env node
/**
 * Build all four standalone pages sequentially through Vite's JS API, reusing
 * the shared `vite.config.ts` options. Each entry gets its own classic IIFE
 * bundle (`assets/landing-*.js`, `assets/manual-*.js`, `assets/sync-*.js`,
 * `assets/dashboard-*.js`); the first build clears `dist/`, and the last leaves
 * all shells in place so the offline-precache plugin writes the single `dist/sw.js`.
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const entries = ['landing', 'manual', 'sync', 'dashboard'];

const previous = process.env.PPD_ENTRY;
try {
  for (const entry of entries) {
    process.env.PPD_ENTRY = entry;
    await build({
      root,
      configFile: resolve(root, 'vite.config.ts'),
      logLevel: 'info',
    });
  }
} finally {
  if (previous === undefined) delete process.env.PPD_ENTRY;
  else process.env.PPD_ENTRY = previous;
}
