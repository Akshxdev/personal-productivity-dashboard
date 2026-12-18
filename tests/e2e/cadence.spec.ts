import {
  test,
  expect,
  type BrowserContext,
  type Locator,
  type Page,
} from '@playwright/test';
import { FIXED_NOW, freezeClock } from './support';

/**
 * The two capture lines on the Cadence archive, driven as a person drives
 * them: type, submit, read the archive back.
 *
 * The note line is one read and one versioned write. The idea line carries its
 * tag in the create itself: the page sends one POST and no following PATCH,
 * which is what a reload between two writes would have split.
 */

interface RequestSent {
  method: string;
  path: string;
  body?: unknown;
}

interface WorkerPort {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
}

interface AppWindow {
  __ppdWorker?: WorkerPort;
  __ppdRequests?: RequestSent[];
}

async function installApp(context: BrowserContext): Promise<void> {
  await freezeClock(context);
  await context.addInitScript(() => {
    const page = window as unknown as AppWindow;
    page.__ppdRequests = [];
    let worker = page.__ppdWorker;
    // The app assigns the worker synchronously after creating it. Recording
    // every request on the way out is the only honest way to see whether a
    // capture was one write or two.
    Object.defineProperty(window, '__ppdWorker', {
      configurable: true,
      get: () => worker,
      set: (value: WorkerPort) => {
        worker = value;
        const post = value.postMessage.bind(value);
        value.postMessage = (message: unknown) => {
          const request = message as { type?: string; method?: string; path?: string; body?: unknown };
          if (request.type === 'request' && request.method && request.path) {
            page.__ppdRequests?.push({
              method: request.method,
              path: request.path,
              body: request.body,
            });
          }
          post(message);
        };
      },
    });
  });
}

async function openApp(page: Page): Promise<void> {
  await page.goto('/dashboard');
  await page.locator('.day-grid').waitFor({ state: 'visible' });
}

async function requestsSent(page: Page): Promise<RequestSent[]> {
  return page.evaluate(() => (window as unknown as AppWindow).__ppdRequests ?? []);
}

function dayKey(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

async function captureIdea(
  page: Page,
  title: string,
  tag: string,
): Promise<Locator> {
  await page.locator('#cadence-idea-text').fill(title);
  await page.locator('#cadence-idea-tag').fill(tag);
  await page.locator('.cadence-ideas .cadence-capture-go').click();
  const card = page.locator('.cadence-idea-card', { hasText: title });
  await expect(card).toBeVisible();
  await expect(page.locator('#cadence-idea-text')).toHaveValue('');
  return card;
}

test('the add and queue lines write through the archive', async ({ page, context }) => {
  await installApp(context);
  await openApp(page);

  await page.getByRole('tab', { name: 'Cadence' }).click();
  await page.locator('.cadence').waitFor({ state: 'visible' });

  // --- the note line: type, submit, read it back on the archive ---
  const noteLine = `a captured note ${Date.now()}`;
  await page.locator('#cadence-note-text').fill(noteLine);
  await page.locator('.cadence-notes .cadence-capture-go').click();

  await expect(page.locator('.cadence-notice[data-tone="ok"]')).toContainText('Added to the note');
  await expect(page.locator('.cadence-note-card')).toContainText(noteLine);

  // --- the idea line: type a title and a tag, submit, read both back ---
  const ideaTitle = `a captured idea ${Date.now()}`;
  await page.locator('#cadence-idea-text').fill(ideaTitle);
  await page.locator('#cadence-idea-tag').fill('research');
  await page.locator('.cadence-ideas .cadence-capture-go').click();

  const ideaCard = page.locator('.cadence-idea-card', { hasText: ideaTitle });
  await expect(ideaCard).toBeVisible();
  await expect(ideaCard.locator('.cadence-idea-tag')).toHaveText('research');
  // The words leave the inputs only after the write answered.
  await expect(page.locator('#cadence-idea-text')).toHaveValue('');
  await expect(page.locator('#cadence-idea-tag')).toHaveValue('');

  // One write, not create-then-patch: the tag rides on the create, so a reload
  // between the two writes cannot lose it.
  const ideaRequests = (await requestsSent(page)).filter(
    (request) => request.path.startsWith('/api/ideas') && request.method !== 'GET',
  );
  expect(ideaRequests.map((request) => request.method)).toEqual(['POST']);
  expect(ideaRequests[0]?.body).toMatchObject({ title: ideaTitle, tags: ['research'] });
});

test('ideas reorder, edit in place, and schedule honestly for today', async ({
  page,
  context,
}) => {
  await installApp(context);
  await openApp(page);
  await page.getByRole('tab', { name: 'Cadence' }).click();
  await page.locator('.cadence').waitFor({ state: 'visible' });

  await captureIdea(page, 'Queue first', 'api');
  await captureIdea(page, 'Queue second', 'ux');

  const titles = page.locator('.cadence-idea-card .cadence-idea-title');
  await expect(titles).toHaveText(['Queue first', 'Queue second']);
  const firstCard = page.locator('.cadence-idea-card', { hasText: 'Queue first' });
  const secondCard = page.locator('.cadence-idea-card', { hasText: 'Queue second' });
  await expect(firstCard.locator('.cadence-idea-q')).toHaveText('Q1');
  await expect(secondCard.locator('.cadence-idea-q')).toHaveText('Q2');

  // Move Q1 down: the list changes only after the reorder write answers.
  await page
    .getByRole('button', { name: 'Move “Queue first” down the queue' })
    .click();
  await expect(page.locator('.cadence-notice')).toContainText(
    'Moved “Queue first” down the queue.',
  );
  await expect(titles).toHaveText(['Queue second', 'Queue first']);
  await expect(firstCard.locator('.cadence-idea-q')).toHaveText('Q2');
  await page.getByRole('button', { name: 'Move “Queue first” up the queue' }).click();
  await expect(titles).toHaveText(['Queue first', 'Queue second']);

  // Inline edit: title, Markdown body and a chip tag; Ctrl+Enter saves.
  await firstCard.locator('.cadence-idea-edit-open').click();
  await firstCard.locator('input[id^="cadence-edit-title-"]').fill('Edited idea');
  await firstCard
    .locator('textarea[id^="cadence-edit-body-"]')
    .fill('## Notes\n\nSome **markdown** body');
  const tagInput = firstCard.locator('input[id^="cadence-edit-tag-"]');
  await tagInput.fill('design');
  await tagInput.press('Enter');
  await expect(firstCard.locator('.cadence-edit-tag', { hasText: 'design' })).toBeVisible();
  await firstCard.locator('textarea[id^="cadence-edit-body-"]').press('Control+Enter');
  await expect(page.locator('.cadence-notice')).toContainText('Saved “Edited idea”.');
  const editedCard = page.locator('.cadence-idea-card', { hasText: 'Edited idea' });
  await expect(editedCard.locator('.cadence-idea-title')).toHaveText('Edited idea');
  await expect(editedCard).toContainText('Some **markdown** body');
  await expect(editedCard.locator('.cadence-idea-tag', { hasText: 'design' })).toBeVisible();

  // Esc cancels an edit without leaving Cadence for the Day view.
  await editedCard.locator('.cadence-idea-edit-open').click();
  await editedCard.locator('input[id^="cadence-edit-title-"]').fill('Should not save');
  await editedCard.locator('input[id^="cadence-edit-title-"]').press('Escape');
  await expect(editedCard.locator('.cadence-idea-title')).toHaveText('Edited idea');
  await expect(page.locator('.cadence')).toBeVisible();

  // Today at 09:30 schedules at 09:30, never the past 09:00 slot.
  const daySelect = editedCard.locator('select.cadence-idea-day');
  await daySelect.selectOption({ label: 'Tomorrow' });
  await expect(
    editedCard.getByRole('button', { name: 'Schedule for Dec 17' }),
  ).toBeVisible();
  await daySelect.selectOption({ label: 'Today' });
  await editedCard.getByRole('button', { name: 'Schedule for Today' }).click();
  await expect(page.locator('.cadence-notice')).toContainText(
    'Scheduled “Edited idea” for Dec 16 · 09:30.',
  );
  const pickRequests = (await requestsSent(page)).filter(
    (request) => request.method === 'POST' && request.path.endsWith('/pick'),
  );
  expect(pickRequests.at(-1)?.body).toMatchObject({
    day: dayKey(FIXED_NOW),
    startMin: 570,
  });

  // The scheduled slot is a clickable chip that jumps to that day's grid.
  const pickChip = editedCard.getByRole('button', { name: 'Dec 16 · 09:30' });
  await expect(pickChip).toBeVisible();
  await pickChip.click();
  await expect(page.locator('.day-grid')).toBeVisible();
  await expect(page.locator('.day-grid')).toContainText('Edited idea');
});

test('done counts and tag pills stay honest while done ideas are hidden', async ({
  page,
  context,
}) => {
  await installApp(context);
  await openApp(page);
  await page.getByRole('tab', { name: 'Cadence' }).click();
  await page.locator('.cadence').waitFor({ state: 'visible' });

  await captureIdea(page, 'Keep api', 'api');
  await captureIdea(page, 'Finish ux', 'ux');

  // The drop form opens cleanly and its confirm stays disabled without a reason.
  const finishing = page.locator('.cadence-idea-card', { hasText: 'Finish ux' });
  await finishing.getByRole('button', { name: 'Drop' }).click();
  await expect(finishing.locator('.cadence-idea-drop-input')).toBeVisible();
  await expect(finishing.getByRole('button', { name: 'Confirm drop' })).toBeDisabled();
  await finishing.getByRole('button', { name: 'Cancel' }).click();
  await expect(finishing.locator('.cadence-idea-drop-input')).toHaveCount(0);

  await finishing.getByRole('button', { name: 'Mark done' }).click();
  await expect(page.locator('.cadence-notice')).toContainText('Marked “Finish ux” done.');
  await expect(page.getByRole('button', { name: 'Show done (1)' })).toBeVisible();
  await expect(page.locator('.cadence-idea-card', { hasText: 'Finish ux' })).toHaveCount(0);
  await expect(page.locator('.cadence-idea-card', { hasText: 'Keep api' })).toBeVisible();
  // No ghost tag pill from the hidden done idea, and only the open idea is counted.
  await expect(page.locator('.cadence-tags')).toContainText('api');
  await expect(page.locator('.cadence-tags')).not.toContainText('ux');
  await expect(page.locator('.cadence-count')).toHaveText('1 of 1 entry');
  await expect(page.locator('[data-filter="ideas"] .cadence-filter-count')).toHaveText('1');

  await page.getByRole('button', { name: 'Show done (1)' }).click();
  const doneCard = page.locator('.cadence-idea-card', { hasText: 'Finish ux' });
  await expect(doneCard).toBeVisible();
  await expect(doneCard.locator('.cadence-idea-status')).toHaveText('Done');
  await expect(page.locator('.cadence-idea-separator')).toContainText('Done & dropped');
  await expect(page.locator('.cadence-tags')).toContainText('ux');
  await expect(page.locator('.cadence-count')).toHaveText('2 of 2 entries');
});
