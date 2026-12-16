#!/usr/bin/env node
/**
 * Prove export → wipe → import in a real browser, with the HTTP service down.
 *
 * Seeds a few Events through the data worker, then drives the Storage panel the
 * way a person would: `Export now`, type `wipe`, confirm, then choose the file
 * the browser wrote and import it. It reports the archive's byte size and its
 * entry names, checks the manifest's SHA-256 against the bytes it actually
 * extracted, and reads the event count the panel shows after the restore.
 *
 *   node scripts/prove-storage.mjs
 *
 * The archive is read here with a second, independent reader (the central
 * directory parsed again in this script, hashes via `node:crypto`), so a bug in
 * `src/storage/zip.ts` cannot pass by agreeing with itself. Brave is the only
 * requirement; nothing else is imported from the project.
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { extname, join, normalize } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const dist = join(root, 'dist');
const screenshotPath = join(dist, 'storage-proof.png');
const braveBinary = process.env.BRAVE_BIN ?? 'brave-browser-stable';
const ATTACH_TIMEOUT_MS = 30_000;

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
};

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

function freePort() {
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

function serve() {
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    const clean = path.length > 1 ? path.replace(/\/+$/, '') : path;
    const mapped =
      clean === '/' || clean === ''
        ? 'index.html'
        : clean === '/dashboard'
          ? 'dashboard.html'
          : clean === '/manual'
            ? 'manual.html'
            : decodeURIComponent(path);
    const target = normalize(join(dist, mapped));
    if (!target.startsWith(dist)) {
      response.writeHead(403).end();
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
      resolve({ server, port });
    });
  });
}

async function waitForPageTarget(port) {
  const deadline = Date.now() + ATTACH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = await response.json();
      const page = targets.find((target) => target.type === 'page');
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch {
      // Not listening yet.
    }
    await sleep(100);
  }
  throw new Error('Timed out waiting for the Brave page target');
}

function connect(webSocketDebuggerUrl) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(webSocketDebuggerUrl);
    socket.addEventListener('open', () => resolve(socket), { once: true });
    socket.addEventListener(
      'error',
      () => reject(new Error('Could not open the DevTools socket')),
      { once: true },
    );
  });
}

function client(socket) {
  let nextId = 1;
  const waiting = new Map();
  const handlers = new Map();

  socket.addEventListener('message', (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (message.id !== undefined) {
      const waiter = waiting.get(message.id);
      waiting.delete(message.id);
      if (!waiter) return;
      if (message.error) waiter.reject(new Error(`${waiter.method}: ${message.error.message}`));
      else waiter.resolve(message.result);
      return;
    }
    for (const handler of handlers.get(message.method) ?? []) handler(message.params);
  });

  return {
    send(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        waiting.set(id, { resolve, reject, method });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    on(method, handler) {
      const list = handlers.get(method) ?? [];
      list.push(handler);
      handlers.set(method, list);
    },
  };
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    const detail =
      result.exceptionDetails.exception?.description ??
      result.exceptionDetails.text ??
      'evaluation failed';
    throw new Error(detail);
  }
  return result.result?.value;
}

async function waitFor(cdp, expression, what, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate(cdp, expression)) return;
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/**
 * Read a stored (method 0) zip from disk: the end record, then the central
 * directory. Independent of `src/storage/zip.ts` on purpose.
 */
function readZipEntries(bytes) {
  const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new Error('the file has no zip end record');
  const count = bytes.readUInt16LE(end + 10);
  const centralOffset = bytes.readUInt32LE(end + 16);
  const entries = [];
  let cursor = centralOffset;
  for (let index = 0; index < count; index += 1) {
    if (bytes.readUInt32LE(cursor) !== 0x02014b50) throw new Error('bad central header');
    const method = bytes.readUInt16LE(cursor + 10);
    const crc = bytes.readUInt32LE(cursor + 16);
    const size = bytes.readUInt32LE(cursor + 20);
    const nameLength = bytes.readUInt16LE(cursor + 28);
    const extraLength = bytes.readUInt16LE(cursor + 30);
    const commentLength = bytes.readUInt16LE(cursor + 32);
    const localOffset = bytes.readUInt32LE(cursor + 42);
    const name = bytes.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
    cursor += 46 + nameLength + extraLength + commentLength;

    if (method !== 0) throw new Error(`"${name}" is not stored`);
    const localNameLength = bytes.readUInt16LE(localOffset + 26);
    const localExtraLength = bytes.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    const data = bytes.subarray(start, start + size);
    entries.push({ name, size, crc, sha256: createHash('sha256').update(data).digest('hex'), data });
  }
  return entries;
}

/** Poll the download directory until Brave has written the zip and closed it. */
async function waitForDownload(directory) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const names = (await readdir(directory).catch(() => [])).filter((name) =>
      name.endsWith('.zip'),
    );
    for (const name of names) {
      const path = join(directory, name);
      try {
        const bytes = await readFile(path);
        if (bytes.length > 0) return { name, path, bytes };
      } catch {
        // Still being written.
      }
    }
    await sleep(100);
  }
  throw new Error('the browser never wrote the export');
}

const openStorage = `(() => {
  const trigger = document.querySelector('.shell-storage-trigger');
  if (!trigger) throw new Error('the storage entry is not in the shell');
  trigger.click();
  return true;
})()`;

const panelReady = `Boolean(document.querySelector('[data-testid="storage-panel"]'))`;

const panelFacts = `(() => {
  const panel = document.querySelector('[data-testid="storage-panel"]');
  if (!panel) return null;
  return panel.querySelector('.storage-facts')?.textContent ?? null;
})()`;

const clickButton = (label) => `(() => {
  const panel = document.querySelector('[data-testid="storage-panel"]');
  const buttons = [...panel.querySelectorAll('button')];
  const button = buttons.find((node) => node.textContent.trim() === ${JSON.stringify(label)} && !node.disabled);
  if (!button) return false;
  button.click();
  return true;
})()`;

async function main() {
  execFileSync('npm', ['run', 'build'], {
    cwd: root,
    stdio: ['ignore', 'ignore', process.stderr],
  });

  const { server, port: pagePort } = await serve();
  const pageUrl = `http://127.0.0.1:${pagePort}/dashboard`;
  const debugPort = await freePort();
  const profile = await mkdtemp(join(tmpdir(), 'ppd-storage-proof-'));
  const downloads = join(profile, 'downloads');
  await writeFile(join(profile, '.keep'), '');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(downloads, { recursive: true });

  let braveStderr = '';
  const brave = spawn(
    braveBinary,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--ozone-platform=headless',
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-sync',
      '--disable-extensions',
      '--hide-scrollbars',
      '--window-size=1440,1800',
      pageUrl,
    ],
    { stdio: ['ignore', 'ignore', 'pipe'], detached: true },
  );
  brave.stderr.on('data', (chunk) => {
    braveStderr += chunk.toString();
  });

  let socket;
  const steps = {};
  try {
    const webSocketDebuggerUrl = await waitForPageTarget(debugPort);
    socket = await connect(webSocketDebuggerUrl);
    const cdp = client(socket);

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('DOM.enable');
    await cdp.send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: downloads,
      eventsEnabled: true,
    });

    const exceptions = [];
    cdp.on('Runtime.exceptionThrown', (params) =>
      exceptions.push(params.exceptionDetails?.exception?.description ?? 'exception'),
    );

    await cdp.send('Page.navigate', { url: pageUrl });
    await waitFor(cdp, 'Boolean(document.querySelector(".day-grid"))', 'the day grid');

    // ---- seed the record through the worker: three Events, no HTTP ----
    steps.seeded = await evaluate(
      cdp,
      `(async () => {
        const ask = (method, path, body) =>
          new Promise((resolve, reject) => {
            const requestId = Math.random().toString(36).slice(2);
            const onMessage = (event) => {
              if (event.data?.requestId !== requestId) return;
              window.__ppdWorker.removeEventListener('message', onMessage);
              if (event.data.type === 'error') reject(new Error(event.data.error));
              else resolve({ status: event.data.status, body: event.data.body });
            };
            window.__ppdWorker.addEventListener('message', onMessage);
            window.__ppdWorker.postMessage({ type: 'request', requestId, method, path, body });
          });
        const now = new Date();
        const pad = (value) => String(value).padStart(2, '0');
        const day = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
        const created = await ask('POST', '/api/blocks', {
          day,
          startMin: 540,
          endMin: 600,
          title: 'Storage proof block',
        });
        await ask('POST', '/api/blocks/' + created.body.id + '/start');
        await ask('POST', '/api/blocks/' + created.body.id + '/stop');
        const log = await ask('GET', '/api/events');
        return { day, status: created.status, eventCount: log.body.count, lastSeq: log.body.lastSeq };
      })()`,
    );

    // ---- open Storage, read what it says before anything was exported ----
    await evaluate(cdp, openStorage);
    await waitFor(cdp, panelReady, 'the storage panel');
    await waitFor(
      cdp,
      `document.querySelector('[data-testid="storage-panel"] .storage-facts')?.textContent.includes('events') === true`,
      'the record facts',
    );
    steps.before = {
      facts: await evaluate(cdp, panelFacts),
      lastExport: await evaluate(
        cdp,
        `document.querySelector('[data-testid="storage-panel"] .storage-last')?.textContent ?? null`,
      ),
    };

    // ---- Export now ----
    const clicked = await evaluate(cdp, clickButton('Export now'));
    if (!clicked) throw new Error('the Export now button was not found');
    const download = await waitForDownload(downloads);
    steps.archive = { name: download.name, bytes: download.bytes.length };

    const entries = readZipEntries(download.bytes);
    steps.archive.entries = entries.map((entry) => entry.name).sort();
    steps.archive.sizes = Object.fromEntries(entries.map((entry) => [entry.name, entry.size]));

    const manifestEntry = entries.find((entry) => entry.name === 'manifest.json');
    const manifest = JSON.parse(manifestEntry.data.toString('utf8'));
    steps.manifest = {
      formatVersion: manifest.formatVersion,
      appVersion: manifest.appVersion,
      exportedAt: manifest.exportedAt,
      eventCount: manifest.eventCount,
      lastSeq: manifest.lastSeq,
    };
    // The manifest's hashes, checked against the bytes actually extracted.
    steps.hashesMatch = entries
      .filter((entry) => entry.name !== 'manifest.json')
      .every((entry) => manifest.files?.[entry.name]?.sha256 === entry.sha256);
    steps.lastExportAfter = await evaluate(
      cdp,
      `document.querySelector('[data-testid="storage-panel"] .storage-last')?.textContent ?? null`,
    );

    // ---- wipe, with the typed word ----
    const typed = await evaluate(
      cdp,
      `(async () => {
        const wait = (ms) => new Promise((done) => setTimeout(done, ms));
        const input = document.querySelector('[data-testid="storage-panel"] .storage-confirm input');
        if (!input) return 'no input';
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(input, 'wipe');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await wait(50);
        const buttons = [...document.querySelectorAll('[data-testid="storage-panel"] button')];
        const wipe = buttons.find((node) => node.textContent.trim() === 'Wipe all local data');
        if (!wipe) return 'no button';
        if (wipe.disabled) return 'still disabled';
        wipe.click();
        return 'clicked';
      })()`,
    );
    if (typed !== 'clicked') throw new Error(`the wipe was not armed: ${typed}`);

    // The page reloads after a wipe; wait for the shell to come back empty.
    await waitFor(cdp, 'Boolean(document.querySelector(".day-grid")) && !document.querySelector(\'[data-testid="storage-panel"]\')', 'the wipe reload');
    await sleep(500);
    await evaluate(cdp, openStorage);
    await waitFor(cdp, panelReady, 'the storage panel after the wipe');
    await waitFor(
      cdp,
      `document.querySelector('[data-testid="storage-panel"] .storage-facts')?.textContent.includes('No events yet') === true`,
      'the empty record',
    );
    steps.afterWipe = await evaluate(cdp, panelFacts);

    // ---- import the file the browser itself wrote ----
    const document = await cdp.send('DOM.getDocument', { depth: -1 });
    const input = await cdp.send('DOM.querySelector', {
      nodeId: document.root.nodeId,
      selector: '[data-testid="storage-panel"] input[type="file"]',
    });
    if (!input.nodeId) throw new Error('the import file input was not found');
    await cdp.send('DOM.setFileInputFiles', {
      nodeId: input.nodeId,
      files: [download.path],
    });

    await waitFor(
      cdp,
      `Boolean(document.querySelector('[data-testid="storage-panel"] .storage-preview'))`,
      'the import preview',
    );
    steps.preview = await evaluate(
      cdp,
      `document.querySelector('[data-testid="storage-panel"] .storage-preview')?.textContent ?? null`,
    );

    const confirmed = await evaluate(
      cdp,
      `(() => {
        const buttons = [...document.querySelectorAll('[data-testid="storage-panel"] .storage-preview button')];
        const replace = buttons.find((node) => node.textContent.includes('Replace everything'));
        if (!replace) return false;
        replace.click();
        return true;
      })()`,
    );
    if (!confirmed) throw new Error('the import was never confirmed');

    // The import reloads the page too.
    await waitFor(cdp, 'Boolean(document.querySelector(".day-grid")) && !document.querySelector(\'[data-testid="storage-panel"]\')', 'the import reload');
    await sleep(500);
    await evaluate(cdp, openStorage);
    await waitFor(cdp, panelReady, 'the storage panel after the import');
    await waitFor(
      cdp,
      `document.querySelector('[data-testid="storage-panel"] .storage-facts')?.textContent.includes('events') === true`,
      'the restored record',
    );
    steps.afterImport = {
      facts: await evaluate(cdp, panelFacts),
      blocks: await evaluate(
        cdp,
        `[...document.querySelectorAll('.block-title')].map((node) => node.textContent)`,
      ),
    };

    // ---- the narrow screen: the panel must not scroll sideways at 375 px ----
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 375,
      height: 812,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await sleep(300);
    steps.narrow = await evaluate(
      cdp,
      `(() => {
        const panel = document.querySelector('[data-testid="storage-panel"]');
        const doc = document.scrollingElement ?? document.documentElement;
        const widest = panel ? panel.scrollWidth - panel.clientWidth : -1;
        return {
          documentOverflow: doc.scrollWidth - doc.clientWidth,
          panelOverflow: widest,
        };
      })()`,
    );
    await cdp.send('Emulation.clearDeviceMetricsOverride');

    const screenshot = await cdp.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
    });
    await writeFile(screenshotPath, Buffer.from(screenshot.data, 'base64'));

    const summary = { ...steps, exceptions, screenshot: screenshotPath };
    console.log(JSON.stringify(summary, null, 2));

    const problems = [];
    if (steps.archive.entries.length !== 3) {
      problems.push(`the archive holds ${steps.archive.entries.length} entries, not 3`);
    }
    if (steps.manifest.eventCount !== steps.seeded.eventCount) {
      problems.push(
        `the manifest counts ${steps.manifest.eventCount} events but the log held ${steps.seeded.eventCount}`,
      );
    }
    if (!steps.hashesMatch) problems.push('a file in the archive does not match its manifest hash');
    if (!String(steps.afterWipe).includes('No events yet')) problems.push('the wipe left events behind');
    if (!String(steps.afterImport.facts).includes(`${steps.seeded.eventCount} events`)) {
      problems.push('the import did not restore every event');
    }
    if (!steps.afterImport.blocks.includes('Storage proof block')) {
      problems.push('the restored day does not hold the block the archive was made from');
    }
    if (!String(steps.lastExportAfter ?? '').includes('today')) {
      problems.push('the export did not set the last-export time');
    }
    if (steps.narrow.documentOverflow > 1) {
      problems.push(`the page scrolls sideways at 375 px (${steps.narrow.documentOverflow} px)`);
    }
    if (steps.narrow.panelOverflow > 1) {
      problems.push(`the storage panel overflows at 375 px (${steps.narrow.panelOverflow} px)`);
    }
    if (exceptions.length > 0) problems.push(`page exceptions: ${exceptions.join('; ')}`);

    if (problems.length > 0) {
      console.error(`[prove-storage] FAIL: ${problems.join(' | ')}`);
      process.exitCode = 1;
    } else {
      console.log('[prove-storage] PASS: export, wipe and import round-trip in the browser');
    }
  } catch (error) {
    if (braveStderr.trim()) process.stderr.write(braveStderr);
    console.error(`[prove-storage] ${error.message}`);
    process.exitCode = 1;
  } finally {
    socket?.close();
    if (brave.pid !== undefined) {
      try {
        process.kill(-brave.pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
    server.close();
    await rm(profile, { recursive: true, force: true });
  }
}

main();
