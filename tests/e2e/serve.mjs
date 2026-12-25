/**
 * The static server the browser gates run against.
 *
 * It serves `dist/` only, on a free loopback port, with the MIME types the
 * built page needs: the page is one classic IIFE bundle, the data worker is an
 * ES module chunk, and sql.js is a `.wasm` file beside it. No service on
 * `127.0.0.1:4317` is started, so a request that reaches the HTTP fallback is a
 * real failure rather than a silent pass.
 */
import { createReadStream, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRelayHarness } from './relay-harness.mjs';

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
  '.xml': 'application/xml; charset=utf-8',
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

/** Serve `dist/` and the loopback `/api/sync/*` relay harness. */
export function serveDist() {
  const relay = createRelayHarness();
  const server = createServer((request, response) => {
    const raw = request.url ?? '/';
    if (relay.isRelayPath(raw)) {
      void relay.handleHttp(request, response).catch((error) => {
        if (!response.headersSent) {
          response.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        }
        response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      });
      return;
    }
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

    const clockHeader = request.headers['x-ppd-clock-epoch'];
    const clockEpoch =
      typeof clockHeader === 'string' && /^\d+$/.test(clockHeader) ? Number(clockHeader) : null;
    if (clockEpoch !== null && /^\/assets\/worker-[^/]+\.js$/.test(decoded)) {
      try {
        const script = readFileSync(target, 'utf8');
        const shim =
          `(()=>{const R=Date,e=${clockEpoch};function F(...a){if(!(this instanceof F))return new R(e).toString();return a.length?new R(...a):new R(e);}` +
          `F.prototype=R.prototype;F.now=()=>e;F.parse=R.parse.bind(R);F.UTC=R.UTC.bind(R);` +
          `Object.defineProperty(globalThis,'Date',{configurable:true,writable:true,value:F});})();\n`;
        response.writeHead(200, {
          'Content-Type': 'text/javascript; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        response.end(shim + script);
        return;
      } catch {
        response.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
        return;
      }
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

  server.on('upgrade', (request, socket) => {
    void relay.handleUpgrade(request, socket).catch(() => {
      try {
        socket.destroy();
      } catch {
        // Already closed.
      }
    });
  });

  server.once('close', () => {
    relay.close();
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      resolve({ server, port, url: `http://127.0.0.1:${port}/`, relay });
    });
  });
}
