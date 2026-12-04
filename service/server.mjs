import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { DEFAULT_DB_PATH, closeDb, openDb, readSchemaVersion } from './db.mjs';
import { dayBounds, isDayKey } from './day.mjs';

export const SERVICE_VERSION = '0.1.0';
export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 4317;

const DEV_ORIGIN = 'http://localhost:5173';
const EXTENSION_ORIGIN_PREFIX = 'chrome-extension://';
const DAY_PATH = /^\/api\/day\/([^/]+)$/;

/**
 * The page is served from the extension or from the dev server. Nothing else
 * may call the service from a browser origin.
 *
 * @param {string | undefined} origin
 * @returns {boolean}
 */
function isAllowedOrigin(origin) {
  if (typeof origin !== 'string' || origin.length === 0) return false;
  return origin.startsWith(EXTENSION_ORIGIN_PREFIX) || origin === DEV_ORIGIN;
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {string | undefined} origin
 */
function corsHeaders(res, origin) {
  res.setHeader('Vary', 'Origin');
  if (isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', /** @type {string} */ (origin));
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '600');
  }
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 */
function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(text);
}

/**
 * Read the day's projection. `blocks` is rebuilt from the event log, so this
 * function reports a view, not the record of what happened.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 */
function readDayProjection(db, dayKey) {
  const rows = db
    .prepare(
      `SELECT id, task_id, day, start_min, end_min, title
         FROM blocks
        WHERE day = ?
        ORDER BY start_min, id`,
    )
    .all(dayKey);

  /** @type {Array<{id: string, taskId: string | null, day: string, startMin: number, endMin: number, title: string}>} */
  const blocks = rows.map((row) => ({
    id: String(row.id),
    taskId: row.task_id === null ? null : String(row.task_id),
    day: String(row.day),
    startMin: Number(row.start_min),
    endMin: Number(row.end_min),
    title: String(row.title),
  }));

  const plannedMinutes = blocks.reduce(
    (total, block) => total + Math.max(0, block.endMin - block.startMin),
    0,
  );

  // Sessions (started/stopped events) arrive in a later ticket; until then no
  // minutes can be claimed as worked.
  return { blocks, plannedMinutes, workedMinutes: 0 };
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 */
function sendDay(res, db, dayKey) {
  if (!isDayKey(dayKey)) {
    sendJson(res, 400, { error: 'invalid_date', message: 'Expected a YYYY-MM-DD date.' });
    return;
  }

  const { start, end } = dayBounds(dayKey);
  const { blocks, plannedMinutes, workedMinutes } = readDayProjection(db, dayKey);

  sendJson(res, 200, {
    date: dayKey,
    dayStart: start.toISOString(),
    dayEnd: end.toISOString(),
    blocks,
    stats: { plannedMinutes, workedMinutes },
    generatedAt: new Date().toISOString(),
  });
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 */
function handleRequest(req, res, db) {
  const origin = req.headers.origin;
  corsHeaders(res, origin);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const pathname = url.pathname;

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET, OPTIONS');
    sendJson(res, 405, { error: 'method_not_allowed' });
    return;
  }

  if (pathname === '/api/health') {
    sendJson(res, 200, {
      ok: true,
      version: SERVICE_VERSION,
      db: readSchemaVersion(db) !== null,
    });
    return;
  }

  const dayMatch = DAY_PATH.exec(pathname);
  if (dayMatch) {
    const dayKey = /** @type {string} */ (dayMatch[1]);
    sendDay(res, db, dayKey);
    return;
  }

  sendJson(res, 404, { error: 'not_found' });
}

/**
 * Boot the service on a loopback address. Tests pass port 0 and a temp db.
 *
 * @param {{ dbPath?: string, port?: number, host?: string }} [options]
 * @returns {Promise<{
 *   server: import('node:http').Server,
 *   db: import('node:sqlite').DatabaseSync,
 *   host: string,
 *   port: number,
 *   dbPath: string,
 *   url: string,
 *   close: () => Promise<void>,
 * }>}
 */
export function startServer(options = {}) {
  const dbPath = options.dbPath ?? process.env.PPD_DB ?? DEFAULT_DB_PATH;
  const port = options.port ?? DEFAULT_PORT;
  const host = options.host ?? DEFAULT_HOST;

  const db = openDb(dbPath);
  const server = createServer((req, res) => {
    try {
      handleRequest(req, res, db);
    } catch (error) {
      console.error('[ppd] request failed:', error);
      if (!res.headersSent) sendJson(res, 500, { error: 'internal_error' });
      else res.end();
    }
  });

  return new Promise((resolvePromise, rejectPromise) => {
    const onError = (error) => {
      closeDb(db);
      rejectPromise(error);
    };
    server.once('error', onError);

    server.listen(port, host, () => {
      server.off('error', onError);
      const address = server.address();
      const boundPort = typeof address === 'object' && address !== null ? address.port : port;

      resolvePromise({
        server,
        db,
        host,
        port: boundPort,
        dbPath,
        url: `http://${host}:${boundPort}`,
        close: () =>
          new Promise((done) => {
            server.close(() => {
              closeDb(db);
              done();
            });
            server.closeAllConnections();
          }),
      });
    });
  });
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  return resolve(entry) === fileURLToPath(import.meta.url);
}

if (isMainModule()) {
  startServer()
    .then((app) => {
      console.log(`[ppd] service listening on ${app.url} (db: ${app.dbPath})`);
      const shutdown = () => {
        app.close().finally(() => process.exit(0));
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    })
    .catch((error) => {
      console.error('[ppd] service failed to start:', error);
      process.exit(1);
    });
}
