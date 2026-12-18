import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { freezeClock } from './support';

/**
 * The day notes sidebar and the centered note modal, driven end-to-end in a
 * real browser against the data worker: open the day's notes, create multiple
 * notes, click a tile into the centered modal, edit title/body, format and tick
 * a checkbox, save on a single Escape, persist across reload, and delete one
 * note with inline confirmation.
 */

interface WindowWithWorker {
  __ppdReady?: boolean;
  __ppdWorker?: {
    addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  };
}

async function prepare(context: BrowserContext): Promise<void> {
  await freezeClock(context);
  await context.addInitScript(() => {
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
  });
}

async function openApp(page: Page): Promise<void> {
  await page.goto('/dashboard');
  await page.waitForFunction(() => {
    const gates = window as unknown as WindowWithWorker;
    return Boolean(gates.__ppdWorker) && gates.__ppdReady === true;
  });
  await expect(page.locator('.day-grid')).toBeVisible();
  await page.waitForFunction(
    () => document.querySelector('.current-strip')?.getAttribute('data-state') !== 'loading',
  );
}

async function openNotesSidebar(page: Page): Promise<void> {
  await page.locator('.day-grid').focus();
  await page.keyboard.press('/');
  const drawer = page.locator('#note-drawer');
  await expect(drawer).toBeVisible();
  await expect(drawer).toHaveAttribute('aria-label', 'Notes for Wednesday 16 December');
  return;
}

test.describe('the day notes sidebar and centered note modal', () => {
  test('creates multiple notes, edits in the centered modal, single-Esc saves, reloads and deletes', async ({
    page,
    context,
  }) => {
    await prepare(context);
    await openApp(page);

    await openNotesSidebar(page);
    const drawer = page.locator('#note-drawer');
    await expect(drawer.getByText('No notes for this day yet.')).toBeVisible();
    await expect(drawer.getByRole('button', { name: '+ New note' })).toBeVisible();

    // A single Escape closes the empty sidebar and returns focus to its opener.
    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);
    await expect(page.locator('.day-grid')).toBeFocused();

    await openNotesSidebar(page);
    await drawer.getByRole('button', { name: '+ New note' }).click();
    const modal = page.locator('#note-modal');
    await expect(modal).toBeVisible();
    const title = modal.getByLabel('Note title');
    const body = modal.getByLabel('Note text, in markdown');
    await expect(title).toBeFocused();
    await title.fill('Day note');
    await body.fill('First line ');
    await modal.getByRole('button', { name: 'Bold' }).click();
    await expect(body).toHaveValue('First line **bold**');
    await modal.getByRole('button', { name: 'Save' }).click();
    const saveState = modal.locator('.note-save-state');
    await expect(saveState).toHaveAttribute('data-save', 'clean');
    await expect(saveState).toHaveAttribute('data-written', 'true');
    await expect(saveState).toContainText(/^Saved/);

    // One Escape from the markdown textarea flushes and closes immediately.
    await body.focus();
    await page.keyboard.press('Escape');
    await expect(modal).toHaveCount(0);
    await expect(drawer.locator('.note-tile', { hasText: 'Day note' })).toBeVisible();

    // A second note on the same day, saved on one Escape from the title field.
    await drawer.getByRole('button', { name: '+ New note' }).click();
    await expect(modal).toBeVisible();
    await modal.getByLabel('Note title').fill('Second note');
    await modal.getByLabel('Note text, in markdown').fill('Second body');
    await modal.getByLabel('Note title').focus();
    await page.keyboard.press('Escape');
    await expect(modal).toHaveCount(0);
    await expect(drawer.locator('.note-tile')).toHaveCount(2);
    await expect(drawer.locator('.note-tile', { hasText: 'Second note' })).toBeVisible();

    // Clicking a tile opens that note in the centered modal.
    await drawer.locator('.note-tile', { hasText: 'Day note' }).click();
    await expect(modal).toBeVisible();
    await expect(modal.getByLabel('Note title')).toHaveValue('Day note');
    await expect(modal.getByLabel('Note text, in markdown')).toHaveValue('First line **bold**');
    const bodyAgain = modal.getByLabel('Note text, in markdown');
    await bodyAgain.fill('First line **bold**\n\n- [ ] ship it');
    await modal.getByRole('button', { name: 'Save' }).click();
    await expect(modal.locator('.note-save-state')).toHaveAttribute('data-save', 'clean');
    const checkbox = modal.getByRole('checkbox');
    await checkbox.click();
    await expect(checkbox).toBeChecked();
    await expect(bodyAgain).toHaveValue(/\[x\] ship it/);
    // Edit again, then close on one Escape with the change pending.
    await bodyAgain.fill('First line **bold**\n\n- [x] ship it\n\nAfter esc');
    await bodyAgain.focus();
    await page.keyboard.press('Escape');
    await expect(modal).toHaveCount(0);
    await expect(drawer.locator('.note-tile', { hasText: 'Day note' })).toContainText(
      'After esc',
    );

    // Reload: both notes and the ticked checkbox come back from IndexedDB.
    await page.reload();
    await page.waitForFunction(() => {
      const gates = window as unknown as WindowWithWorker;
      return Boolean(gates.__ppdWorker) && gates.__ppdReady === true;
    });
    await expect(page.locator('.day-grid')).toBeVisible();
    await openNotesSidebar(page);
    await expect(drawer.locator('.note-tile')).toHaveCount(2);
    await drawer.locator('.note-tile', { hasText: 'Day note' }).click();
    await expect(modal).toBeVisible();
    await expect(modal.getByLabel('Note title')).toHaveValue('Day note');
    const bodyReloaded = modal.getByLabel('Note text, in markdown');
    await expect(bodyReloaded).toHaveValue(/\[x\] ship it/);
    await expect(bodyReloaded).toHaveValue(/After esc/);
    await expect(modal.getByRole('checkbox')).toBeChecked();

    // Delete with inline confirmation; Escape first cancels the prompt only.
    await modal.getByRole('button', { name: 'Delete note' }).click();
    await expect(modal.getByRole('button', { name: 'Confirm delete' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(modal).toBeVisible();
    await expect(modal.getByRole('button', { name: 'Confirm delete' })).toHaveCount(0);
    await expect(modal.getByRole('button', { name: 'Delete note' })).toBeVisible();
    await modal.getByRole('button', { name: 'Delete note' }).click();
    await modal.getByRole('button', { name: 'Confirm delete' }).click();
    await expect(modal).toHaveCount(0);
    await expect(drawer.locator('.note-tile', { hasText: 'Day note' })).toHaveCount(0);
    await expect(drawer.locator('.note-tile', { hasText: 'Second note' })).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);
  });
});
