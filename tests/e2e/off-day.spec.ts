import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { freezeClock } from './support';

/**
 * Explicit Off day in the real browser against the built page and its data
 * worker: the quick toggle, the block-to-backlog confirm, the calm off card,
 * the block guard, the Activity Log sentence and the neutral week/month marks.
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

function call(
  page: Page,
  method: string,
  path: string,
  body?: unknown,
): Promise<Reply> {
  return ask(page, {
    type: 'request',
    method,
    path,
    ...(body !== undefined ? { body } : {}),
  });
}

const TODAY = '2026-12-16';

async function openDashboard(page: Page, context: BrowserContext): Promise<void> {
  await freezeClock(context);
  await page.goto('/dashboard');
  await waitReady(page);
}

test.describe('explicit Off day', () => {
  test('marks and resumes an empty day from the quiet toolbar pill', async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openDashboard(page, context);

    const toggle = page.locator('.shell-off-toggle');
    await expect(toggle).toHaveText('Mark off');
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await expect(toggle).toHaveAttribute('title', 'Mark day off (keeps streak intact)');

    await toggle.click();
    await expect(toggle).toHaveText('Off day');
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.day-grid')).toHaveAttribute('data-off', 'true');
    await expect(page.locator('.grid-off')).toContainText('Off day — streak stays intact');
    await expect(page.getByRole('button', { name: 'Schedule task' })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Urgent' })).toBeDisabled();

    const offDay = await call(page, 'GET', `/api/day/${TODAY}`);
    expect(offDay.body.markedOff).toBe(true);

    const blocked = await call(page, 'POST', '/api/blocks', {
      day: TODAY,
      startMin: 600,
      endMin: 660,
      title: 'Blocked while off',
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toBe('day_marked_off');

    await page.getByRole('button', { name: 'Resume day' }).click();
    await expect(toggle).toHaveText('Mark off');
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('.day-grid')).not.toHaveAttribute('data-off', 'true');
    await expect(page.getByRole('button', { name: 'Schedule task' })).toBeEnabled();

    const resumed = await call(page, 'GET', `/api/day/${TODAY}`);
    expect(resumed.body.markedOff).toBe(false);
  });

  test('confirms moving planned blocks to the backlog, then records it in the log and week', async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openDashboard(page, context);

    const seeded = await call(page, 'POST', '/api/blocks', {
      day: TODAY,
      startMin: 600,
      endMin: 660,
      title: 'Planned before off',
    });
    expect(seeded.status).toBe(201);
    await page.reload();
    await waitReady(page);
    await expect(page.locator('.block')).toContainText('Planned before off');

    await page.locator('.shell-off-toggle').click();
    const confirm = page.locator('.shell-off-confirm');
    await expect(confirm).toBeVisible();
    await expect(confirm).toContainText(
      'Move 1 planned block to Backlog and mark day Off?',
    );
    // Refused until confirmed: the block is still on the grid.
    await expect(page.locator('.block')).toContainText('Planned before off');

    await confirm.getByRole('button', { name: 'Move & mark Off' }).click();
    await expect(page.locator('.day-grid')).toHaveAttribute('data-off', 'true');
    await expect(page.locator('.grid-off')).toContainText('Off day — streak stays intact');
    await expect(page.locator('.block')).toHaveCount(0);

    const day = await call(page, 'GET', `/api/day/${TODAY}`);
    expect(day.body).toMatchObject({ markedOff: true, blocks: [] });
    const backlog = await call(page, 'GET', '/api/backlog');
    expect(backlog.body.items).toHaveLength(1);
    expect(backlog.body.items[0]).toMatchObject({
      title: 'Planned before off',
      cause: 'interrupted',
      status: 'open',
    });

    // The Activity Log reads the committed event sentence while it is open.
    await page.getByRole('button', { name: 'Activity log' }).click();
    await expect(page.locator('#log-drawer')).toContainText('Marked day as off');

    // The month mark is a quiet hairline rest-dash and speaks off day.
    const monthCell = page.locator(
      `.month-cell[data-day="${TODAY}"][data-off="true"]`,
    );
    await expect(monthCell).toHaveCount(1);
    await expect(monthCell.locator('.month-off-mark')).toHaveCount(1);
    await expect(monthCell.locator('.month-cell-button')).toHaveAttribute(
      'aria-label',
      /off day/,
    );

    // Week column carries the subtle Off state with Off day. copy.
    await page.keyboard.press('Escape');
    await page.getByRole('tab', { name: 'Week' }).click();
    const weekColumn = page.locator(`.week-column[data-week-day="${TODAY}"]`);
    await expect(weekColumn).toHaveAttribute('data-marked-off', 'true');
    await expect(weekColumn.locator('.week-column-empty')).toHaveText('Off day.');
  });
});
