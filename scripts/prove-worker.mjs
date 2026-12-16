#!/usr/bin/env node
/**
 * Prove the page works with no HTTP service, through the data worker.
 *
 * Builds the app, serves `dist/` on a loopback port, opens it in headless
 * Brave, drives the real UI (a Block, a Session, a Habit tick, a Note), reloads
 * and reads the same facts back. It also watches the network and fails if the
 * page touched `127.0.0.1:4317` at all: the proof is about the worker, so the
 * service must not be in the answer.
 *
 *   node scripts/prove-worker.mjs
 *
 * Prints one JSON object per step and a final summary; exits non-zero on the
 * first failed assertion. The screenshot is written beside the build.
 */
import { execFileSync, spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const dist = join(root, 'dist');
const screenshotPath = join(dist, 'worker-proof.png');
const braveBinary = process.env.BRAVE_BIN ?? 'brave-browser-stable';
const ATTACH_TIMEOUT_MS = 30_000;
const SERVICE_ORIGIN = '127.0.0.1:4317';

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

/** A tiny CDP client: one id counter, promises for replies, handlers for events. */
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

async function waitFor(cdp, expression, what, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate(cdp, expression)) return;
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

async function main() {
  execFileSync('npm', ['run', 'build'], {
    cwd: root,
    stdio: ['ignore', 'ignore', process.stderr],
  });

  const { server, port: pagePort } = await serve();
  const pageUrl = `http://127.0.0.1:${pagePort}/dashboard`;
  const debugPort = await freePort();
  const profile = await mkdtemp(join(tmpdir(), 'ppd-worker-proof-'));
  let braveStderr = '';
  // The launch argument opens the page; `Page.navigate` below is a reload of
  // the same origin, which keeps the first-paint path the same as a real open.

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
    await cdp.send('Network.enable');

    const requests = [];
    const consoleErrors = [];
    cdp.on('Network.requestWillBeSent', (params) => requests.push(params.request?.url ?? ''));
    cdp.on('Runtime.exceptionThrown', (params) =>
      consoleErrors.push(params.exceptionDetails?.text ?? 'exception'),
    );

    await cdp.send('Page.navigate', { url: pageUrl });

    await waitFor(cdp, 'Boolean(document.querySelector(".day-grid"))', 'the day grid');
    await waitFor(
      cdp,
      'document.querySelector(".current-strip")?.dataset.state !== "loading"',
      'the first day read',
    );
    steps.loaded = await evaluate(
      cdp,
      '(() => ({ title: document.title, day: document.querySelector(".shell-date")?.textContent ?? null, url: location.href }))()',
    );

    // ---- a Block, created on the grid with the keyboard, titled, committed ----
    steps.block = await evaluate(
      cdp,
      `(async () => {
        const wait = (ms) => new Promise((done) => setTimeout(done, ms));
        const grid = document.querySelector('.day-grid');
        grid.focus();
        grid.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        for (let i = 0; i < 100 && !document.querySelector('input[aria-label="Block title"]'); i += 1) await wait(30);
        const input = document.querySelector('input[aria-label="Block title"]');
        if (!input) throw new Error('the grid did not open a block title');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(input, 'Worker proof block');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await wait(20);
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        for (let i = 0; i < 200; i += 1) {
          const block = [...document.querySelectorAll('.block')].find((node) =>
            (node.querySelector('.block-title')?.textContent ?? '') === 'Worker proof block',
          );
          if (block) return { label: block.getAttribute('aria-label'), text: block.textContent };
          await wait(30);
        }
        throw new Error('the block never appeared');
      })()`,
    );

    // ---- start the Session with S, then stop it with S ----
    await evaluate(
      cdp,
      `(() => {
        const block = [...document.querySelectorAll('.block')].find((node) =>
          (node.querySelector('.block-title')?.textContent ?? '') === 'Worker proof block',
        );
        block.focus();
        block.dispatchEvent(new KeyboardEvent('keydown', { key: 's', bubbles: true }));
        return true;
      })()`,
    );
    await waitFor(
      cdp,
      'document.querySelector(".current-strip")?.dataset.state === "current"',
      'the session to start',
    );
    steps.sessionStarted = await evaluate(
      cdp,
      '(() => ({ state: document.querySelector(".current-strip")?.dataset.state, title: document.querySelector(".strip-title")?.textContent ?? null }))()',
    );

    await evaluate(
      cdp,
      `(() => {
        const running = document.querySelector('.block[data-running="true"]');
        (running ?? document.activeElement).dispatchEvent(
          new KeyboardEvent('keydown', { key: 's', bubbles: true }),
        );
        return true;
      })()`,
    );
    await waitFor(
      cdp,
      'document.querySelector(".current-strip")?.dataset.state !== "current"',
      'the session to stop',
    );
    steps.sessionStopped = await evaluate(
      cdp,
      '(() => ({ state: document.querySelector(".current-strip")?.dataset.state, running: Boolean(document.querySelector(".block[data-running=true]")) }))()',
    );

    // ---- a Habit, added and ticked on today ----
    steps.habit = await evaluate(
      cdp,
      `(async () => {
        const wait = (ms) => new Promise((done) => setTimeout(done, ms));
        const input = document.querySelector('#habit-new-title');
        if (!input) throw new Error('the habits panel is not on screen');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(input, 'Worker proof habit');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await wait(20);
        document.querySelector('.habits-new button[type="submit"]').click();
        for (let i = 0; i < 200 && !document.querySelector('.habits-row'); i += 1) await wait(30);
        const row = document.querySelector('.habits-row');
        if (!row) throw new Error('the habit did not appear');
        const cell = row.querySelector('.habits-tick[data-today="true"]');
        cell.click();
        for (let i = 0; i < 200 && cell.getAttribute('aria-pressed') !== 'true'; i += 1) await wait(30);
        return { title: row.querySelector('.habits-name-text')?.textContent, pressed: cell.getAttribute('aria-pressed') };
      })()`,
    );

    // ---- a Note, typed and saved ----
    steps.note = await evaluate(
      cdp,
      `(async () => {
        const wait = (ms) => new Promise((done) => setTimeout(done, ms));
        const open = [...document.querySelectorAll('.shell-link')].find((node) =>
          node.textContent.startsWith('Open the note for'),
        );
        open.click();
        for (let i = 0; i < 100 && !document.querySelector('.note-editor'); i += 1) await wait(30);
        const editor = document.querySelector('.note-editor');
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(editor, '# Worker proof\\n\\nWritten with the HTTP service down.');
        editor.dispatchEvent(new Event('input', { bubbles: true }));
        await wait(30);
        document.querySelector('.note-save').click();
        // Wait for the write to be committed, not for the click. "clean" is
        // the page saying the service answered; exiting the loop on a count
        // would let a note that never saved pass the proof.
        let saveState = document.querySelector('.note-save-state')?.getAttribute('data-save') ?? null;
        for (let i = 0; i < 200; i += 1) {
          saveState = document.querySelector('.note-save-state')?.getAttribute('data-save') ?? null;
          if (saveState === 'clean') break;
          await wait(30);
        }
        return {
          markdown: document.querySelector('.note-editor')?.value ?? null,
          status: document.querySelector('.note-save-state')?.textContent ?? null,
          saveState,
        };
      })()`,
    );

    // ---- reload: the same facts, read back through the worker ----
    await cdp.send('Page.reload', { ignoreCache: true });
    await waitFor(cdp, 'Boolean(document.querySelector(".day-grid"))', 'the day grid after reload');
    await waitFor(
      cdp,
      '[...document.querySelectorAll(".block-title")].some((node) => node.textContent === "Worker proof block")',
      'the block after reload',
    );
    await waitFor(cdp, 'Boolean(document.querySelector(".habits-tick[data-today=true]"))', 'the habit after reload');
    await evaluate(
      cdp,
      `(() => {
        const open = [...document.querySelectorAll('.shell-link')].find((node) =>
          node.textContent.startsWith('Open the note for'),
        );
        if (open) open.click();
        return true;
      })()`,
    );
    await waitFor(cdp, 'Boolean(document.querySelector(".note-editor"))', 'the note after reload');
    await sleep(300);
    steps.afterReloadNote = await evaluate(
      cdp,
      `(() => ({
        markdown: document.querySelector('.note-editor')?.value ?? null,
        status: document.querySelector('.note-save-state')?.textContent ?? null,
      }))()`,
    );

    steps.afterReload = await evaluate(
      cdp,
      `(() => {
        const row = document.querySelector('.habits-row');
        return {
          blocks: [...document.querySelectorAll('.block-title')].map((node) => node.textContent),
          habit: row?.querySelector('.habits-name-text')?.textContent ?? null,
          habitPressed: row?.querySelector('.habits-tick[data-today=true]')?.getAttribute('aria-pressed') ?? null,
          note: document.querySelector('.note-editor')?.value ?? null,
          strip: document.querySelector('.current-strip')?.dataset.state ?? null,
        };
      })()`,
    );

    // ---- what the worker itself says, through the page ----
    // A day read keyed off the note drawer's own date, so the proof names the
    // exact day the surfaces are showing.
    const dayKey = await evaluate(
      cdp,
      `(() => {
        const now = new Date();
        const pad = (value) => String(value).padStart(2, '0');
        return now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
      })()`,
    );
    steps.day = await evaluate(
      cdp,
      `(async () => {
        const ask = (method, path) =>
          new Promise((resolve, reject) => {
            const requestId = Math.random().toString(36).slice(2);
            const onMessage = (event) => {
              if (event.data?.requestId !== requestId) return;
              window.__ppdWorker.removeEventListener('message', onMessage);
              if (event.data.type === 'error') reject(new Error(event.data.error));
              else resolve({ status: event.data.status, body: event.data.body });
            };
            window.__ppdWorker.addEventListener('message', onMessage);
            window.__ppdWorker.postMessage({ type: 'request', requestId, method, path });
          });
        const day = await ask('GET', '/api/day/${dayKey}');
        const habits = await ask('GET', '/api/habits?day=${dayKey}');
        const note = await ask('GET', '/api/notes/${dayKey}');
        return {
          blocks: day.body.blocks.map((block) => ({
            title: block.title,
            startMin: block.startMin,
            endMin: block.endMin,
            workedMinutes: block.workedMinutes,
          })),
          sessions: day.body.sessions.map((session) => ({
            blockId: session.blockId,
            minutes: session.minutes,
          })),
          openSession: day.body.openSession ?? null,
          sealed: day.body.sealed,
          habits: habits.body.habits.map((habit) => ({ title: habit.title, ticks: habit.ticks })),
          note: { markdown: note.body.markdown, saved: note.body.saved },
        };
      })()`,
    );

    const screenshot = await cdp.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
    });
    await writeFile(screenshotPath, Buffer.from(screenshot.data, 'base64'));

    const serviceRequests = requests.filter((url) => url.includes(SERVICE_ORIGIN));
    const summary = {
      ...steps,
      dayKey,
      serviceRequests,
      consoleErrors,
      screenshot: screenshotPath,
    };
    console.log(JSON.stringify(summary, null, 2));

    const problems = [];
    if (serviceRequests.length > 0) {
      problems.push(`the page called the HTTP service: ${serviceRequests.join(', ')}`);
    }
    if (!steps.afterReload.blocks.includes('Worker proof block')) {
      problems.push('the block did not survive the reload');
    }
    if (steps.afterReload.habitPressed !== 'true') {
      problems.push('the habit tick did not survive the reload');
    }
    if (!String(steps.afterReload.note ?? '').includes('Worker proof')) {
      problems.push('the note did not survive the reload');
    }
    if (steps.note?.saveState !== 'clean') {
      problems.push('the note never reported itself saved (save state was not "clean")');
    }
    if (!String(steps.afterReloadNote?.status ?? '').includes('saved')) {
      problems.push('the reopened note does not read as saved');
    }
    // The session is the fact most easily lost: it is what makes the block's
    // worked minutes real, and its rows live beside the block's, not in them.
    if (steps.day.sessions.length !== 1) {
      problems.push(
        `the session did not survive the reload (the worker lists ${steps.day.sessions.length})`,
      );
    }
    if (String(steps.day.sessions[0]?.blockId ?? '') === '') {
      problems.push('the session after the reload names no block');
    }
    // Surviving is not enough: the session must survive *stopped*. A
    // `session.stopped` lost in replay would leave it open after the reload —
    // minutes still null, the worker still calling it the open session, the
    // strip still claiming "current" — and a count of sessions would pass.
    if (steps.day.openSession !== null) {
      problems.push('the session is still open after the reload (openSession is not null)');
    }
    if (steps.day.sessions[0]?.minutes == null) {
      problems.push('the session after the reload has no minutes: it was never stopped');
    }
    if (steps.afterReload.strip === 'current') {
      problems.push('the strip still says "current" after the reload: the session reopened');
    }
    if (steps.day.note.saved !== true) {
      problems.push('the note is not saved according to the worker after the reload');
    }
    if (!steps.day.habits.some((habit) => (habit.ticks ?? []).includes(dayKey))) {
      problems.push('the habit tick is not in the worker\'s habits after the reload');
    }
    if (steps.sessionStopped.running) problems.push('the session never stopped');
    if (consoleErrors.length > 0) problems.push(`page exceptions: ${consoleErrors.join('; ')}`);

    if (problems.length > 0) {
      console.error(`[prove-worker] FAIL: ${problems.join(' | ')}`);
      process.exitCode = 1;
    } else {
      console.log('[prove-worker] PASS: the page works with no HTTP service');
    }
  } catch (error) {
    if (braveStderr.trim()) process.stderr.write(braveStderr);
    console.error(`[prove-worker] ${error.message}`);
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
