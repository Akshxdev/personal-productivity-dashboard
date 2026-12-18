import { test, expect, type Page } from '@playwright/test';
import { freezeClock } from './support';

/**
 * Urgent interruption -> Send it to the backlog regression (#101).
 *
 * Starting `ii` at the present quarter hour and then starting `hh` with the
 * backlog answer leaves `ii` in the day projection as an interrupted history
 * row so its worked minutes stay attributed (#56). That row must not be drawn
 * as an active block, counted in the timeline bar, announced by alerts, or
 * suggested as the reschedule slot that now holds `hh`.
 */

interface WindowWithWorker {
  __ppdWorker?: {
    postMessage(message: unknown): void;
    addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
    removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  };
}

interface Reply {
  status: number;
  body: any;
}

const TODAY = '2026-12-16';

async function waitReady(page: Page): Promise<void> {
  await page.waitForFunction(() => Boolean((window as unknown as WindowWithWorker).__ppdWorker));
  await page.locator('.day-grid').waitFor({ state: 'visible' });
  await page.waitForFunction(
    () => document.querySelector('.current-strip')?.getAttribute('data-state') !== 'loading',
  );
}

async function ask(page: Page, message: Record<string, unknown>): Promise<Reply> {
  return page.evaluate((payload) => {
    return new Promise<Reply>((resolve, reject) => {
      const worker = (window as unknown as WindowWithWorker).__ppdWorker;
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
          | { requestId?: string; type?: string; status?: number; body?: unknown; error?: string }
          | null;
        if (!data || data.requestId !== requestId) return;
        clearTimeout(timer);
        worker.removeEventListener('message', onMessage);
        if (data.type === 'error') {
          reject(new Error(data.error ?? 'the data worker failed'));
          return;
        }
        resolve({
          status: typeof data.status === 'number' ? data.status : 200,
          body: data.body,
        });
      };

      worker.addEventListener('message', onMessage);
      worker.postMessage({ ...payload, requestId });
    });
  }, message) as Promise<Reply>;
}

function call(page: Page, method: string, path: string, body?: unknown): Promise<Reply> {
  return ask(page, {
    type: 'request',
    method,
    path,
    ...(body !== undefined ? { body } : {}),
  });
}

async function startUrgent(page: Page, title: string): Promise<void> {
  await page.locator('.shell-urgent-btn').click();
  const quick = page.locator('.urgent-dialog .quick-start-input');
  await expect(quick).toBeVisible();
  await quick.fill(title);
  await quick.press('Enter');
}

async function openBacklogDetail(page: Page, title: string) {
  const trigger = page
    .locator('#right-rail [data-backlog-row]')
    .filter({ hasText: title })
    .locator('.backlog-row-trigger');
  await expect(trigger).toBeVisible();
  await trigger.click();
  const dialog = page.locator('.backlog-detail-dialog');
  await expect(dialog).toBeVisible();
  return dialog;
}

test('sending an interruption to the backlog removes it from the day, alerts and default slot', async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await freezeClock(context);
  await page.goto('/dashboard');
  await waitReady(page);

  // Start the first urgent task at the frozen 09:30 quarter hour.
  await startUrgent(page, 'ii');
  await expect(page.locator('.day-grid .block-title', { hasText: /^ii$/ })).toHaveCount(1);
  await expect(page.locator('.current-strip')).toContainText('ii');
  await expect(page.locator('.urgent-dialog')).toHaveCount(0);

  // Start the second urgent task and send the running one to the backlog.
  await startUrgent(page, 'hh');
  const sheet = page.locator('.sheet-panel');
  await expect(sheet).toBeVisible();
  await sheet.locator('.sheet-choice').filter({ hasText: 'Send it to the backlog' }).click();
  await expect(sheet.locator('input[type="radio"][value="backlog"]')).toBeChecked();
  await sheet.locator('.sheet-submit').click();
  await expect(sheet).toHaveCount(0);
  // Sending to the backlog parks the item in the rail without forcing open its modal.
  await expect(page.locator('.backlog-detail-dialog')).toHaveCount(0);

  await expect(page.locator('.current-strip')).toContainText('hh');
  await expect(page.locator('.day-grid .block-title', { hasText: /^hh$/ })).toHaveCount(1);
  await expect(page.locator('.day-grid .block-title', { hasText: /^ii$/ })).toHaveCount(0);
  await expect(page.locator('.day-grid .block')).toHaveCount(1);
  await expect(page.locator('.day-grid .block-overlap')).toHaveCount(0);
  await expect(page.locator('.day-grid .block')).not.toHaveAttribute('data-conflict', 'true');
  await expect(page.locator('.shell-timeline-day-meta')).toHaveText('1 block');

  const layerWidth = await page
    .locator('.day-grid .block-layer')
    .evaluate((element) => element.getBoundingClientRect().width);
  const blockWidth = await page
    .locator('.day-grid .block')
    .evaluate((element) => element.getBoundingClientRect().width);
  expect(blockWidth, 'hh occupies the full timeline column').toBeGreaterThanOrEqual(layerWidth - 4);

  const backlogRow = page.locator('#right-rail [data-backlog-row]').filter({ hasText: 'ii' });
  await expect(backlogRow).toHaveCount(1);
  await expect(backlogRow).toHaveAttribute('data-cause', 'interrupted');

  // Clear the alert ledger and reload atomically so the old page cannot tick in
  // between and re-claim hh before reload: only hh may fire "Starts now".
  await Promise.all([
    page.waitForNavigation(),
    page.evaluate(() => {
      window.localStorage.removeItem('ppd.alerts.page-ledger');
      window.location.reload();
    }),
  ]);
  await waitReady(page);

  await expect(page.locator('.day-grid .block-title', { hasText: /^hh$/ })).toHaveCount(1);
  await expect(page.locator('.day-grid .block-title', { hasText: /^ii$/ })).toHaveCount(0);
  await expect(page.locator('.day-grid .block')).toHaveCount(1);
  await expect(page.locator('.shell-timeline-day-meta')).toHaveText('1 block');
  const banner = page.locator('.alerts-banner');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('hh');
  await expect(banner).not.toContainText('ii');

  // Week view also hides interrupted blocks sent to backlog (#107).
  await page.getByRole('tab', { name: 'Week' }).click();
  await page.locator('.week-board').waitFor({ state: 'visible' });
  const todayCol = page.locator(`.week-column[data-week-day="${TODAY}"]`);
  await expect(todayCol.locator('.week-block', { hasText: 'hh' })).toHaveCount(1);
  await expect(todayCol.locator('.week-block', { hasText: 'ii' })).toHaveCount(0);
  await page.getByRole('tab', { name: 'Day' }).click();
  await page.locator('.day-grid').waitFor({ state: 'visible' });

  // The backlog reschedule form suggests the next free slot (10:30), not the
  // 09:30 slot the urgent block now occupies.
  const dialog = await openBacklogDetail(page, 'ii');
  await expect(dialog.locator('.backlog-day-input')).toHaveValue(TODAY);
  await expect(dialog.locator('.backlog-start-input')).toHaveValue('10:30');
  await dialog.locator('.backlog-schedule-primary').click();
  await expect(dialog).toHaveCount(0);

  await expect(page.locator('.day-grid .block-title', { hasText: /^ii$/ })).toHaveCount(1);
  await expect(page.locator('.day-grid .block')).toHaveCount(2);
  await expect(page.locator('.day-grid .block-overlap')).toHaveCount(0);
  await expect(page.locator('.day-grid [data-conflict="true"]')).toHaveCount(0);

  const day = await call(page, 'GET', `/api/day/${TODAY}`);
  expect(day.status).toBe(200);
  const blocks = day.body.blocks as Array<Record<string, unknown>>;
  const active = blocks
    .filter((block) => block.interrupted !== true)
    .sort((a, b) => Number(a.startMin) - Number(b.startMin));
  expect(
    active.map((block) => [block.title, block.startMin, block.endMin]),
    'hh and the rescheduled ii sit in adjacent, non-overlapping slots',
  ).toEqual([
    ['hh', 570, 630],
    ['ii', 630, 690],
  ]);
  expect(active.every((block) => block.conflict === false)).toBe(true);
  const history = blocks.filter((block) => block.interrupted === true);
  expect(history).toHaveLength(1);
  expect(history[0]).toMatchObject({
    title: 'ii',
    startMin: 570,
    endMin: 630,
    interrupted: true,
    conflict: false,
  });

  const backlog = await call(page, 'GET', '/api/backlog');
  const item = (backlog.body.items as Array<Record<string, unknown>>).find(
    (entry) => entry.title === 'ii',
  );
  expect(item).toMatchObject({ status: 'rescheduled', cause: 'interrupted' });
});
