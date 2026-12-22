/**
 * The static server the browser gates run against.
 *
 * It serves `dist/` only, on a free loopback port, with the MIME types the
 * built page needs: the page is one classic IIFE bundle, the data worker is an
 * ES module chunk, and sql.js is a `.wasm` file beside it. No service on
 * `127.0.0.1:4317` is started, so a request that reaches the HTTP fallback is a
 * real failure rather than a silent pass.
 */
import { createReadStream } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
export const dist = join(repoRoot, 'dist');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

/** A port the kernel says is free right now. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createTcpServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

/** Serve `dist/` and resolve with the server and the origin it listens on. */
export function serveDist() {
  const server = createServer((request, response) => {
    const raw = request.url ?? '/';
    const pathOnly = raw.split('?')[0] ?? '/';
    const pathname = pathOnly.startsWith('//') ? pathOnly.replace(/^\/+/, '/') : pathOnly;
    let decoded = pathname;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      response.writeHead(400, { 'Content-Type': 'text/plain' }).end('bad path');
      return;
    }
    // Match Cloudflare Pages' clean-URL 308 redirects for `.html` files so
    // service-worker precaching and navigation are tested against the same
    // redirected responses production returns.
    const query = raw.includes('?') ? raw.slice(raw.indexOf('?')) : '';
    if (decoded === '/index.html') {
      response.writeHead(308, { Location: `/${query}` }).end();
      return;
    }
    if (decoded.endsWith('.html')) {
      response.writeHead(308, { Location: `${decoded.slice(0, -5)}${query}` }).end();
      return;
    }
    // Cloudflare Pages clean URLs: `/dashboard`, `/manual`, `/sync`, and
    // `/webmcp-relay/widget` serve their `.html` files while `file://` keeps
    // the explicit `.html` links.
    const clean = decoded.length > 1 ? decoded.replace(/\/+$/, '') : decoded;
    const mapped =
      clean === '/' || clean === ''
        ? 'index.html'
        : clean === '/dashboard'
          ? 'dashboard.html'
          : clean === '/manual'
            ? 'manual.html'
            : clean === '/sync'
              ? 'sync.html'
              : clean === '/webmcp-relay/widget'
                ? 'webmcp-relay/widget.html'
                : decoded;
    const target = normalize(join(dist, mapped));
    const inside = target === dist || target.startsWith(`${dist}${sep}`);
    if (!inside) {
      response.writeHead(403, { 'Content-Type': 'text/plain' }).end('forbidden');
      return;
    }

    const stream = createReadStream(target);
    stream.once('error', () => {
      response.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
    });
    stream.once('open', () => {
      response.writeHead(200, {
        'Content-Type': MIME[extname(target)] ?? 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      stream.pipe(response);
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      resolve({ server, port, url: `http://127.0.0.1:${port}/` });
    });
  });
}
