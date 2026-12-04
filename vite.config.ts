import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

/**
 * The new tab must render from `file://` as well as from `chrome-extension://`
 * and the dev server. Browsers refuse to load `<script type="module">` from
 * `file://` (opaque origin), so a production build emits one classic IIFE
 * bundle instead of a module graph. The behavior is identical on the two real
 * targets and makes the built page inspectable without a server.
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

export default defineConfig({
  base: './',
  plugins: [react(), classicBundle()],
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
  server: {
    host: 'localhost',
    port: 5173,
    strictPort: true,
  },
})
