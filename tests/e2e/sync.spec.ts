import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { checkboxKey } from '../../src/markdown';
import { freezeClock } from './support';

/**
 * Two-context E2EE Sync E2E gates (issue #117, parent spec #112).
 *
 * Runs against the loopback relay harness in `tests/e2e/serve.mjs` which mounts
 * the real `MailboxCore` from `sync-relay/src/core.ts` over `node:sqlite` +
 * real RFC 6455 WebSockets on same-origin `/api/sync/*`.
 */

const DAY = '2026-12-16';
const DIST_SYNC_FILE = new URL('../../dist/sync.html', import.meta.url).href;

interface ReadyMessage {
  type: 'ready';
  lastSeq?: number;
}

interface WorkerHandle {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
}

interface WindowWithWorker {
  __ppdWorker?: WorkerHandle;
  __ppdReady?: ReadyMessage | undefined;
}

async function prepareContext(context: BrowserContext): Promise<void> {
  await freezeClock(context);
  await context.addInitScript(() => {
    const win = window as unknown as WindowWithWorker;
    win.__ppdReady = undefined;
    let worker: WindowWithWorker['__ppdWorker'];
    Object.defineProperty(window, '__ppdWorker', {
      configurable: true,
      get: () => worker,
      set: (value: WindowWithWorker['__ppdWorker']) => {
        worker = value;
        value?.addEventListener('message', (event: MessageEvent) => {
          const data = event.data as { type?: unknown } | null;
          if (data?.type === 'ready') win.__ppdReady = data as ReadyMessage;
        });
      },
    });
  });
}

async function waitWorkerReady(page: Page): Promise<void> {
  await page.waitForFunction(() => Boolean((window as unknown as WindowWithWorker).__ppdWorker));
  await page.waitForFunction(() => Boolean((window as unknown as WindowWithWorker).__ppdReady));
}

async function openDashboard(page: Page): Promise<void> {
  await page.goto('/dashboard');
  await waitWorkerReady(page);
  await page.locator('.day-grid').waitFor({ state: 'visible' });
  await page.waitForFunction(
    () => document.querySelector('.current-strip')?.getAttribute('data-state') !== 'loading',
  );
}

async function openSync(page: Page): Promise<void> {
  await page.goto('/sync');
  await waitWorkerReady(page);
  await page.locator('.sync-page').waitFor({ state: 'visible' });
}

async function workerAsk<T>(page: Page, message: Record<string, unknown>): Promise<T> {
  return page.evaluate((payload) => {
    return new Promise<T>((resolve, reject) => {
      const worker = (window as unknown as WindowWithWorker).__ppdWorker;
      if (!worker) {
        reject(new Error('the page has no data worker'));
        return;
      }
      const requestId = crypto.randomUUID();
      const timer = setTimeout(() => {
        worker.removeEventListener('message', onMessage);
        reject(new Error(`the data worker did not answer ${String(payload.type)}`));
      }, 20_000);

      const onMessage = (event: MessageEvent): void => {
        const data = event.data as
          | { requestId?: string; type?: string; value?: unknown; status?: number; body?: unknown; error?: string }
          | null;
        if (!data || data.requestId !== requestId) return;
        clearTimeout(timer);
        worker.removeEventListener('message', onMessage);
        if (data.type === 'error') {
          reject(new Error(data.error ?? 'the data worker failed'));
        } else if (payload.type === 'request') {
          resolve({ status: data.status, body: data.body } as T);
        } else {
          resolve(data.value as T);
        }
      };

      worker.addEventListener('message', onMessage);
      worker.postMessage({ ...payload, requestId });
    });
  }, message) as Promise<T>;
}

async function apiRequest<T = Record<string, unknown>>(
  page: Page,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  return workerAsk<{ status: number; body: T }>(page, {
    type: 'request',
    method,
    path,
    ...(body !== undefined ? { body } : {}),
  });
}

async function createBlockViaUi(page: Page, title: string): Promise<void> {
  await expect(page.locator('.block-draft')).toHaveCount(0);
  await page.locator('.day-grid').focus();
  await page.keyboard.press('Enter');
  const input = page.locator('input[aria-label="Block title"]');
  await input.waitFor({ state: 'visible' });
  await input.fill(title);
  await input.press('Enter');
  await page.locator('.block-title', { hasText: title }).first().waitFor({ state: 'visible' });
  await expect(page.locator('.block-draft')).toHaveCount(0);
}

async function newIsolatedPair(browser: Browser): Promise<{
  contextA: BrowserContext;
  contextB: BrowserContext;
  pageA: Page;
  pageB: Page;
  shareUrl: string;
}> {
  const contextA = await browser.newContext();
  const contextB = await browser.newContext();
  await prepareContext(contextA);
  await prepareContext(contextB);

  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();

  await openSync(pageA);
  await expect(pageA.locator('.sync-badge')).toContainText('Off');
  await pageA.getByRole('button', { name: 'Enable Sync' }).click();
  await expect(pageA.locator('#sync-share-link')).toBeVisible();
  const shareUrl = await pageA.locator('#sync-share-link').inputValue();
  expect(shareUrl).toContain('/sync#sync=');
  await expect(pageA.locator('.sync-badge')).toContainText('Synced');

  await pageB.goto(shareUrl);
  await waitWorkerReady(pageB);
  await expect(pageB).toHaveURL(/\/sync$/);
  expect(new URL(pageB.url()).hash).toBe('');
  await expect(pageB.locator('.sync-badge')).toContainText('Synced');

  return { contextA, contextB, pageA, pageB, shareUrl };
}

test.describe('two-context E2EE sync gates', () => {
  test('1. zero sync or external network requests when Sync is off', async ({
    page,
    context,
    baseURL,
  }) => {
    await prepareContext(context);
    const origin = new URL(baseURL!).origin;
    const syncRequests: string[] = [];
    const externalRequests: string[] = [];
    const wsConnections: string[] = [];

    page.on('request', (req) => {
      const url = new URL(req.url());
      if (url.pathname.startsWith('/api/sync/')) syncRequests.push(req.url());
      if (url.origin !== origin && !req.url().startsWith('data:') && !req.url().startsWith('blob:')) {
        externalRequests.push(req.url());
      }
    });
    page.on('websocket', (ws) => wsConnections.push(ws.url()));

    await openDashboard(page);
    await createBlockViaUi(page, 'local only baseline');
    await expect(page.locator('.shell-sync-trigger')).toHaveAttribute('aria-label', 'Sync, off');

    await page.reload();
    await waitWorkerReady(page);
    await expect(page.locator('.block-title', { hasText: 'local only baseline' })).toBeVisible();

    await openSync(page);
    await expect(page.locator('.sync-badge')).toContainText('Off');

    expect(syncRequests).toEqual([]);
    expect(externalRequests).toEqual([]);
    expect(wsConnections).toEqual([]);
  });

  test('2. pairing via #sync= strips fragment immediately on /sync and /dashboard redirects', async ({
    browser,
  }) => {
    const { contextA, contextB, shareUrl } = await newIsolatedPair(browser);
    const fragment = new URL(shareUrl).hash;
    expect(fragment.startsWith('#sync=')).toBe(true);

    // Context C opens /dashboard#sync=<secret> -> redirects to /sync and strips fragment.
    const contextC = await browser.newContext();
    await prepareContext(contextC);
    const pageC = await contextC.newPage();
    await pageC.goto(`/dashboard${fragment}`);
    await waitWorkerReady(pageC);
    await expect(pageC).toHaveURL(/\/sync$/);
    expect(new URL(pageC.url()).hash).toBe('');
    await expect(pageC.locator('.sync-badge')).toContainText('Synced');

    // Accidental ?sync= query parameter is stripped and refused with an honest error.
    const secret = fragment.slice('#sync='.length);
    await pageC.goto(`/sync?sync=${encodeURIComponent(secret)}`);
    await waitWorkerReady(pageC);
    expect(new URL(pageC.url()).search).toBe('');
    await expect(pageC.locator('.sync-error-line')).toContainText('#sync=');

    await contextA.close();
    await contextB.close();
    await contextC.close();
  });

  test('3. live block create and edit propagate via WebSocket and persist after reload', async ({
    browser,
  }) => {
    const { contextA, contextB, pageA, pageB } = await newIsolatedPair(browser);

    await openDashboard(pageA);
    await openDashboard(pageB);
    await expect(pageA.locator('.shell-sync-trigger')).toHaveAttribute('aria-label', 'Sync, synced');
    await expect(pageB.locator('.shell-sync-trigger')).toHaveAttribute('aria-label', 'Sync, synced');

    const created = await apiRequest<{ id: string }>(pageA, 'POST', '/api/blocks', {
      day: DAY,
      title: 'Live block A',
      startMin: 600,
      endMin: 660,
    });
    expect(created.status).toBe(201);

    await expect(pageB.locator('.block-title', { hasText: /^Live block A$/ })).toBeVisible();

    const updated = await apiRequest(pageA, 'PATCH', `/api/blocks/${created.body.id}`, {
      title: 'Live block A edited',
    });
    expect(updated.status).toBe(200);

    await expect(pageB.locator('.block-title', { hasText: /^Live block A edited$/ })).toBeVisible();

    await pageB.reload();
    await waitWorkerReady(pageB);
    await expect(pageB.locator('.block-title', { hasText: /^Live block A edited$/ })).toBeVisible();

    await contextA.close();
    await contextB.close();
  });

  test('4. offline divergent edits converge cleanly (blocks, overlapping sessions, note ticks, conflict copy)', async ({
    browser,
  }) => {
    const { contextA, contextB, pageA, pageB } = await newIsolatedPair(browser);
    await openDashboard(pageA);
    await openDashboard(pageB);
    await expect(pageA.locator('.shell-sync-trigger')).toHaveAttribute('aria-label', 'Sync, synced');
    await expect(pageB.locator('.shell-sync-trigger')).toHaveAttribute('aria-label', 'Sync, synced');

    // Seed two shared notes while online so both devices start from identical versions.
    const conflictSeed = await apiRequest<{ note: { id: string; updatedAt: string } }>(
      pageA,
      'POST',
      '/api/notes',
      { day: DAY, title: 'Sprint plan', markdown: 'Initial body' },
    );
    expect(conflictSeed.status).toBe(201);
    const conflictNoteId = conflictSeed.body.note.id;
    const baseUpdatedAt = conflictSeed.body.note.updatedAt;

    const checklistSeed = await apiRequest<{ note: { id: string } }>(
      pageA,
      'POST',
      '/api/notes',
      { day: DAY, title: 'Errands', markdown: '- [ ] Buy milk\n- [ ] Call Sam' },
    );
    expect(checklistSeed.status).toBe(201);
    const checklistNoteId = checklistSeed.body.note.id;

    // Wait until Context B receives both seeded notes.
    await expect
      .poll(async () => {
        const res = await apiRequest<{ notes: Array<{ id: string }> }>(
          pageB,
          'GET',
          `/api/notes?day=${DAY}`,
        );
        return res.body.notes.map((n) => n.id).sort();
      })
      .toEqual([conflictNoteId, checklistNoteId].sort());

    // Take both contexts offline (block relay HTTP + notify runtime offline to close WS).
    await contextA.route('**/api/sync/**', (route) => route.abort('internetdisconnected'));
    await contextB.route('**/api/sync/**', (route) => route.abort('internetdisconnected'));
    await workerAsk(pageA, { type: 'sync-online', online: false });
    await workerAsk(pageB, { type: 'sync-online', online: false });
    await expect(pageA.locator('.shell-sync-trigger')).toHaveAttribute('aria-label', 'Sync, offline');
    await expect(pageB.locator('.shell-sync-trigger')).toHaveAttribute('aria-label', 'Sync, offline');

    // Context A offline edits: block + session + checklist tick + conflicting note write.
    const blockA = await apiRequest<{ id: string }>(pageA, 'POST', '/api/blocks', {
      day: DAY,
      title: 'Offline block A',
      startMin: 600,
      endMin: 660,
    });
    expect(blockA.status).toBe(201);
    expect((await apiRequest(pageA, 'POST', `/api/blocks/${blockA.body.id}/start`)).status).toBe(200);
    expect((await apiRequest(pageA, 'POST', `/api/blocks/${blockA.body.id}/stop`)).status).toBe(200);

    const tickA = await apiRequest<{ markdown: string }>(
      pageA,
      'POST',
      `/api/notes/items/${checklistNoteId}/checks`,
      { key: checkboxKey('Buy milk', 0), checked: true },
    );
    expect(tickA.status).toBe(200);
    expect(tickA.body.markdown).toBe('- [x] Buy milk\n- [ ] Call Sam');

    const editA = await apiRequest(pageA, 'PUT', `/api/notes/items/${conflictNoteId}`, {
      title: 'Sprint plan',
      markdown: 'Laptop edits',
      baseUpdatedAt,
    });
    expect(editA.status).toBe(200);

    // Context B offline edits: overlapping block + overlapping session + conflicting note write.
    const blockB = await apiRequest<{ id: string }>(pageB, 'POST', '/api/blocks', {
      day: DAY,
      title: 'Offline block B',
      startMin: 630,
      endMin: 690,
    });
    expect(blockB.status).toBe(201);
    expect((await apiRequest(pageB, 'POST', `/api/blocks/${blockB.body.id}/start`)).status).toBe(200);
    expect((await apiRequest(pageB, 'POST', `/api/blocks/${blockB.body.id}/stop`)).status).toBe(200);

    const editB = await apiRequest(pageB, 'PUT', `/api/notes/items/${conflictNoteId}`, {
      title: 'Sprint plan',
      markdown: 'Phone edits',
      baseUpdatedAt,
    });
    expect(editB.status).toBe(200);

    // Reconnect both contexts.
    await contextA.unroute('**/api/sync/**');
    await contextB.unroute('**/api/sync/**');
    await workerAsk(pageA, { type: 'sync-online', online: true });
    await workerAsk(pageB, { type: 'sync-online', online: true });

    // Both devices converge to both offline blocks.
    await expect(pageA.locator('.block-title', { hasText: /^Offline block A$/ })).toBeVisible();
    await expect(pageA.locator('.block-title', { hasText: /^Offline block B$/ })).toBeVisible();
    await expect(pageB.locator('.block-title', { hasText: /^Offline block A$/ })).toBeVisible();
    await expect(pageB.locator('.block-title', { hasText: /^Offline block B$/ })).toBeVisible();

    // Both devices converge on the folded checkbox tick and the conflict copy.
    const checkConverged = async (page: Page) => {
      const notesRes = await apiRequest<{
        notes: Array<{ id: string; title: string; markdown: string }>;
      }>(page, 'GET', `/api/notes?day=${DAY}`);
      const errands = notesRes.body.notes.find((n) => n.id === checklistNoteId);
      const sprint = notesRes.body.notes.find((n) => n.id === conflictNoteId);
      const conflict = notesRes.body.notes.find((n) => n.title === 'Sprint plan (sync conflict)');
      return {
        errandsMarkdown: errands?.markdown ?? '',
        sprintMarkdown: sprint?.markdown ?? '',
        conflictTitle: conflict?.title ?? '',
        conflictMarkdown: conflict?.markdown ?? '',
      };
    };

    await expect.poll(() => checkConverged(pageA)).toMatchObject({
      errandsMarkdown: '- [x] Buy milk\n- [ ] Call Sam',
      conflictTitle: 'Sprint plan (sync conflict)',
    });
    await expect.poll(() => checkConverged(pageB)).toMatchObject({
      errandsMarkdown: '- [x] Buy milk\n- [ ] Call Sam',
      conflictTitle: 'Sprint plan (sync conflict)',
    });

    const stateA = await checkConverged(pageA);
    const stateB = await checkConverged(pageB);
    expect(stateA).toEqual(stateB);
    expect([stateA.sprintMarkdown, stateA.conflictMarkdown].sort()).toEqual([
      'Laptop edits',
      'Phone edits',
    ]);

    // Both overlapping sessions survive on both contexts.
    const sessionsOf = async (page: Page) => {
      const dayRes = await apiRequest<{
        blocks: Array<{ id: string }>;
        sessions: Array<{ blockId: string }>;
      }>(page, 'GET', `/api/day/${DAY}`);
      const a = dayRes.body.blocks.some((b) => b.id === blockA.body.id);
      const b = dayRes.body.blocks.some((b) => b.id === blockB.body.id);
      const aSessions = dayRes.body.sessions.filter((s) => s.blockId === blockA.body.id).length;
      const bSessions = dayRes.body.sessions.filter((s) => s.blockId === blockB.body.id).length;
      return { aExists: a, bExists: b, aSessions, bSessions };
    };
    const sessA = await sessionsOf(pageA);
    const sessB = await sessionsOf(pageB);
    expect(sessA).toEqual({ aExists: true, bExists: true, aSessions: 1, bSessions: 1 });
    expect(sessB).toEqual({ aExists: true, bExists: true, aSessions: 1, bSessions: 1 });

    await contextA.close();
    await contextB.close();
  });

  test('5. WebMCP agent write propagates with agent badge; disabling WebMCP keeps Sync active', async ({
    browser,
  }) => {
    const { contextA, contextB, pageA, pageB } = await newIsolatedPair(browser);
    await openDashboard(pageA);
    await openDashboard(pageB);
    await expect(pageA.locator('.shell-sync-trigger')).toHaveAttribute('aria-label', 'Sync, synced');
    await expect(pageB.locator('.shell-sync-trigger')).toHaveAttribute('aria-label', 'Sync, synced');

    // Enable WebMCP in Context A through the Connect AI Agent dialog.
    await pageA.getByRole('button', { name: 'Connect AI Agent' }).click();
    const toggle = pageA.getByRole('switch', { name: 'Allow AI agent access' });
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await pageA.keyboard.press('Escape');

    // Execute a real WebMCP tool call in Context A.
    const toolRes = await workerAsk<{ ok: boolean }>(pageA, {
      type: 'webmcp-call',
      name: 'create_block',
      args: {
        day: DAY,
        title: 'Agent scheduled block',
        startMin: 840,
        endMin: 900,
      },
    });
    expect(toolRes.ok).toBe(true);

    // Block appears live in Context B with its `agent` provenance badge in the Activity Log.
    await expect(pageB.locator('.block-title', { hasText: /^Agent scheduled block$/ })).toBeVisible();
    await pageB.locator('[aria-label="Activity log"]').click();
    const logDrawer = pageB.locator('.log-drawer');
    await expect(logDrawer).toBeVisible();
    const agentRow = logDrawer.locator('.log-row', { hasText: 'Agent scheduled block' }).first();
    await expect(agentRow).toBeVisible();
    await expect(agentRow.locator('.log-actor')).toHaveText('agent');
    await pageB.keyboard.press('Escape');

    // Disable WebMCP (via the confirmation dialog) — Sync stays active and continues propagating.
    await pageA.getByRole('button', { name: 'Connect AI Agent' }).click();
    await pageA.getByRole('switch', { name: 'Allow AI agent access' }).click();
    await pageA.getByRole('button', { name: 'Turn off bridge' }).click();
    await expect(pageA.getByRole('switch', { name: 'Allow AI agent access' })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    await pageA.keyboard.press('Escape');

    await expect(pageA.locator('.shell-sync-trigger')).toHaveAttribute('aria-label', 'Sync, synced');
    await apiRequest(pageA, 'POST', '/api/blocks', {
      day: DAY,
      title: 'Post-WebMCP block',
      startMin: 960,
      endMin: 1020,
    });
    await expect(pageB.locator('.block-title', { hasText: /^Post-WebMCP block$/ })).toBeVisible();

    await contextA.close();
    await contextB.close();
  });

  test('6. two-mode Wipe: unlink+local keeps remote & Context B intact; typed wipe deletes remote & stops Context B', async ({
    browser,
  }) => {
    const { contextA, contextB, pageA, pageB, shareUrl } = await newIsolatedPair(browser);
    await openDashboard(pageA);
    await openDashboard(pageB);

    await apiRequest(pageA, 'POST', '/api/blocks', {
      day: DAY,
      title: 'Keep across unlink',
      startMin: 600,
      endMin: 660,
    });
    await expect(pageB.locator('.block-title', { hasText: /^Keep across unlink$/ })).toBeVisible();

    // Mode 1: Unlink this device & wipe local data on Context A.
    await openSync(pageA);
    await pageA.getByRole('tab', { name: 'Manage' }).click();
    await pageA.getByRole('button', { name: 'Wipe / Unlink…' }).click();
    const dialog1 = pageA.getByRole('dialog');
    await expect(dialog1).toBeVisible();
    await dialog1.getByLabel(/Unlink this device & wipe local data/).check();
    const reloadedAfterUnlink = pageA.waitForEvent('load');
    await dialog1.getByRole('button', { name: 'Unlink & wipe' }).click();
    await reloadedAfterUnlink;
    await waitWorkerReady(pageA);

    await expect(pageA.locator('.sync-badge')).toContainText('Off');
    const countsA = await workerAsk<{ count: number }>(pageA, { type: 'count' });
    expect(countsA.count).toBe(0);

    // Remote mailbox & Context B remain completely intact.
    await expect(pageB.locator('.shell-sync-trigger')).toHaveAttribute('aria-label', 'Sync, synced');
    await expect(pageB.locator('.block-title', { hasText: /^Keep across unlink$/ })).toBeVisible();

    // Re-pair Context A so both contexts are linked again, verifying remote survived.
    await pageA.goto(shareUrl);
    await waitWorkerReady(pageA);
    await expect(pageA.locator('.sync-badge')).toContainText('Synced');
    await openDashboard(pageA);
    await expect(pageA.locator('.block-title', { hasText: /^Keep across unlink$/ })).toBeVisible();

    // Mode 2: Wipe synced copy & all devices (requires typing `wipe`).
    await openSync(pageA);
    await pageA.getByRole('tab', { name: 'Manage' }).click();
    await pageA.getByRole('button', { name: 'Wipe / Unlink…' }).click();
    const dialog2 = pageA.getByRole('dialog');
    await expect(dialog2).toBeVisible();
    await dialog2.getByLabel(/Wipe synced copy & all devices/).check();
    const wipeEverywhere = dialog2.getByRole('button', { name: 'Wipe everywhere' });
    await expect(wipeEverywhere).toBeDisabled();
    await dialog2.locator('#storage-remote-wipe-confirm').fill('wipe');
    await expect(wipeEverywhere).toBeEnabled();

    const reloadedAfterWipeAll = pageA.waitForEvent('load');
    await wipeEverywhere.click();
    await reloadedAfterWipeAll;
    await waitWorkerReady(pageA);

    await expect(pageA.locator('.sync-badge')).toContainText('Off');
    expect((await workerAsk<{ count: number }>(pageA, { type: 'count' })).count).toBe(0);

    // Context B receives live deletion notice and stops syncing without resurrecting data.
    await expect(pageB.locator('.shell-sync-trigger')).toHaveAttribute(
      'aria-label',
      'Sync, deleted remotely',
    );
    await openSync(pageB);
    await expect(pageB.locator('.sync-badge')).toContainText('Deleted on another device');

    // Trying to re-open Context B and push a local edit must not resurrect the mailbox.
    await openDashboard(pageB);
    await apiRequest(pageB, 'POST', '/api/blocks', {
      day: DAY,
      title: 'After remote delete',
      startMin: 720,
      endMin: 780,
    });
    await expect(pageB.locator('.shell-sync-trigger')).toHaveAttribute(
      'aria-label',
      'Sync, deleted remotely',
    );

    // Confirm a brand-new context cannot pull deleted data back from the relay.
    const contextD = await browser.newContext();
    await prepareContext(contextD);
    const pageD = await contextD.newPage();
    await pageD.goto(shareUrl);
    await waitWorkerReady(pageD);
    await expect(pageD.locator('.sync-badge')).toContainText('Deleted on another device');

    await contextA.close();
    await contextB.close();
    await contextD.close();
  });

  test('7. /sync file:// view disables sync cleanly with no spinner or crash', async ({
    page,
    context,
  }) => {
    await freezeClock(context);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(DIST_SYNC_FILE);
    await expect(page.locator('.sync-page')).toBeVisible();
    await expect(page.locator('.sync-badge')).toContainText('Unavailable on file://');
    await expect(
      page.getByRole('heading', { name: 'Sync is unavailable from a local file (file://)' }),
    ).toBeVisible();
    await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
    expect(pageErrors).toEqual([]);
  });

  test('8. desktop (1280x720, 1440x900) and mobile (375x812) zero overflow & header order', async ({
    browser,
  }) => {
    const context = await browser.newContext();
    await prepareContext(context);
    const page = await context.newPage();

    for (const viewport of [
      { width: 1280, height: 720 },
      { width: 1440, height: 900 },
      { width: 375, height: 812 },
    ]) {
      await page.setViewportSize(viewport);

      // Check /dashboard header order and zero overflow.
      await openDashboard(page);
      const dashMetrics = await page.evaluate(() => {
        const vw = window.innerWidth;
        const head = document.querySelector('.shell-head')!;
        const home = document.querySelector('.shell-home-trigger')!;
        const date = document.querySelector('.shell-head-date')!;
        const ai = document.querySelector('[aria-label="Connect AI Agent"]')!;
        const sync = document.querySelector('.shell-sync-trigger')!;
        const alerts = document.querySelector('[aria-label="Alerts settings"]')!;
        const rects = {
          head: head.getBoundingClientRect(),
          home: home.getBoundingClientRect(),
          date: date.getBoundingClientRect(),
          ai: ai.getBoundingClientRect(),
          sync: sync.getBoundingClientRect(),
          alerts: alerts.getBoundingClientRect(),
        };
        return {
          overflowX: document.documentElement.scrollWidth - vw,
          headOverflowX: head.scrollWidth - head.clientWidth,
          homeInsideDate: date.contains(home),
          aiLeftOfSync: rects.ai.right <= rects.sync.left + 1,
          syncLeftOfAlerts: rects.sync.right <= rects.alerts.left + 1,
          allInViewport: [rects.home, rects.ai, rects.sync, rects.alerts].every(
            (r) => r.left >= -1 && r.right <= vw + 1,
          ),
        };
      });
      expect(dashMetrics.overflowX, `/dashboard overflow at ${viewport.width}x${viewport.height}`).toBeLessThanOrEqual(0);
      expect(dashMetrics.headOverflowX, `/dashboard head overflow at ${viewport.width}x${viewport.height}`).toBeLessThanOrEqual(0);
      expect(dashMetrics.homeInsideDate).toBe(true);
      expect(dashMetrics.aiLeftOfSync, `AI left of Sync at ${viewport.width}`).toBe(true);
      expect(dashMetrics.syncLeftOfAlerts, `Sync left of Alerts at ${viewport.width}`).toBe(true);
      expect(dashMetrics.allInViewport, `header controls in viewport at ${viewport.width}`).toBe(true);

      // Check /sync zero overflow (both unpaired and paired with QR visible).
      await openSync(page);
      const syncOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(syncOverflow, `/sync unpaired overflow at ${viewport.width}`).toBeLessThanOrEqual(0);
    }

    // Also verify /sync across all 3 tabs on desktop & mobile (zero overflow + compact height).
    await page.setViewportSize({ width: 1440, height: 900 });
    await openSync(page);
    const unpairedHeight = await page.evaluate(() => {
      const bar = document.querySelector('.sync-bar')?.getBoundingClientRect().height ?? 0;
      const main = document.querySelector('.sync-main')?.getBoundingClientRect().height ?? 0;
      return { contentHeight: Math.round(bar + main), scrollHeight: document.documentElement.scrollHeight };
    });
    expect(unpairedHeight.contentHeight, '/sync unpaired desktop content height').toBeLessThanOrEqual(860);
    expect(unpairedHeight.scrollHeight, '/sync unpaired desktop scrollHeight').toBeLessThanOrEqual(900);

    await page.getByRole('button', { name: 'Enable Sync' }).click();
    // Auto-selects Pair & Backup tab with QR code immediately visible.
    await expect(page.getByRole('tab', { name: 'Pair & Backup' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(page.locator('.sync-qr-svg')).toBeVisible();
    await page.getByRole('button', { name: 'Reveal 24-word recovery phrase' }).click();
    await expect(page.getByTestId('recovery-phrase')).toBeVisible();

    for (const tabName of ['Network', 'Pair & Backup', 'Manage'] as const) {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.getByRole('tab', { name: new RegExp(`^${tabName}`) }).click();
      const desktopMetrics = await page.evaluate(() => {
        const bar = document.querySelector('.sync-bar')?.getBoundingClientRect().height ?? 0;
        const main = document.querySelector('.sync-main')?.getBoundingClientRect().height ?? 0;
        return {
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
          contentHeight: Math.round(bar + main),
          scrollHeight: document.documentElement.scrollHeight,
        };
      });
      expect(desktopMetrics.overflowX, `/sync ${tabName} overflow at 1440`).toBeLessThanOrEqual(0);
      expect(desktopMetrics.contentHeight, `/sync ${tabName} content height at 1440x900`).toBeLessThanOrEqual(860);
      expect(desktopMetrics.scrollHeight, `/sync ${tabName} scrollHeight at 1440x900`).toBeLessThanOrEqual(900);

      for (const viewport of [
        { width: 1280, height: 720 },
        { width: 375, height: 812 },
      ]) {
        await page.setViewportSize(viewport);
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        );
        expect(overflow, `/sync ${tabName} overflow at ${viewport.width}`).toBeLessThanOrEqual(0);
      }
    }

    await context.close();
  });

  test('9. Network device rename + Remove (Cancel-first dialog) and Manage Rotate Sync Key flow', async ({
    browser,
  }) => {
    const { contextA, contextB, pageA, pageB, shareUrl } = await newIsolatedPair(browser);
    const oldShareUrl = shareUrl;

    // Seed a local block on Peer B so we can prove Remove keeps local data untouched.
    await openDashboard(pageB);
    await apiRequest(pageB, 'POST', '/api/blocks', {
      day: DAY,
      title: 'Survives peer removal',
      startMin: 600,
      endMin: 660,
    });
    await expect(pageB.locator('.block-title', { hasText: /^Survives peer removal$/ })).toBeVisible();

    // Context A switches to Network tab and verifies keyboard tabs + InfoTip Escape.
    const networkTab = pageA.getByRole('tab', { name: /^Network/ });
    await networkTab.click();
    await networkTab.focus();
    await pageA.keyboard.press('ArrowRight');
    await expect(pageA.getByRole('tab', { name: 'Pair & Backup' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await pageA.keyboard.press('ArrowLeft');
    await expect(networkTab).toHaveAttribute('aria-selected', 'true');

    const relayTipTrigger = pageA.getByRole('button', { name: 'About encrypted relay' });
    await relayTipTrigger.focus();
    await expect(pageA.getByRole('tooltip')).toBeVisible();
    await pageA.keyboard.press('Escape');
    await expect(pageA.getByRole('tooltip')).toHaveCount(0);

    const peerRows = pageA.locator('.sync-device-row[data-current="false"]');
    await expect(peerRows).toHaveCount(1);

    // Rename current device inline on Peer A.
    await pageA.getByRole('button', { name: 'Rename' }).click();
    const renameInput = pageA.locator('#sync-device-rename');
    await renameInput.fill('Desk Browser A');
    await pageA.getByRole('button', { name: 'Save' }).click();
    await expect(pageA.locator('.sync-device-row[data-current="true"]')).toContainText(
      'Desk Browser A',
    );

    // Click Remove on Peer B -> Cancel-first alertdialog -> Escape cancels safely, then confirm Remove device.
    const removeBtn = peerRows.first().getByRole('button', { name: /^Remove / });
    await removeBtn.click();
    const removeDialog = pageA.getByRole('alertdialog');
    await expect(removeDialog).toBeVisible();
    await expect(removeDialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await pageA.keyboard.press('Escape');
    await expect(removeDialog).toBeHidden();
    await expect(pageA.locator('.sync-device-row[data-current="false"]')).toHaveCount(1);

    await removeBtn.click();
    await expect(removeDialog).toBeVisible();
    await expect(removeDialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await removeDialog.getByRole('button', { name: 'Remove device' }).click();
    await expect(removeDialog).toBeHidden();
    await expect(pageA.locator('.sync-device-row[data-current="false"]')).toHaveCount(0);

    // Peer B auto-unlinks with removedByPeer notice while keeping its local schedule blocks!
    await openSync(pageB);
    await expect(pageB.locator('.sync-badge')).toContainText('Off');
    await expect(pageB.locator('.sync-alert-banner')).toContainText(
      'This device was removed from sync by another device.',
    );
    await openDashboard(pageB);
    await expect(pageB.locator('.block-title', { hasText: /^Survives peer removal$/ })).toBeVisible();

    // Pair a third Context C on the old key before rotating.
    const contextC = await browser.newContext();
    await prepareContext(contextC);
    const pageC = await contextC.newPage();
    await pageC.goto(oldShareUrl);
    await waitWorkerReady(pageC);
    await expect(pageC.locator('.sync-badge')).toContainText('Synced');

    // Peer A opens Manage tab -> Rotate Sync Key… -> Cancel-first dialog -> Rotate Sync Key.
    await pageA.getByRole('tab', { name: 'Manage' }).click();
    const oldMailbox = await pageA.locator('.sync-fact-mailbox span').first().textContent();
    await pageA.getByRole('button', { name: 'Rotate Sync Key…' }).click();
    const rotateDialog = pageA.getByRole('alertdialog');
    await expect(rotateDialog).toBeVisible();
    await expect(rotateDialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await rotateDialog.getByRole('button', { name: 'Rotate Sync Key' }).click();
    await expect(rotateDialog).toBeHidden();

    // Lands automatically on Pair & Backup tab with a fresh QR code and new share link.
    await expect(pageA.getByRole('tab', { name: 'Pair & Backup' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(pageA.locator('.sync-qr-svg')).toBeVisible();
    const newShareUrl = await pageA.locator('#sync-share-link').inputValue();
    expect(newShareUrl).toContain('/sync#sync=');
    expect(newShareUrl).not.toBe(oldShareUrl);

    await pageA.getByRole('tab', { name: 'Manage' }).click();
    const newMailbox = await pageA.locator('.sync-fact-mailbox span').first().textContent();
    expect(newMailbox).not.toBe(oldMailbox);

    // Old paired Context C sees remote deletion of the old mailbox.
    await expect
      .poll(async () => (await pageC.locator('.sync-badge').textContent()) ?? '')
      .toContain('Deleted on another device');

    await contextA.close();
    await contextB.close();
    await contextC.close();
  });
});
