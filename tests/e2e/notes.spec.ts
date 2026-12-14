import { test, expect, type BrowserContext, type Page } from '@playwright/test';

/**
 * The Day Note drawer, driven end-to-end in a real browser against the data
 * worker: open on a fresh day, wait for the initial read to settle, type and
 * format markdown, save, confirm committed state on the drawer and rail preview,
 * and verify persistence across reload (ticket #55).
 */

const MANUAL_SEEN_KEY = 'ppd.seenManual';

interface WindowWithWorker {
  __ppdReady?: boolean;
  __ppdWorker?: {
    addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  };
}

async function prepare(context: BrowserContext): Promise<void> {
  await context.addInitScript((key: string) => {
    try {
      localStorage.setItem(key, '2026-01-01T00:00:00.000Z');
    } catch {
      // Contexts without localStorage still open the app.
    }
    const gates = window as unknown as WindowWithWorker;
    gates.__ppdReady = false;
    let worker: WindowWithWorker['__ppdWorker'];
    Object.defineProperty(window, '__ppdWorker', {
      configurable: true,
      get: () => worker,
      set: (value: WindowWithWorker['__ppdWorker']) => {
        worker = value;
        value?.addEventListener('message', (event: MessageEvent) => {
          const data = event.data as { type?: unknown } | null;
          if (data?.type === 'ready') gates.__ppdReady = true;
        });
      },
    });
  }, MANUAL_SEEN_KEY);
}

async function openApp(page: Page): Promise<void> {
  await page.goto('/');
  await page.waitForFunction(() => {
    const gates = window as unknown as WindowWithWorker;
    return Boolean(gates.__ppdWorker) && gates.__ppdReady === true;
  });
  await expect(page.locator('.day-grid')).toBeVisible();
  await page.waitForFunction(
    () => document.querySelector('.current-strip')?.getAttribute('data-state') !== 'loading',
  );
}

test.describe('the day note drawer', () => {
  test('reads, accepts typing and toolbar formatting, saves, and persists across reload', async ({
    page,
    context,
  }) => {
    await prepare(context);
    await openApp(page);

    await page.getByRole('button', { name: /Notes · Open the note for/ }).click();
    const drawer = page.locator('#note-drawer');
    await expect(drawer).toBeVisible();

    // Wait for initial read to settle (must not remain stuck on "Reading the note").
    await expect(drawer).toHaveAttribute('data-load', 'ready');
    await expect(drawer.locator('.note-status')).toHaveCount(0);

    const editor = drawer.getByLabel('Note text, in markdown');
    await expect(editor).toBeFocused();
    await editor.fill('First line ');

    // Toolbar insertion must append formatting and stay in the editor.
    await drawer.getByRole('button', { name: 'Bold' }).click();
    await expect(editor).toHaveValue('First line **bold**');

    await drawer.getByRole('button', { name: 'Save' }).click();
    const saveState = drawer.locator('.note-save-state');
    await expect(saveState).toHaveAttribute('data-save', 'clean');
    await expect(saveState).toHaveAttribute('data-written', 'true');
    await expect(saveState).toContainText(/^Saved/);

    // Close with two-stage Escape (editor -> drawer -> closed); the minimal
    // Notes utility button stays one click away.
    await editor.focus();
    await page.keyboard.press('Escape');
    await expect(drawer).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Notes · Open the note for/ })).toBeVisible();

    // Reload and confirm the committed note comes back from IndexedDB -> sql.js.
    await page.reload();
    await page.waitForFunction(() => {
      const gates = window as unknown as WindowWithWorker;
      return Boolean(gates.__ppdWorker) && gates.__ppdReady === true;
    });
    await expect(page.locator('.day-grid')).toBeVisible();

    await page.getByRole('button', { name: /Notes · Open the note for/ }).click();
    await expect(drawer).toBeVisible();
    await expect(drawer).toHaveAttribute('data-load', 'ready');
    await expect(drawer.getByLabel('Note text, in markdown')).toHaveValue(
      'First line **bold**',
    );
    await expect(drawer.locator('.note-save-state')).toHaveAttribute('data-written', 'true');
  });
});
