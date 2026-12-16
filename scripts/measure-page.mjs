#!/usr/bin/env node
/**
 * Measure the built page the way constraint 3 asks: with a number, not a feeling.
 *
 * Builds the page, launches Brave headless against the built file over the
 * DevTools protocol, and prints the document timings as JSON:
 *
 *   { "domContentLoadedMs": 41.2, "firstPaintMs": 58.4, "loadMs": 73.1 }
 *
 * Run it a few times and take the median; the first run pays the cold disk.
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const ENTRY_FILES = {
  'index.html': join(root, 'dist', 'index.html'),
  'manual.html': join(root, 'dist', 'manual.html'),
  'dashboard.html': join(root, 'dist', 'dashboard.html'),
};
const braveBinary = process.env.BRAVE_BIN ?? 'brave-browser-stable';
const ATTACH_TIMEOUT_MS = 20_000;

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

/** Ask the OS for a port, then release it for Brave to bind. */
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function waitForPageTarget(port) {
  const deadline = Date.now() + ATTACH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = await response.json();
      const page = targets.find(
        (target) => target.type === 'page' && String(target.url).startsWith('file:'),
      );
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch {
      // The port is not listening yet; keep polling.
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

function send(socket, nextId, method, params = {}) {
  const id = nextId.value++;
  return new Promise((resolve, reject) => {
    const onMessage = (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.id !== id) return;
      socket.removeEventListener('message', onMessage);
      if (message.error) reject(new Error(`${method}: ${message.error.message}`));
      else resolve(message.result);
    };
    socket.addEventListener('message', onMessage);
    socket.send(JSON.stringify({ id, method, params }));
  });
}

const TIMING_EXPRESSION = `(() => {
  const nav = performance.getEntriesByType('navigation')[0];
  const paints = performance.getEntriesByType('paint');
  const paint =
    paints.find((entry) => entry.name === 'first-contentful-paint') ??
    paints.find((entry) => entry.name === 'first-paint');
  return {
    readyState: document.readyState,
    domContentLoadedMs: nav ? nav.domContentLoadedEventEnd : null,
    firstPaintMs: paint ? paint.startTime : null,
    loadMs: nav ? nav.loadEventEnd : null,
  };
})()`;

async function readTiming(socket, nextId) {
  const deadline = Date.now() + ATTACH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const result = await send(socket, nextId, 'Runtime.evaluate', {
      expression: TIMING_EXPRESSION,
      returnByValue: true,
    });
    const timing = result.result?.value;
    if (
      timing &&
      timing.readyState === 'complete' &&
      timing.domContentLoadedMs > 0 &&
      timing.loadMs > 0 &&
      timing.firstPaintMs !== null
    ) {
      return {
        domContentLoadedMs: Number(timing.domContentLoadedMs.toFixed(1)),
        firstPaintMs: Number(timing.firstPaintMs.toFixed(1)),
        loadMs: Number(timing.loadMs.toFixed(1)),
      };
    }
    await sleep(50);
  }
  throw new Error('Timed out waiting for the document timing entries');
}

async function measureOnce(pageUrl) {
  const port = await freePort();
  const profile = await mkdtemp(join(tmpdir(), 'ppd-measure-'));
  let braveStderr = '';

  const brave = spawn(
    braveBinary,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--ozone-platform=headless',
      `--remote-debugging-port=${port}`,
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
    // Its own process group, so the wrapper script and the browser die together.
    { stdio: ['ignore', 'ignore', 'pipe'], detached: true },
  );
  brave.stderr.on('data', (chunk) => {
    braveStderr += chunk.toString();
  });

  let socket;
  try {
    const webSocketDebuggerUrl = await waitForPageTarget(port);
    socket = await connect(webSocketDebuggerUrl);
    return await readTiming(socket, { value: 1 });
  } catch (error) {
    if (braveStderr.trim()) process.stderr.write(braveStderr);
    throw error;
  } finally {
    socket?.close();
    if (brave.pid !== undefined) {
      try {
        process.kill(-brave.pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
    await rm(profile, { recursive: true, force: true });
  }
}

/**
 * The nearest-rank percentile. Used instead of a mean because the number that
 * matters is the slow page, not the average one: a cold disk or a busy machine
 * must show up in the figure the budget is judged against.
 */
function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil(fraction * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index];
}

async function main() {
  execFileSync('npm', ['run', 'build'], {
    cwd: root,
    stdio: ['ignore', 'ignore', process.stderr],
  });

  // `node scripts/measure-page.mjs 20` runs twenty pages and prints the p95.
  // `--entry index.html|manual.html|dashboard.html` picks which built page
  // to measure; the Dashboard workspace is the default.
  const args = process.argv.slice(2);
  let entry = 'dashboard.html';
  let runsArg = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--entry') {
      entry = args[index + 1] ?? '';
      index += 1;
      continue;
    }
    if (arg.startsWith('--entry=')) {
      entry = arg.slice('--entry='.length);
      continue;
    }
    if (runsArg === null && /^\d+$/.test(arg)) runsArg = arg;
  }
  if (!(entry in ENTRY_FILES)) {
    console.error(`[measure-page] unknown entry ${entry}; use index.html, manual.html or dashboard.html`);
    process.exit(1);
  }
  const runs = Math.max(1, Number(runsArg ?? 1) || 1);
  const pageUrl = pathToFileURL(ENTRY_FILES[entry]).href;
  console.log(JSON.stringify({ entry }));
  const results = [];

  for (let run = 0; run < runs; run += 1) {
    const timing = await measureOnce(pageUrl);
    results.push(timing);
    console.log(JSON.stringify(timing));
  }

  if (runs > 1) {
    // The first page pays the cold disk and the first browser start. It is
    // reported, then excluded: a budget about how the page feels on the
    // hundredth open must not be decided by the first one after a boot.
    const warmup = results.shift();
    console.log(
      JSON.stringify({
        discardedWarmupFirstPaintMs: warmup.firstPaintMs,
        measuredRuns: results.length,
      }),
    );

    const firstPaints = results.map((entry) => entry.firstPaintMs);
    console.log(
      JSON.stringify({
        runs: results.length,
        medianFirstPaintMs: percentile(firstPaints, 0.5),
        p95FirstPaintMs: percentile(firstPaints, 0.95),
        p95DomContentLoadedMs: percentile(
          results.map((entry) => entry.domContentLoadedMs),
          0.95,
        ),
        p95LoadMs: percentile(
          results.map((entry) => entry.loadMs),
          0.95,
        ),
        maxFirstPaintMs: Math.max(...firstPaints),
      }),
    );
  }
}

main().catch((error) => {
  console.error(`[measure-page] ${error.message}`);
  process.exit(1);
});
