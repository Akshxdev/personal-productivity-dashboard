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

async function workerCall(
  page: Page,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  return page.evaluate(
    (req) =>
      new Promise<{ status: number; body: any }>((resolve, reject) => {
        const worker = (window as unknown as AppWindow).__ppdWorker;
        if (!worker) {
          reject(new Error('missing worker'));
          return;
        }
        const requestId = crypto.randomUUID();
        const timer = setTimeout(() => {
          worker.removeEventListener('message', onMessage);
          reject(new Error(`worker timeout ${req.method} ${req.path}`));
        }, 15_000);
        const onMessage = (event: MessageEvent): void => {
          const data = event.data as {
            requestId?: string;
            type?: string;
            status?: number;
            body?: unknown;
            error?: string;
          } | null;
          if (!data || data.requestId !== requestId) return;
          clearTimeout(timer);
          worker.removeEventListener('message', onMessage);
          if (data.type === 'error') {
            reject(new Error(data.error ?? 'worker error'));
            return;
          }
          resolve({ status: data.status ?? 0, body: data.body });
        };
        worker.addEventListener('message', onMessage);
        worker.postMessage({
          type: 'request',
          requestId,
          method: req.method,
          path: req.path,
          body: req.body,
        });
      }),
    { method, path, body },
  );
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

  // --- the note line: type a title and note, submit, read it back ---
  const noteLine = `a captured note ${Date.now()}`;
  await page.locator('#cadence-note-title').fill('Captured note');
  await page.locator('#cadence-note-text').fill(noteLine);
  await page.locator('.cadence-notes .cadence-capture-go').click();

  await expect(page.locator('.cadence-notice[data-tone="ok"]')).toContainText(
    'Added a note for 2026-12-16.',
  );
  await expect(
    page.locator('.cadence-note-card', { hasText: 'Captured note' }),
  ).toContainText(noteLine);
  const noteRequests = (await requestsSent(page)).filter(
    (request) => request.path === '/api/notes' && request.method === 'POST',
  );
  expect(noteRequests).toHaveLength(1);
  expect(noteRequests[0]?.body).toMatchObject({
    day: '2026-12-16',
    title: 'Captured note',
    markdown: noteLine,
  });

  // A second note on the same day is its own card under the same day heading.
  await page.locator('#cadence-note-title').fill('Second note same day');
  await page.locator('#cadence-note-text').fill('Second body');
  await page.locator('.cadence-notes .cadence-capture-go').click();
  await expect(page.locator('.cadence-note-card')).toHaveCount(2);
  const todayGroup = page.locator('.cadence-note-day', { hasText: 'Wednesday, 16 December 2026' });
  await expect(todayGroup.locator('.cadence-note-card')).toHaveCount(2);
  await expect(todayGroup).toContainText('Captured note');
  await expect(todayGroup).toContainText('Second note same day');
  await expect(todayGroup.getByRole('button', { name: 'Open notes' })).toBeVisible();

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

test('notes group by day across Today, Week and All, and open in the sidebar and modal', async ({
  page,
  context,
}) => {
  await installApp(context);
  await openApp(page);
  // Seed two notes today, one tomorrow, one earlier this week and one last week.
  for (const note of [
    { day: '2026-12-16', title: 'Today note', markdown: 'today body' },
    { day: '2026-12-16', title: 'Today second', markdown: 'second today body' },
    { day: '2026-12-17', title: 'Tomorrow note', markdown: 'tomorrow body' },
    { day: '2026-12-14', title: 'Monday note', markdown: 'monday body' },
    { day: '2026-12-08', title: 'Last week note', markdown: 'last week body' },
  ]) {
    const answer = await workerCall(page, 'POST', '/api/notes', note);
    expect(answer.status).toBe(201);
  }

  await page.getByRole('tab', { name: 'Cadence' }).click();
  await page.locator('.cadence').waitFor({ state: 'visible' });
  const notes = page.locator('.cadence-notes');
  await expect(notes.locator('.cadence-note-card')).toHaveCount(5);

  // Default "Today first" puts Today ahead of Tomorrow even when All shows newer dates.
  const dayLabels = await notes.locator('.cadence-note-day-label time').allTextContents();
  expect(dayLabels.slice(0, 2)).toEqual([
    'Wednesday, 16 December 2026',
    'Thursday, 17 December 2026',
  ]);
  await expect(notes.locator('.cadence-note-day-tag[data-rel="today"]')).toHaveText('Today');
  await expect(notes.locator('.cadence-note-day-tag[data-rel="tomorrow"]')).toHaveText('Tomorrow');

  await notes.getByRole('button', { name: 'Newest' }).click();
  expect((await notes.locator('.cadence-note-day-label time').allTextContents()).slice(0, 2)).toEqual([
    'Thursday, 17 December 2026',
    'Wednesday, 16 December 2026',
  ]);
  await notes.getByRole('button', { name: 'Oldest' }).click();
  expect((await notes.locator('.cadence-note-day-label time').allTextContents())[0]).toBe(
    'Tuesday, 8 December 2026',
  );
  await notes.getByRole('button', { name: 'Today first' }).click();

  const range = (name: string) => notes.locator('.cadence-range').getByRole('radio', { name });
  await range('Today').click();
  await expect(notes.locator('.cadence-note-card')).toHaveCount(2);
  await expect(notes.locator('.cadence-note-day')).toHaveCount(1);
  await expect(notes).toContainText('Today note');
  await expect(notes).not.toContainText('Tomorrow note');
  await expect(notes).not.toContainText('Monday note');
  await expect(notes).not.toContainText('Last week note');

  await range('Week').click();
  await expect(notes.locator('.cadence-note-card')).toHaveCount(4);
  await expect(notes).toContainText('Tomorrow note');
  await expect(notes).toContainText('Monday note');
  await expect(notes).not.toContainText('Last week note');

  await range('All').click();
  await expect(notes.locator('.cadence-note-card')).toHaveCount(5);
  await expect(notes).toContainText('Last week note');

  // Open notes for today in the right sidebar, then a tile in the centered modal.
  const todayGroup = notes.locator('.cadence-note-day', { hasText: 'Wednesday, 16 December 2026' });
  await todayGroup.getByRole('button', { name: 'Open notes' }).click();
  const drawer = page.locator('#note-drawer');
  await expect(drawer).toBeVisible();
  await expect(drawer).toContainText('Wednesday 16 December');
  await expect(drawer.getByRole('button', { name: '+ New note' })).toBeVisible();
  await expect(drawer.locator('.note-tile')).toHaveCount(2);
  await drawer.locator('.note-tile', { hasText: 'Today note' }).click();

  const modal = page.locator('#note-modal');
  await expect(modal).toBeVisible();
  await expect(modal).toContainText('Note');
  const title = modal.getByLabel('Note title');
  const body = modal.getByLabel('Note text, in markdown');
  await expect(title).toHaveValue('Today note');
  await expect(body).toHaveValue('today body');

  // Edit title, use the format strip, add and tick a checkbox.
  await title.fill('Today note edited');
  await body.fill('Edited body ');
  await modal.getByRole('button', { name: 'Bold' }).click();
  await expect(body).toHaveValue('Edited body **bold**');
  await body.fill('Edited body **bold**\n\n- [ ] ship it');
  await modal.getByRole('button', { name: 'Save' }).click();
  const saveState = modal.locator('.note-save-state');
  await expect(saveState).toHaveAttribute('data-save', 'clean');
  await expect(saveState).toHaveAttribute('data-written', 'true');
  await expect(saveState).toContainText(/^Saved/);
  const checkbox = modal.getByRole('checkbox');
  await expect(checkbox).not.toBeChecked();
  await checkbox.click();
  await expect(checkbox).toBeChecked();
  await expect(body).toHaveValue(/\[x\] ship it/);
  await expect(saveState).toHaveAttribute('data-save', 'clean');

  // A single Escape from the title field saves pending edits and closes.
  await title.fill('Today note final');
  await title.focus();
  await page.keyboard.press('Escape');
  await expect(modal).toHaveCount(0);
  await expect(drawer.locator('.note-tile', { hasText: 'Today note final' })).toBeVisible();
  // The sidebar stays open; one Escape closes it and returns focus to Cadence.
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);

  // Reloading keeps both edited notes and the ticked checkbox.
  await page.reload();
  await page.locator('.day-grid').waitFor({ state: 'visible' });
  await page.getByRole('tab', { name: 'Cadence' }).click();
  await page.locator('.cadence').waitFor({ state: 'visible' });
  await expect(
    page.locator('.cadence-note-card', { hasText: 'Today note final' }),
  ).toContainText('ship it');
  await page.locator('.cadence-note-card', { hasText: 'Today note final' }).click();
  await expect(page.locator('#note-modal')).toBeVisible();
  await expect(page.locator('#note-modal').getByLabel('Note title')).toHaveValue(
    'Today note final',
  );
});

test('the note date recovers from clearing and a capture on another day widens the range', async ({
  page,
  context,
}) => {
  await installApp(context);
  await openApp(page);
  await page.getByRole('tab', { name: 'Cadence' }).click();
  await page.locator('.cadence').waitFor({ state: 'visible' });
  const notes = page.locator('.cadence-notes');
  const range = (name: string) => notes.locator('.cadence-range').getByRole('radio', { name });

  await range('Today').click();
  await page.locator('#cadence-note-title').fill('Recovery note');
  await page.locator('#cadence-note-text').fill('body');
  await page.locator('#cadence-note-day').fill('');
  await expect(page.locator('.cadence-date-warn')).toContainText('Date is incomplete');
  await expect(page.locator('#cadence-note-day')).toHaveValue('');
  const add = notes.getByRole('button', { name: 'Add' });
  await expect(add).toBeEnabled();
  await page.locator('.cadence-date-today').click();
  await expect(page.locator('#cadence-note-day')).toHaveValue('2026-12-16');
  await expect(page.locator('.cadence-date-warn')).toHaveCount(0);

  // Adding a note in this week widens Today to Week.
  await page.locator('#cadence-note-day').fill('2026-12-14');
  await add.click();
  await expect(page.locator('.cadence-notice[data-tone="ok"]')).toContainText(
    'Added a note for 2026-12-14.',
  );
  await expect(range('Week')).toHaveAttribute('aria-checked', 'true');
  await expect(notes.locator('.cadence-note-card', { hasText: 'Recovery note' })).toBeVisible();

  // Adding one outside this week widens Week to All.
  await page.locator('#cadence-note-title').fill('Older note');
  await page.locator('#cadence-note-text').fill('older body');
  await page.locator('#cadence-note-day').fill('2026-12-08');
  await add.click();
  await expect(page.locator('.cadence-notice[data-tone="ok"]')).toContainText(
    'Added a note for 2026-12-08.',
  );
  await expect(range('All')).toHaveAttribute('aria-checked', 'true');
  await expect(notes.locator('.cadence-note-card', { hasText: 'Older note' })).toBeVisible();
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

  // Clicking Schedule opens a centered modal (matching Backlog) with Today /
  // Tomorrow presets, quick time chips, and Auto-slot; Today at 09:30 schedules
  // at 09:30, never the past 09:00 slot.
  await editedCard.getByRole('button', { name: 'Schedule' }).click();
  const scheduleDialog = page.locator('.cadence-schedule-dialog');
  await expect(scheduleDialog).toBeVisible();
  await scheduleDialog.getByRole('button', { name: 'Tomorrow' }).click();
  await expect(scheduleDialog.locator('#cadence-schedule-modal-day')).toHaveValue(
    dayKey(new Date(FIXED_NOW.getTime() + 86_400_000)),
  );
  await scheduleDialog.getByRole('button', { name: 'Today' }).click();
  await expect(scheduleDialog.locator('#cadence-schedule-modal-day')).toHaveValue(
    dayKey(FIXED_NOW),
  );
  await scheduleDialog.getByRole('button', { name: 'Auto-slot' }).click();
  await expect(scheduleDialog).toHaveCount(0);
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

  // The scheduled slot is clearly labeled Scheduled and jumps to that day's grid.
  await expect(editedCard.locator('.cadence-idea-picks-label')).toHaveText('Scheduled');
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
  await expect(page.getByRole('button', { name: 'Queue (1)' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: 'Done (1)' })).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.cadence-idea-card', { hasText: 'Finish ux' })).toHaveCount(0);
  const keptCard = page.locator('.cadence-idea-card', { hasText: 'Keep api' });
  await expect(keptCard).toBeVisible();
  // Active open queue always starts at Q1 regardless of finished earlier items.
  await expect(keptCard.locator('.cadence-idea-q')).toHaveText('Q1');
  // No ghost tag pill from the hidden done idea, and only the open idea is counted.
  await expect(page.locator('.cadence-tags')).toContainText('api');
  await expect(page.locator('.cadence-tags')).not.toContainText('ux');
  await expect(page.locator('.cadence-count')).toHaveText('1 of 1 entry');
  await expect(page.locator('[data-filter="ideas"] .cadence-filter-count')).toHaveText('1');

  // Switching to Done (1) shows only finished/dropped cards (no open ideas mixed above, no Edit).
  await page.getByRole('button', { name: 'Done (1)' }).click();
  await expect(page.locator('.cadence-idea-card', { hasText: 'Keep api' })).toHaveCount(0);
  const doneCard = page.locator('.cadence-idea-card', { hasText: 'Finish ux' });
  await expect(doneCard).toBeVisible();
  await expect(doneCard.locator('.cadence-idea-status')).toHaveText('Done');
  await expect(doneCard.getByRole('button', { name: 'Edit' })).toHaveCount(0);
  await expect(doneCard.getByRole('button', { name: 'Reopen' })).toBeVisible();
  await expect(page.locator('.cadence-tags')).toContainText('ux');
  await expect(page.locator('.cadence-count')).toHaveText('1 of 1 entry');

  await page.getByRole('button', { name: 'Queue (1)' }).click();
  await expect(keptCard).toBeVisible();
});
