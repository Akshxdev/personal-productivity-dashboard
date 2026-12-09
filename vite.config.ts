import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

/**
 * The built page must also open from `file://`: browsers refuse to load
 * `<script type="module">` there (opaque origin), so a production build emits
 * one classic IIFE bundle instead of a module graph. The app is served over
 * HTTP in use, and `scripts/measure-newtab.mjs` measures this file.
 */
function classicBundle(): Plugin {
  return {
    name: 'ppd-classic-bundle',
    apply: 'build',
    enforce: 'post',
    transformIndexHtml(html: string): string {
      return html
        .replace(/\s+type="module"/g, ' defer')
        .replace(/\s+crossorigin/g, '')
    },
  }
}

/**
 * The service modules import `randomUUID` from `node:crypto`, because the same
 * files serve the local node:sqlite service. A browser build has no such
 * builtin: `service/crypto-browser.mjs` supplies the Web Crypto function under
 * that specifier. The alias is left off under Vitest on purpose — the test
 * suite must keep running the real `node:crypto` the service runs.
 */
const underVitest =
  typeof (globalThis as { process?: { env?: Record<string, string | undefined> } })
    .process?.env?.VITEST === 'string'

const nodeCryptoShim = underVitest
  ? {}
  : {
      'node:crypto': decodeURIComponent(
        new URL('./service/crypto-browser.mjs', import.meta.url).pathname,
      ),
    }

export default defineConfig({
  base: './',
  plugins: [react(), classicBundle()],
  resolve: {
    alias: nodeCryptoShim,
  },
  build: {
    target: 'es2022',
    outDir: 'dist',
    emptyOutDir: true,
    modulePreload: false,
    rollupOptions: {
      output: {
        format: 'iife',
        inlineDynamicImports: true,
      },
    },
  },
  // The data worker is an ES module even though the page is one classic IIFE:
  // an IIFE worker cannot code-split, and the worker's sql.js import is its own
  // chunk. `new Worker(..., { type: 'module' })` in `main.tsx` says the same.
  worker: {
    format: 'es',
  },
  server: {
    host: 'localhost',
    port: 5173,
    strictPort: true,
  },
})
