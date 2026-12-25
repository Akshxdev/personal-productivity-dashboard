import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { listWebMcpTools } from '../engine/webmcp-tools';

const headersPath = fileURLToPath(new URL('../public/_headers', import.meta.url));
const text = readFileSync(headersPath, 'utf8');

/** Parse a Cloudflare `_headers` file into route -> header name/value pairs. */
function parseHeaders(source: string): Map<string, Map<string, string>> {
  const routes = new Map<string, Map<string, string>>();
  let current: Map<string, string> | undefined;
  for (const rawLine of source.split(/\r?\n/)) {
    if (rawLine.trim() === '' || rawLine.trimStart().startsWith('#')) continue;
    if (!/^\s/.test(rawLine)) {
      current = new Map();
      routes.set(rawLine.trim(), current);
      continue;
    }
    const line = rawLine.trim();
    const colon = line.indexOf(':');
    if (colon === -1) {
      if (current && line.startsWith('! ')) current.set(line, '');
      continue;
    }
    if (!current) continue;
    current.set(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }
  return routes;
}

const routes = parseHeaders(text);
const all = routes.get('/*');

describe('Cloudflare _headers', () => {
  it('declares the expected routes with cache rules', () => {
    expect([...routes.keys()]).toEqual([
      '/*',
      '/',
      '/index.html',
      '/dashboard',
      '/dashboard.html',
      '/manual',
      '/manual.html',
      '/sync',
      '/sync.html',
      '/sw.js',
      '/llms.txt',
      '/robots.txt',
      '/sitemap.xml',
      '/route-gate.js',
      '/assets/*',
      '/webmcp-relay/*',
    ]);
    expect(routes.get('/')?.get('Cache-Control')).toBe('no-cache');
    expect(routes.get('/index.html')?.get('Cache-Control')).toBe('no-cache');
    expect(routes.get('/dashboard')?.get('Cache-Control')).toBe('no-cache');
    expect(routes.get('/dashboard.html')?.get('Cache-Control')).toBe('no-cache');
    expect(routes.get('/manual')?.get('Cache-Control')).toBe('no-cache');
    expect(routes.get('/manual.html')?.get('Cache-Control')).toBe('no-cache');
    expect(routes.get('/sync')?.get('Cache-Control')).toBe('no-cache');
    expect(routes.get('/sync.html')?.get('Cache-Control')).toBe('no-cache');
    expect(routes.get('/sw.js')?.get('Cache-Control')).toBe('no-cache');
    expect(routes.get('/llms.txt')?.get('Cache-Control')).toBe('no-cache');
    expect(routes.get('/robots.txt')?.get('Cache-Control')).toBe('no-cache');
    expect(routes.get('/sitemap.xml')?.get('Cache-Control')).toBe('no-cache');
    expect(routes.get('/route-gate.js')?.get('Cache-Control')).toBe('no-cache');
    expect(routes.get('/llms.txt')?.get('Content-Type')).toBe(
      'text/plain; charset=utf-8',
    );
    expect(routes.get('/robots.txt')?.get('Content-Type')).toBe(
      'text/plain; charset=utf-8',
    );
    expect(routes.get('/sitemap.xml')?.get('Content-Type')).toBe(
      'application/xml; charset=utf-8',
    );
    expect(routes.get('/assets/*')?.get('Cache-Control')).toBe(
      'public, max-age=31536000, immutable',
    );
  });

  it('ships valid robots.txt and sitemap.xml for https://ppboard.pages.dev', () => {
    const robots = readFileSync(
      fileURLToPath(new URL('../public/robots.txt', import.meta.url)),
      'utf8',
    );
    expect(robots).toMatch(/^User-agent:\s*\*$/m);
    expect(robots).toMatch(/^Allow:\s*\/$/m);
    expect(robots).toMatch(
      /^Sitemap:\s*https:\/\/ppboard\.pages\.dev\/sitemap\.xml$/m,
    );

    const sitemap = readFileSync(
      fileURLToPath(new URL('../public/sitemap.xml', import.meta.url)),
      'utf8',
    );
    expect(sitemap).toMatch(/^<\?xml version="1\.0" encoding="UTF-8"\?>/);
    expect(sitemap).toContain(
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    );
    expect(sitemap).toContain('</urlset>');
    const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    expect(locs).toEqual([
      'https://ppboard.pages.dev/',
      'https://ppboard.pages.dev/manual',
      'https://ppboard.pages.dev/dashboard',
    ]);
    expect(sitemap).not.toContain('/sync');
  });

  it('ships an llms.txt that matches every registered WebMCP tool', () => {
    const llmsPath = fileURLToPath(new URL('../public/llms.txt', import.meta.url));
    const llms = readFileSync(llmsPath, 'utf8');
    const tools = listWebMcpTools();
    expect(llms.length).toBeGreaterThan(200);
    expect(llms).toContain('[Home](https://ppboard.pages.dev/)');
    expect(llms).toContain('[Dashboard](https://ppboard.pages.dev/dashboard)');
    expect(llms).toContain('[Interactive Manual](https://ppboard.pages.dev/manual)');
    expect(llms).toContain('[Sync & Encrypted Backup](https://ppboard.pages.dev/sync)');
    expect(llms).toContain('@mcp-b/webmcp-local-relay@latest');
    expect(llms).toContain('/dashboard');
    expect(llms).toContain('ws://127.0.0.1:9333');
    expect(llms).toContain('Allow AI agent access');
    expect(llms).toContain("actor: 'agent'");
    expect(llms).toContain(`${tools.length} domain tools`);
    for (const tool of tools) {
      expect(llms, `missing tool in llms.txt: ${tool.name}`).toContain(`\`${tool.name}\``);
    }
    const destructive = tools.filter((tool) => tool.destructive).map((tool) => tool.name);
    for (const name of destructive) {
      expect(llms, `missing destructive tool notice: ${name}`).toContain(`\`${name}\``);
    }
  });

  it('sets a strict CSP with the allowed local and media origins', () => {
    const csp = all?.get('Content-Security-Policy') ?? '';
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(csp).toContain("worker-src 'self'");
    expect(csp).toContain("connect-src 'self' ws://127.0.0.1:*;");
    expect(csp).not.toContain('ws://[::1]:*');
    expect(csp).not.toContain('[::1]');
    expect(csp).toContain('media-src https://stream.nightride.fm');
    expect(csp).toContain("frame-src 'self'");
    expect(csp).not.toContain('frame-src blob:');
    expect(csp).not.toContain('blob:');
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-eval'/);
  });

  it('sets the remaining hardening headers', () => {
    expect(all?.get('Permissions-Policy')).toBe(
      'tools=(self), loopback-network=(self)',
    );
    expect(all?.get('Cross-Origin-Opener-Policy')).toBe('same-origin');
    expect(all?.get('X-Content-Type-Options')).toBe('nosniff');
    expect(all?.get('Referrer-Policy')).toBe('no-referrer');
    const originTrial = all?.get('Origin-Trial') ?? '';
    expect(originTrial.length).toBeGreaterThan(40);
    const binary = atob(originTrial);
    const decoded = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    const payloadLen = new DataView(decoded.buffer).getUint32(65, false);
    const payload = JSON.parse(
      new TextDecoder().decode(decoded.subarray(69, 69 + payloadLen)),
    );
    expect(payload.feature).toBe('WebMCP');
    expect(payload.origin).toBe('https://ppboard.pages.dev:443');
    expect(text.match(/^\s*Origin-Trial:/gm)?.length).toBe(1);
  });

  it('loads no remote font or script origins', () => {
    const csp = all?.get('Content-Security-Policy') ?? '';
    const fontSrc = /font-src ([^;]+)/.exec(csp)?.[1] ?? '';
    const scriptSrc = /script-src ([^;]+)/.exec(csp)?.[1] ?? '';
    expect(fontSrc.trim()).toBe("'self'");
    expect(scriptSrc.trim()).toBe("'self' 'wasm-unsafe-eval'");
    expect(csp).not.toMatch(/fonts\.(googleapis|gstatic)\.com/);
  });
});


describe('self-hosted WebMCP relay assets', () => {
  const relayRoot = fileURLToPath(new URL('../public/webmcp-relay/', import.meta.url));

  it('serves a same-origin widget shell with no inline scripts', () => {
    const html = readFileSync(`${relayRoot}widget.html`, 'utf8');
    expect(html).toContain('src="./widget.js"');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/i);
    expect(html).not.toContain('blob:');
    expect(readFileSync(`${relayRoot}widget.js`, 'utf8').length).toBeGreaterThan(1000);
    expect(readFileSync(`${relayRoot}polyfill.js`, 'utf8').length).toBeGreaterThan(1000);
    expect(readFileSync(`${relayRoot}POLYFILL-LICENSE.txt`, 'utf8')).toContain('Apache');
    expect(readFileSync(`${relayRoot}RELAY-LICENSE.txt`, 'utf8').length).toBeGreaterThan(100);
  });

  it('keeps frame-src same-origin and blob-free', () => {
    const csp = all?.get('Content-Security-Policy') ?? '';
    const frameSrc = /frame-src ([^;]+)/.exec(csp)?.[1] ?? '';
    expect(frameSrc.trim()).toBe("'self'");
  });

  it('allows same-origin framing only for the WebMCP relay widget', () => {
    const relay = routes.get('/webmcp-relay/*');
    expect(relay?.has('! Content-Security-Policy')).toBe(true);
    const relayCsp = relay?.get('Content-Security-Policy') ?? '';
    expect(relayCsp).toContain("frame-ancestors 'self'");
    expect(relayCsp).toContain("connect-src 'self' ws://127.0.0.1:*;");
    expect(relayCsp).not.toContain('ws://[::1]:*');
    expect(relayCsp).not.toContain('[::1]');
    expect(all?.get('Content-Security-Policy') ?? '').toContain("frame-ancestors 'none'");
  });

  it('includes /sync and excludes discovery/social assets in the offline precache service-worker template', () => {
    const viteConfig = readFileSync(
      fileURLToPath(new URL('../vite.config.ts', import.meta.url)),
      'utf8',
    );
    expect(viteConfig).toContain("const shells = ['index.html', 'manual.html', 'sync.html', 'dashboard.html']");
    expect(viteConfig).toContain("path.endsWith('/sync') || path.endsWith('/sync.html')");
    expect(viteConfig).toContain('ppd-v5-');
    expect(viteConfig).toContain("rel === 'llms.txt'");
    expect(viteConfig).toContain("rel === 'robots.txt'");
    expect(viteConfig).toContain("rel === 'sitemap.xml'");
    expect(viteConfig).toContain("rel === 'og-card.png'");
  });
});
