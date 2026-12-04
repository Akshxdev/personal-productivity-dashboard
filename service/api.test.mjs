import { mkdtemp, rm } from 'node:fs/promises';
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
  it('allows the extension origin', async () => {
    const server = await boot();
    const response = await fetch(`${server.url}/api/health`, {
      headers: { Origin: 'chrome-extension://abcdefghijklmnop' },
    });

    expect(response.headers.get('access-control-allow-origin')).toBe(
      'chrome-extension://abcdefghijklmnop',
    );
  });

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
