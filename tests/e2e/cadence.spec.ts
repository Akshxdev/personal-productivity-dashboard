import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { freezeClock } from './support';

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
    try {
      localStorage.setItem('ppd.seenManual', '2026-01-01T00:00:00.000Z');
    } catch {
      // A context without localStorage still opens the app; the manual opens.
    }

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
  await page.goto('/');
  await page.locator('.day-grid').waitFor({ state: 'visible' });
}

async function requestsSent(page: Page): Promise<RequestSent[]> {
  return page.evaluate(() => (window as unknown as AppWindow).__ppdRequests ?? []);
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
