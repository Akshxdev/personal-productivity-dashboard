import { writeFileSync } from 'node:fs';
import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { freezeClock } from './support';

/**
 * The four browser gates from spec v2, Testing item 2:
 *
 *   1. kill mid-write: acknowledged Events survive, sequences stay unique
 *   2. two tabs: both lists converge without a page reload
 *   3. reload and a corrupted checkpoint: the view rebuilds from the log
 *   4. export -> wipe -> import: the archive restores the record
 *
 * Every fact is read through the app's own surfaces or the data worker's own
 * messages. The journal is inspected in IndexedDB only where the gate is
 * explicitly about the record's rows (one row per Event, no duplicate seq).
 *
 * The runner starts the static server and probes which engines can launch.
 * The tests themselves name the engine they ran on in their output.
 */

interface ReadyMessage {
  type: 'ready';
  lastSeq?: number;
  readOnly?: boolean;
  recoveredFromCorruption?: boolean;
  warnings?: string[];
}

interface WindowWithGates extends Window {
  __ppdReady?: ReadyMessage | undefined;
  __acks?: number[] | undefined;
  __burstDone?: boolean | undefined;
  __burstError?: string | null | undefined;
}

interface JournalRow {
  seq: number;
  id: string;
  kind: string;
}

/** Remember the worker's `ready` report across reloads. */
async function installGates(context: BrowserContext): Promise<void> {
  await freezeClock(context);
  await context.addInitScript(() => {
    const gates = window as unknown as WindowWithGates;
    gates.__ppdReady = undefined;
    let worker: { addEventListener(type: 'message', listener: (event: MessageEvent) => void): void } | undefined;

    // The app assigns `window.__ppdWorker` synchronously after construction.
    // Intercepting the assignment lets the test keep the boot report across a
    // reload, which is where `recoveredFromCorruption` is decided.
    Object.defineProperty(window, '__ppdWorker', {
      configurable: true,
      get: () => worker,
      set: (value: typeof worker) => {
        worker = value;
        value?.addEventListener('message', (event: MessageEvent) => {
          const data = event.data as { type?: unknown } | null;
          if (data?.type === 'ready') gates.__ppdReady = data as ReadyMessage;
        });
      },
    });
  });
}

async function waitReady(page: Page): Promise<void> {
  await page.waitForFunction(() => Boolean((window as unknown as WindowWithGates).__ppdWorker));
  await page.waitForFunction(() => Boolean((window as unknown as WindowWithGates).__ppdReady));
  await page.locator('.day-grid').waitFor({ state: 'visible' });
  await page.waitForFunction(
    () => document.querySelector('.current-strip')?.getAttribute('data-state') !== 'loading',
  );
}

async function openApp(page: Page): Promise<void> {
  await page.goto('/dashboard');
  await waitReady(page);
}

/** Send one message to the engine and resolve its `value`. */
async function engineAsk<T>(page: Page, message: Record<string, unknown>): Promise<T> {
  return page.evaluate((payload) => {
    return new Promise<T>((resolve, reject) => {
      const worker = (
        window as unknown as {
          __ppdWorker?: {
            postMessage(message: unknown): void;
            addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
            removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
          };
        }
      ).__ppdWorker;
      if (!worker) {
        reject(new Error('the page has no data worker'));
        return;
      }
      const requestId = crypto.randomUUID();
      const timer = setTimeout(() => {
        worker.removeEventListener('message', onMessage);
        reject(new Error(`the data worker did not answer ${String(payload.type)}`));
      }, 15_000);

      const onMessage = (event: MessageEvent): void => {
        const data = event.data as
          | { requestId?: string; type?: string; value?: unknown; error?: string }
          | null;
        if (!data || data.requestId !== requestId) return;
        clearTimeout(timer);
        worker.removeEventListener('message', onMessage);
        if (data.type === 'error') reject(new Error(data.error ?? 'the data worker failed'));
        else resolve(data.value as T);
      };

      worker.addEventListener('message', onMessage);
      worker.postMessage({ ...payload, requestId });
    });
  }, message) as Promise<T>;
}

async function readJournalRows(page: Page): Promise<JournalRow[]> {
  return page.evaluate(() => {
    return new Promise<JournalRow[]>((resolve, reject) => {
      const open = indexedDB.open('ppd');
      open.onerror = () => reject(open.error ?? new Error('could not open the journal'));
      open.onsuccess = () => {
        const db = open.result;
        const transaction = db.transaction(['events'], 'readonly');
        const request = transaction.objectStore('events').getAll();
        request.onerror = () => reject(request.error ?? new Error('could not read the journal'));
        request.onsuccess = () => {
          const rows = (request.result as Array<{ seq: number; id: string; kind: string }>).map(
            (row) => ({ seq: row.seq, id: row.id, kind: row.kind }),
          );
          db.close();
          resolve(rows);
        };
      };
    });
  });
}

async function readCheckpoint(page: Page): Promise<{ lastSeq: number; bytes: number } | null> {
  return page.evaluate(() => {
    return new Promise<{ lastSeq: number; bytes: number } | null>((resolve, reject) => {
      const open = indexedDB.open('ppd');
      open.onerror = () => reject(open.error ?? new Error('could not open the journal'));
      open.onsuccess = () => {
        const db = open.result;
        const transaction = db.transaction(['checkpoints'], 'readonly');
        const request = transaction.objectStore('checkpoints').get('current');
        request.onerror = () => reject(request.error ?? new Error('could not read the checkpoint'));
        request.onsuccess = () => {
          const stored = request.result as
            | { lastSeq?: number; bytes?: { byteLength?: number } }
            | undefined;
          db.close();
          if (stored === undefined) {
            resolve(null);
            return;
          }
          resolve({
            lastSeq: typeof stored.lastSeq === 'number' ? stored.lastSeq : -1,
            bytes: stored.bytes?.byteLength ?? 0,
          });
        };
      };
    });
  });
}

/** Replace the stored checkpoint with a record whose bytes are not SQLite. */
async function corruptCheckpoint(page: Page, lastSeq: number): Promise<void> {
  await page.evaluate((seq) => {
    return new Promise<void>((resolve, reject) => {
      const open = indexedDB.open('ppd');
      open.onerror = () => reject(open.error ?? new Error('could not open the journal'));
      open.onsuccess = () => {
        const db = open.result;
        const transaction = db.transaction(['checkpoints'], 'readwrite');
        transaction.onerror = () =>
          reject(transaction.error ?? new Error('could not write the checkpoint'));
        transaction.oncomplete = () => {
          db.close();
          resolve();
        };
        transaction.objectStore('checkpoints').put(
          { lastSeq: seq, bytes: new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00, 0x01, 0x02, 0x03]) },
          'current',
        );
      };
    });
  }, lastSeq);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function createBlock(page: Page, title: string): Promise<void> {
  const grid = page.locator('.day-grid');
  // A commit is a saving draft for a moment. Wait for the draft to leave
  // before the next Enter, or the grid's focus is lost when the input unmounts
  // and the keypress lands on the body.
  await expect(page.locator('.block-draft')).toHaveCount(0);

  await grid.focus();
  await page.keyboard.press('Enter');

  const input = page.locator('input[aria-label="Block title"]');
  await input.waitFor({ state: 'visible' });
  await input.fill(title);
  await input.press('Enter');

  const titleMatcher = new RegExp(`^${escapeRegExp(title)}$`);
  await page.locator('.block-title', { hasText: titleMatcher }).first().waitFor({ state: 'visible' });
  await expect(page.locator('.block-draft')).toHaveCount(0);
  // The new Block is focused on the next frame. Let that frame land before the
  // next Enter, or it steals focus from the next draft and cancels it.
  await page.waitForTimeout(60);
}

async function createHabit(page: Page, title: string): Promise<void> {
  const input = page.locator('#habit-new-title');
  if (!(await input.isVisible())) {
    await page.locator('.habits-open-trigger').click();
    await input.waitFor({ state: 'visible' });
  }
  await input.fill(title);
  await page.locator('.habits-new button[type="submit"]').click();
  await page.locator('.habits-compact-row').filter({ hasText: title }).first().waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
}

async function openStorage(page: Page): Promise<void> {
  await page.getByRole('button', { name: /^Storage, last export/ }).click();
  await page.getByTestId('storage-panel').waitFor({ state: 'visible' });
}

function summarize(rows: JournalRow[]): {
  count: number;
  lastSeq: number;
  uniqueSeq: number;
  uniqueId: number;
  blockCreated: number;
} {
  return {
    count: rows.length,
    lastSeq: rows.reduce((max, row) => (row.seq > max ? row.seq : max), 0),
    uniqueSeq: new Set(rows.map((row) => row.seq)).size,
    uniqueId: new Set(rows.map((row) => row.id)).size,
    blockCreated: rows.filter((row) => row.kind === 'block.created').length,
  };
}

test.describe('browser gates', () => {
  test('1. kill mid-write: acknowledged Events are not lost and seq is unique', async ({
    page,
    context,
    browserName,
  }, testInfo) => {
    await installGates(context);
    await openApp(page);
    console.log(`[gate 1] engine: ${browserName}`);

    const baseline = await engineAsk<{ lastSeq: number }>(page, { type: 'max-seq' });
    await page.evaluate(() => {
      const gates = window as unknown as WindowWithGates;
      gates.__acks = [];
      const worker = gates.__ppdWorker;
      worker?.addEventListener('message', (event: MessageEvent) => {
        const data = event.data as { type?: string; lastSeq?: number } | null;
        if (data?.type === 'events-appended' && typeof data.lastSeq === 'number') {
          gates.__acks?.push(data.lastSeq);
        }
      });
    });

    // Start the burst in the page and return immediately, so the test can
    // close the renderer while writes are still being acknowledged.
    const burstCount = 200;
    await page.evaluate((count) => {
      const gates = window as unknown as WindowWithGates;
      gates.__burstDone = false;
      gates.__burstError = null;
      void (async () => {
        const wait = (ms: number): Promise<void> =>
          new Promise((resolve) => setTimeout(resolve, ms));
        try {
          for (let index = 0; index < count; index += 1) {
            const before = document.querySelectorAll('.block').length;
            const grid = document.querySelector<HTMLElement>('.day-grid');
            if (!grid) throw new Error('the day grid disappeared');
            grid.focus();
            grid.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

            let input: HTMLInputElement | null = null;
            for (let tries = 0; tries < 200 && input === null; tries += 1) {
              await wait(5);
              input = document.querySelector<HTMLInputElement>('input[aria-label="Block title"]');
            }
            if (!input) throw new Error(`no title input for burst block ${index}`);

            const setter = Object.getOwnPropertyDescriptor(
              HTMLInputElement.prototype,
              'value',
            )?.set;
            setter?.call(input, `kill ${index}`);
            input.dispatchEvent(new Event('input', { bubbles: true }));
            await wait(0);
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

            for (let tries = 0; tries < 400; tries += 1) {
              if (document.querySelectorAll('.block').length > before) break;
              await wait(5);
            }
            // Let the saving draft unmount and the new Block's focus land
            // before focusing the grid again.
            for (let tries = 0; tries < 400; tries += 1) {
              if (!document.querySelector('.block-draft')) break;
              await wait(5);
            }
            await wait(60);
          }
          gates.__burstDone = true;
        } catch (error) {
          gates.__burstError = error instanceof Error ? error.message : String(error);
          gates.__burstDone = true;
        }
      })();
    }, burstCount);

    await page.waitForFunction(
      () => ((window as unknown as WindowWithGates).__acks?.length ?? 0) >= 20,
    );
    const beforeKill = await page.evaluate(() => {
      const gates = window as unknown as WindowWithGates;
      const acks = gates.__acks ?? [];
      return {
        acked: acks.length,
        ackedLastSeq: acks.length === 0 ? 0 : (acks[acks.length - 1] ?? 0),
        done: gates.__burstDone === true,
        error: gates.__burstError ?? null,
      };
    });

    expect(beforeKill.error).toBeNull();
    expect(beforeKill.acked).toBeGreaterThanOrEqual(20);
    expect(beforeKill.done, 'the burst finished before the renderer was killed').toBe(false);

    // Close the renderer while the next write is in flight. This is the kill.
    await page.close();

    const reopened = await context.newPage();
    await openApp(reopened);

    const rows = await readJournalRows(reopened);
    const facts = summarize(rows);
    const count = await engineAsk<{ count: number; lastSeq: number; projectionCount: number }>(
      reopened,
      { type: 'count' },
    );

    const acknowledgedFrom = baseline.lastSeq + 1;
    const acknowledgedSeqs = rows
      .map((row) => row.seq)
      .filter((seq) => seq >= acknowledgedFrom && seq <= beforeKill.ackedLastSeq);

    console.log(
      `[gate 1] ${browserName}: baseline=${baseline.lastSeq} acked=${beforeKill.acked} ackedLastSeq=${beforeKill.ackedLastSeq} rows=${facts.count} lastSeq=${facts.lastSeq} projection=${count.projectionCount}`,
    );

    expect(
      acknowledgedSeqs.length,
      'every acknowledged Event is still in the journal',
    ).toBe(beforeKill.ackedLastSeq - baseline.lastSeq);
    expect(facts.uniqueSeq, 'no duplicate seq in IndexedDB').toBe(facts.count);
    expect(facts.uniqueId, 'no duplicate Event id in IndexedDB').toBe(facts.count);
    expect(facts.lastSeq, 'seq is contiguous from 1').toBe(facts.count);
    expect(count.count, 'the worker sees the same journal count').toBe(facts.count);
    expect(count.lastSeq).toBe(facts.lastSeq);

    testInfo.annotations.push({ type: 'evidence', description: JSON.stringify({
      engine: browserName,
      baseline: baseline.lastSeq,
      acknowledged: beforeKill.acked,
      acknowledgedLastSeq: beforeKill.ackedLastSeq,
      burstDoneBeforeKill: beforeKill.done,
      journal: facts,
      worker: count,
    }) });
  });

  test('2. two tabs: both lists converge without reload and IndexedDB keeps one row per Event', async ({
    page,
    context,
    browserName,
  }, testInfo) => {
    await installGates(context);
    await openApp(page);

    const second = await context.newPage();
    await second.goto('/dashboard');
    await waitReady(second);

    console.log(`[gate 2] engine: ${browserName}`);

    for (let index = 0; index < 5; index += 1) {
      await createBlock(page, `tab A block ${index + 1}`);
    }
    for (let index = 0; index < 5; index += 1) {
      await createBlock(second, `tab B block ${index + 1}`);
    }

    // A page that is in front is not a reload. It only lets the browser give
    // the background tab a normal chance to run its read.
    await page.bringToFront();

    await expect(page.locator('.block')).toHaveCount(10);
    await expect(second.locator('.block')).toHaveCount(10);

    const rows = await readJournalRows(page);
    const facts = summarize(rows);
    const count = await engineAsk<{ count: number; lastSeq: number }>(page, { type: 'count' });

    console.log(
      `[gate 2] ${browserName}: rows=${facts.count} lastSeq=${facts.lastSeq} uniqueSeq=${facts.uniqueSeq} block.created=${facts.blockCreated}`,
    );

    expect(facts.count, 'one row per Event').toBe(10);
    expect(facts.blockCreated, 'each tab created five Blocks').toBe(10);
    expect(facts.lastSeq, 'seq is contiguous').toBe(facts.count);
    expect(facts.uniqueSeq, 'no duplicate seq').toBe(facts.count);
    expect(facts.uniqueId, 'no duplicate Event id').toBe(facts.count);
    expect(count.count).toBe(facts.count);
    expect(count.lastSeq).toBe(facts.lastSeq);

    testInfo.annotations.push({ type: 'evidence', description: JSON.stringify({
      engine: browserName,
      tabACount: await page.locator('.block').count(),
      tabBCount: await second.locator('.block').count(),
      journal: facts,
      worker: count,
    }) });
  });

  test('3. reload and a corrupt checkpoint: the view rebuilds from the log', async ({
    page,
    context,
    browserName,
  }, testInfo) => {
    await installGates(context);
    await openApp(page);
    console.log(`[gate 3] engine: ${browserName}`);

    for (let index = 0; index < 3; index += 1) {
      await createBlock(page, `checkpoint block ${index + 1}`);
    }

    // The engine checkpoints every 50 writes or after 60s idle. Asking it to
    // checkpoint now is the engine's own message, not a hand-made record.
    const wrote = await engineAsk<{ wrote: boolean; lastSeq: number }>(page, {
      type: 'checkpoint',
    });
    expect(wrote.wrote, 'a checkpoint was written').toBe(true);

    const before = await readCheckpoint(page);
    expect(before).not.toBeNull();
    expect(before?.lastSeq).toBe(wrote.lastSeq);

    await corruptCheckpoint(page, before?.lastSeq ?? wrote.lastSeq);
    const corrupt = await readCheckpoint(page);
    expect(corrupt?.bytes).toBe(8);

    await page.reload();
    await waitReady(page);

    const ready = await page.evaluate(
      () => (window as unknown as WindowWithGates).__ppdReady ?? null,
    );
    const rows = await readJournalRows(page);
    const facts = summarize(rows);
    const after = await readCheckpoint(page);

    console.log(
      `[gate 3] ${browserName}: recoveredFromCorruption=${String(ready?.recoveredFromCorruption)} blocks=${facts.blockCreated} rows=${facts.count} checkpointAfter=${after === null ? 'none' : String(after.lastSeq)}`,
    );

    await expect(page.locator('.block')).toHaveCount(3);
    await expect(page.locator('.block-title', { hasText: /^checkpoint block 1$/ })).toBeVisible();
    await expect(page.locator('.block-title', { hasText: /^checkpoint block 2$/ })).toBeVisible();
    await expect(page.locator('.block-title', { hasText: /^checkpoint block 3$/ })).toBeVisible();
    expect(ready?.recoveredFromCorruption, 'boot reported the recovery').toBe(true);
    expect(facts.blockCreated, 'the Blocks were replayed from the log').toBe(3);
    expect(facts.lastSeq, 'the log still has contiguous seqs').toBe(facts.count);
    expect(facts.uniqueSeq).toBe(facts.count);
    expect(after, 'the corrupt checkpoint was discarded').toBeNull();

    testInfo.annotations.push({ type: 'evidence', description: JSON.stringify({
      engine: browserName,
      checkpointBefore: before,
      checkpointAfter: after,
      recoveredFromCorruption: ready?.recoveredFromCorruption ?? null,
      journal: facts,
    }) });
  });

  test('4. export -> wipe -> import: both a Block and a Habit come back', async ({
    page,
    context,
    browserName,
  }, testInfo) => {
    await installGates(context);
    await openApp(page);
    console.log(`[gate 4] engine: ${browserName}`);

    await createBlock(page, 'archive block');
    await createHabit(page, 'archive habit');

    const beforeRows = await readJournalRows(page);
    const before = summarize(beforeRows);
    expect(before.blockCreated).toBe(1);
    expect(beforeRows.some((row) => row.kind === 'habit.created')).toBe(true);

    await openStorage(page);
    const archivePath = testInfo.outputPath('archive.zip');
    const usesSavePicker = await page.evaluate(() => {
      const host = globalThis as unknown as {
        showSaveFilePicker?: unknown;
        __ppdSavedBytes?: number[] | null;
      };
      if (typeof host.showSaveFilePicker !== 'function') return false;
      host.__ppdSavedBytes = null;
      host.showSaveFilePicker = async () => ({
        async createWritable() {
          const chunks: number[] = [];
          return {
            async write(data: BufferSource) {
              const view =
                data instanceof ArrayBuffer
                  ? new Uint8Array(data)
                  : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
              for (const byte of view) chunks.push(byte);
            },
            async close() {
              host.__ppdSavedBytes = chunks;
            },
          };
        },
      });
      return true;
    });
    const exportButton = page
      .getByTestId('storage-panel')
      .getByRole('button', { name: 'Export now', exact: true })
      .first();
    if (usesSavePicker) {
      await exportButton.click();
      await expect(page.getByTestId('storage-panel').getByText(/^Saved .*verified/).first()).toBeVisible();
      const bytes = await page.evaluate(
        () => (globalThis as unknown as { __ppdSavedBytes?: number[] | null }).__ppdSavedBytes ?? null,
      );
      expect(bytes).not.toBeNull();
      (writeFileSync as unknown as (path: string, data: Uint8Array) => void)(
        archivePath,
        Uint8Array.from(bytes!),
      );
    } else {
      const downloadPromise = page.waitForEvent('download');
      await exportButton.click();
      const download = await downloadPromise;
      await download.saveAs(archivePath);
      await expect(page.getByTestId('storage-panel').getByText(/verified/).first()).toBeVisible();
    }

    const wipeInput = page.locator('.storage-confirm input');
    await wipeInput.fill('wipe');
    const wipeButton = page
      .getByTestId('storage-panel')
      .getByRole('button', { name: 'Wipe all local data', exact: true });
    await expect(wipeButton).toBeEnabled();

    await wipeButton.click();
    const cancelWipe = page.getByRole('button', { name: 'Cancel', exact: true });
    await expect(cancelWipe).toBeFocused();
    await cancelWipe.click();
    expect((await readJournalRows(page)).length).toBe(before.count);

    await wipeButton.click();
    const confirmWipe = page.getByRole('button', {
      name: 'Delete everything permanently',
      exact: true,
    });
    await expect(confirmWipe).toBeVisible();
    const wiped = page.waitForEvent('load');
    await confirmWipe.click();
    await wiped;
    await waitReady(page);

    await openStorage(page);
    await expect(page.getByTestId('storage-panel').getByText('No events yet.')).toBeVisible();
    expect((await readJournalRows(page)).length).toBe(0);

    const fileInput = page.getByTestId('storage-panel').locator('input[type="file"]');
    await fileInput.setInputFiles(archivePath);
    await expect(page.getByTestId('storage-panel').getByText(/Incoming:/).first()).toBeVisible();

    const replace = page
      .getByTestId('storage-panel')
      .getByRole('button', { name: /^Replace everything · \d+ events$/ });
    const imported = page.waitForEvent('load');
    await replace.click();
    await imported;
    await waitReady(page);

    const afterRows = await readJournalRows(page);
    const after = summarize(afterRows);

    console.log(
      `[gate 4] ${browserName}: before=${before.count} after=${after.count} block.created=${after.blockCreated} habits=${afterRows.filter((row) => row.kind === 'habit.created').length} archive=${archivePath}`,
    );

    await expect(page.locator('.block-title', { hasText: /^archive block$/ })).toBeVisible();
    await page.locator('.habits-open-trigger').click();
    await expect(page.locator('.habits-compact-row').filter({ hasText: 'archive habit' })).toBeVisible();
    await page.keyboard.press('Escape');
    expect(after.count, 'the import restored the whole log').toBe(before.count);
    expect(after.lastSeq).toBe(before.lastSeq);
    expect(after.blockCreated).toBe(1);
    expect(afterRows.some((row) => row.kind === 'habit.created')).toBe(true);

    testInfo.annotations.push({ type: 'evidence', description: JSON.stringify({
      engine: browserName,
      archive: archivePath,
      before,
      after,
    }) });
  });
});
