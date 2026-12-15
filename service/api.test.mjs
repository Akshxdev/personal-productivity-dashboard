import { mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startServer } from './server.mjs';

/** @type {Awaited<ReturnType<typeof startServer>> | undefined} */
let app;
/** @type {string | undefined} */
let dir;

async function boot() {
  dir = await mkdtemp(join(tmpdir(), 'ppd-api-'));
  app = await startServer({ dbPath: join(dir, 'test.db'), port: 0 });
  return app;
}

afterEach(async () => {
  if (app) {
    await app.close();
    app = undefined;
  }
  if (dir) {
    await rm(dir, { recursive: true, force: true });
    dir = undefined;
  }
});

describe('GET /api/health', () => {
  it('reports the service and the database as ready', async () => {
    const server = await boot();
    const response = await fetch(`${server.url}/api/health`);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    await expect(response.json()).resolves.toEqual({
      ok: true,
      version: '0.1.0',
      db: true,
    });
  });

  it('answers 405 for a method the path does not take', async () => {
    const server = await boot();
    const response = await fetch(`${server.url}/api/health`, { method: 'POST' });

    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, OPTIONS');
    await expect(response.json()).resolves.toMatchObject({ error: 'method_not_allowed' });
  });
});

describe('GET /api/day/:date', () => {
  it('returns an empty plan with zero stats', async () => {
    const server = await boot();
    const response = await fetch(`${server.url}/api/day/2026-12-04`);

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.date).toBe('2026-12-04');
    expect(body.blocks).toEqual([]);
    expect(body.stats).toEqual({ plannedMinutes: 0, workedMinutes: 0 });
    expect(typeof body.dayStart).toBe('string');
    expect(typeof body.dayEnd).toBe('string');
    expect(typeof body.generatedAt).toBe('string');
    expect(Number.isNaN(Date.parse(body.dayStart))).toBe(false);
  });

  it('rejects a malformed date', async () => {
    const server = await boot();
    const response = await fetch(`${server.url}/api/day/2026-02-30`);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'invalid_date' });
  });
});

describe('unknown paths', () => {
  it('answers 404', async () => {
    const server = await boot();
    const response = await fetch(`${server.url}/api/nope`);

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ error: 'not_found' });
  });
});

describe('CORS', () => {
  it('allows the dev server origin and answers preflight', async () => {
    const server = await boot();
    const response = await fetch(`${server.url}/api/health`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:5173',
        'Access-Control-Request-Method': 'GET',
      },
    });

    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe(
      'http://localhost:5173',
    );
    expect(response.headers.get('access-control-allow-methods')).toContain('GET');
  });

  it('does not grant an unrelated origin', async () => {
    const server = await boot();
    const response = await fetch(`${server.url}/api/health`, {
      headers: { Origin: 'https://example.com' },
    });

    expect(response.headers.get('access-control-allow-origin')).toBeNull();
  });
});

/**
 * @param {Awaited<ReturnType<typeof startServer>>} server
 * @param {{ method?: string, path?: string, headers?: Record<string, string> }} [options]
 */
function rawRequest(server, { method = 'GET', path = '/api/health', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${server.url}${path}`, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          text: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

describe('request hardening', () => {
  it('rejects a non-loopback Host header (DNS rebinding) with 403', async () => {
    const server = await boot();
    const response = await rawRequest(server, {
      path: '/api/health',
      headers: { Host: 'evil.example' },
    });

    expect(response.status).toBe(403);
    expect(JSON.parse(response.text)).toEqual({ error: 'forbidden_host' });
  });

  it('accepts localhost and bracketed IPv6 loopback Host headers', async () => {
    const server = await boot();
    const local = await rawRequest(server, {
      path: '/api/health',
      headers: { Host: `localhost:${server.port}` },
    });
    expect(local.status).toBe(200);

    const ipv6 = await rawRequest(server, {
      path: '/api/health',
      headers: { Host: `[::1]:${server.port}` },
    });
    expect(ipv6.status).toBe(200);
  });

  it('rejects an untrusted Origin with 403 and no CORS grant', async () => {
    const server = await boot();
    const response = await fetch(`${server.url}/api/blocks`, {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        day: '2026-12-04',
        startMin: 540,
        endMin: 570,
        title: 'Cross-site write',
      }),
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'forbidden_origin' });
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    expect(response.headers.get('vary')).toBe('Origin');
  });

  it('rejects a cross-site text/plain POST as 415', async () => {
    const server = await boot();
    const response = await fetch(`${server.url}/api/blocks`, {
      method: 'POST',
      headers: {
        Origin: 'http://localhost:5173',
        'Content-Type': 'text/plain',
      },
      body: JSON.stringify({
        day: '2026-12-04',
        startMin: 540,
        endMin: 570,
        title: 'Plain-text write',
      }),
    });

    expect(response.status).toBe(415);
    await expect(response.json()).resolves.toMatchObject({
      error: 'unsupported_media_type',
    });
  });

  it('rejects a form-encoded POST body as 415', async () => {
    const server = await boot();
    const response = await fetch(`${server.url}/api/blocks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'title=form-write',
    });

    expect(response.status).toBe(415);
    await expect(response.json()).resolves.toMatchObject({
      error: 'unsupported_media_type',
    });
  });

  it('accepts application/json with a charset parameter on a mutation', async () => {
    const server = await boot();
    const response = await fetch(`${server.url}/api/blocks`, {
      method: 'POST',
      headers: {
        Origin: 'http://localhost:5173',
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({
        day: '2026-12-04',
        startMin: 540,
        endMin: 570,
        title: 'JSON write',
      }),
    });

    expect(response.status).toBe(201);
  });
});
