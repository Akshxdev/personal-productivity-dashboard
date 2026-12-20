import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { freezeClock } from './support';

interface WindowWithWorker {
  __ppdWorker?: {
    postMessage(message: unknown): void;
    addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
    removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  };
}

async function prepare(context: BrowserContext): Promise<void> {
  await freezeClock(context);
}

async function waitReady(page: Page): Promise<void> {
  await page.waitForFunction(() => Boolean((window as unknown as WindowWithWorker).__ppdWorker));
  await page.locator('.day-grid').waitFor({ state: 'visible' });
  await page.waitForFunction(
    () => document.querySelector('.current-strip')?.getAttribute('data-state') !== 'loading',
  );
}

async function call(
  page: Page,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  return page.evaluate(
    (req) => {
      return new Promise<{ status: number; body: any }>((resolve, reject) => {
        const worker = (window as unknown as WindowWithWorker).__ppdWorker;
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
      });
    },
    { method, path, body },
  );
}

async function todayKey(page: Page): Promise<string> {
  return page.evaluate(() => {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  });
}

test.describe('Stitch UI + logic edge cases', () => {
  test('DayGrid pointer drag UP & DOWN, top/bottom edge resize, and Escape cancel', async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await prepare(context);
    await page.goto('/dashboard');
    await waitReady(page);

    const day = await todayKey(page);
    const created = await call(page, 'POST', '/api/blocks', {
      day,
      startMin: 600,
      endMin: 660,
      title: 'Drag target',
    });
    expect(created.status).toBe(201);

    await page.reload();
    await waitReady(page);

    const block = page.locator('.block', { hasText: 'Drag target' });
    await expect(block).toBeVisible();
    await block.scrollIntoViewIfNeeded();
    await expect(block.locator('.block-time')).toContainText('10:00 – 11:00');

    // 1. Drag UP by 1 hour (-54px) -> 09:00 – 10:00
    await block.scrollIntoViewIfNeeded();
    const box1 = await block.boundingBox();
    expect(box1).not.toBeNull();
    const startX = box1!.x + box1!.width / 2;
    const startY = box1!.y + box1!.height / 2;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX, startY - 54, { steps: 6 });
    await expect(page.locator('.block-ghost-time')).toContainText('09:00 – 10:00');
    await page.mouse.up();
    await expect(block.locator('.block-time')).toContainText('09:00 – 10:00');

    // 2. Drag DOWN by 1.5 hours (+81px) -> 10:30 – 11:30
    await block.scrollIntoViewIfNeeded();
    const box2 = await block.boundingBox();
    expect(box2).not.toBeNull();
    const midX2 = box2!.x + box2!.width / 2;
    const midY2 = box2!.y + box2!.height / 2;
    await page.mouse.move(midX2, midY2);
    await page.mouse.down();
    await page.mouse.move(midX2, midY2 + 81, { steps: 6 });
    await expect(page.locator('.block-ghost-time')).toContainText('10:30 – 11:30');
    await page.mouse.up();
    await expect(block.locator('.block-time')).toContainText('10:30 – 11:30');

    // 3. Resize TOP handle UP by 30m (-27px) -> 10:00 – 11:30
    const topHandle = block.locator('.block-handle-start');
    const topBox = await topHandle.boundingBox();
    expect(topBox).not.toBeNull();
    await page.mouse.move(topBox!.x + topBox!.width / 2, topBox!.y + topBox!.height / 2);
    await page.mouse.down();
    await page.mouse.move(topBox!.x + topBox!.width / 2, topBox!.y + topBox!.height / 2 - 27, {
      steps: 5,
    });
    await expect(page.locator('.block-ghost-time')).toContainText('10:00 – 11:30');
    await page.mouse.up();
    await expect(block.locator('.block-time')).toContainText('10:00 – 11:30');

    // 4. Resize BOTTOM handle UP by 60m (-54px) -> 10:00 – 10:30
    const endHandle = block.locator('.block-handle-end');
    const endBox = await endHandle.boundingBox();
    expect(endBox).not.toBeNull();
    await page.mouse.move(endBox!.x + endBox!.width / 2, endBox!.y + endBox!.height / 2);
    await page.mouse.down();
    await page.mouse.move(endBox!.x + endBox!.width / 2, endBox!.y + endBox!.height / 2 - 54, {
      steps: 5,
    });
    await expect(page.locator('.block-ghost-time')).toContainText('10:00 – 10:30');
    await page.mouse.up();
    await expect(block.locator('.block-time')).toContainText('10:00 – 10:30');

    // 5. Escape during an active drag cancels without moving the block
    const box5 = await block.boundingBox();
    expect(box5).not.toBeNull();
    await page.mouse.move(box5!.x + box5!.width / 2, box5!.y + box5!.height / 2);
    await page.mouse.down();
    await page.mouse.move(box5!.x + box5!.width / 2, box5!.y + box5!.height / 2 + 54, {
      steps: 5,
    });
    await expect(page.locator('.block-ghost')).toBeVisible();
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await expect(page.locator('.block-ghost')).toHaveCount(0);
    await expect(block.locator('.block-time')).toContainText('10:00 – 10:30');
    await expect(page.locator('.block-notice[data-kind="moved"]')).toHaveCount(0);

    // 6. Drag from Timeline -> Backlog cleanly with zero popup interrogation or status banner
    const box6 = await block.boundingBox();
    const backlogBox = await page.locator('#right-rail .backlog').boundingBox();
    expect(box6).not.toBeNull();
    expect(backlogBox).not.toBeNull();
    await page.mouse.move(box6!.x + box6!.width / 2, box6!.y + box6!.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      backlogBox!.x + backlogBox!.width / 2,
      backlogBox!.y + backlogBox!.height / 2,
      { steps: 8 },
    );
    await expect(page.locator('#right-rail .backlog')).toHaveAttribute('data-drop-active', 'true');
    await expect(page.locator('.backlog-drag-ghost')).toContainText('Drop to send to backlog');
    await page.mouse.up();

    await expect(block).toHaveCount(0);
    await expect(page.locator('#right-rail .backlog-count')).toContainText('1');
    await expect(page.locator('#right-rail [data-backlog-row]')).toContainText('Drag target');
    await expect(page.locator('.backlog-detail-dialog')).toHaveCount(0);
    await expect(page.locator('.block-notice[data-kind="status"]')).toHaveCount(0);
  });

  test('populated rails (8 habits + 8 backlog items) keep zero rail scrollbars and crisp modals', async ({
    page,
    context,
  }) => {
    const audioRequests: string[] = [];
    page.on('request', (req) => {
      if (req.url().includes('nightride.fm')) audioRequests.push(req.url());
    });

    await page.setViewportSize({ width: 1280, height: 800 });
    await prepare(context);
    await page.goto('/dashboard');
    await waitReady(page);

    const day = await todayKey(page);
    for (let i = 1; i <= 8; i++) {
      const hRes = await call(page, 'POST', '/api/habits', { title: `Habit #${i}` });
      expect(hRes.status).toBe(201);
      const bRes = await call(page, 'POST', '/api/blocks', {
        day,
        startMin: 480 + (i - 1) * 30,
        endMin: 495 + (i - 1) * 30,
        title: `Backlog Task #${i}`,
      });
      expect(bRes.status).toBe(201);
      await call(page, 'POST', `/api/blocks/${bRes.body.id}/interrupt`, {});
    }

    await page.reload();
    await waitReady(page);

    // 1. Both desktop rails at 1280x800 must fit cleanly with zero vertical scrollbar!
    for (const width of [1280, 1440]) {
      const height = width === 1280 ? 800 : 900;
      await page.setViewportSize({ width, height });
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const railMetrics = await page.evaluate(() => {
        const left = document.getElementById('left-rail')!;
        const right = document.getElementById('right-rail')!;
        return {
          leftScroll: left.scrollHeight,
          leftClient: left.clientHeight,
          rightScroll: right.scrollHeight,
          rightClient: right.clientHeight,
          overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
      expect(railMetrics.overflowX, `overflowX at ${width}`).toBe(0);
      expect(
        railMetrics.leftScroll,
        `left rail scrollHeight (${railMetrics.leftScroll}) <= clientHeight (${railMetrics.leftClient}) at ${width}x${height}`,
      ).toBeLessThanOrEqual(railMetrics.leftClient + 1);
      expect(
        railMetrics.rightScroll,
        `right rail scrollHeight (${railMetrics.rightScroll}) <= clientHeight (${railMetrics.rightClient}) at ${width}x${height}`,
      ).toBeLessThanOrEqual(railMetrics.rightClient + 1);
    }

    // 2. Radio does not touch remote audio streams before Play is clicked.
    expect(audioRequests).toEqual([]);

    // 3. Mini-calendar click switches day WITHOUT auto-opening NoteDrawer.
    const otherCell = page.locator('.month-grid .month-cell:not([data-selected="true"])').first();
    await otherCell.click();
    await expect(page.locator('#note-drawer')).toHaveCount(0);
    await page.locator('.month-grid .month-cell[data-today="true"]').click().catch(async () => {
      await call(page, 'GET', `/api/day/${day}`);
    });

    // 4. Standalone Habits card summary + modal + Streak Calendar + streamlined inline retire
    await expect(page.locator('.habits-card-count')).toContainText('8 habits');
    await expect(page.locator('#left-rail .habits-compact-row')).toHaveCount(0);
    await page.locator('.habits-open-trigger').click();

    const habitsModal = page.locator('.habits-compact-modal');
    await expect(habitsModal).toBeVisible();
    await expect(habitsModal.locator('.habits-legend')).toHaveCount(0);
    await expect(habitsModal.locator('.habits-compact-row')).toHaveCount(8);

    // Tick first habit today
    const firstRow = habitsModal.locator('.habits-compact-row', { hasText: 'Habit #1' });
    await firstRow.locator('.habits-tick').last().click();
    await expect(page.locator('.habits-card-today')).toContainText('1/8 today');

    // Open Streak Calendar -> Navigate back
    await firstRow.locator('.habits-compact-name-btn').click();
    await expect(habitsModal.locator('.habits-cal-grid')).toBeVisible();
    await habitsModal.locator('.habits-dialog-back').click();
    await expect(habitsModal.locator('.habits-compact-row')).toHaveCount(8);

    // Inline `×` retire bar: Keep cancels cleanly; Retire removes cleanly
    await firstRow.locator('.habits-retire-btn').click();
    await expect(habitsModal.locator('.habits-compact-row-retire')).toContainText('Ticks kept');
    await habitsModal.getByRole('button', { name: 'Keep Habit #1' }).click();
    await expect(habitsModal.locator('.habits-compact-row-retire')).toHaveCount(0);

    await firstRow.locator('.habits-retire-btn').click();
    await habitsModal.getByRole('button', { name: 'Retire Habit #1' }).click();
    await expect(habitsModal.locator('.habits-compact-row')).toHaveCount(7);
    await expect(page.locator('.habits-card-count')).toContainText('7 habits');

    // Retired toggle reveals retired habits read-only
    await habitsModal.getByRole('button', { name: 'Show retired (1)' }).click();
    await expect(habitsModal.locator('.habits-retired-row')).toHaveCount(1);
    await expect(habitsModal.locator('.habits-retired-row')).toContainText('Habit #1');
    await habitsModal.getByRole('button', { name: 'Hide retired (1)' }).click();
    await expect(habitsModal.locator('.habits-retired-row')).toHaveCount(0);

    // Duplicate active habit name is refused cleanly
    await habitsModal.locator('#habit-new-title').fill('habit #2');
    await habitsModal.locator('.habits-new button[type="submit"]').click();
    await expect(habitsModal.locator('.habits-error')).toContainText(
      'A habit with that name already exists.',
    );

    await page.keyboard.press('Escape');
    await expect(habitsModal).toHaveCount(0);

    // 5. Backlog right rail renders Focus timer above a self-scrolling Backlog list (all 8 items, zero outer rail overflow)
    await expect(page.locator('#right-rail [data-slot="focus-timer"]')).toBeVisible();
    await expect(page.locator('#right-rail [data-backlog-row]')).toHaveCount(8);
    await expect(page.locator('#right-rail .backlog-detail-body')).toHaveCount(0);
    await expect(page.locator('#right-rail .backlog-note-input')).toHaveCount(0);
    await expect(page.locator('.backlog-all-toggle')).toHaveCount(0);

    const railScrollCheck = await page.evaluate(() => {
      const rightRail = document.getElementById('right-rail');
      const list = rightRail?.querySelector('.backlog-list');
      return {
        railOverflow: rightRail ? rightRail.scrollHeight - rightRail.clientHeight : -1,
        listScrollHeight: list ? list.scrollHeight : 0,
        listClientHeight: list ? list.clientHeight : 0,
      };
    });
    expect(railScrollCheck.railOverflow).toBeLessThanOrEqual(2);
    expect(railScrollCheck.listScrollHeight).toBeGreaterThanOrEqual(railScrollCheck.listClientHeight);

    // Whole-row drag from a backlog item's title directly onto the Day timeline without opening modal.
    // Drop onto a future slot on today so the background missed-work sweep cannot
    // re-enter the newly scheduled block (which would put the row back in the queue).
    const nowMin = await page.evaluate(() => {
      const now = new Date();
      return now.getHours() * 60 + now.getMinutes();
    });
    const targetMin = Math.min(
      Math.max(Math.ceil((nowMin + 90) / 15) * 15, 12 * 60),
      23 * 60 + 30,
    );
    const dropPoint = await page.evaluate((startMin) => {
      const scroll = document.querySelector<HTMLElement>('.shell-day-scroll');
      const grid = document.querySelector<HTMLElement>('.day-grid');
      if (!scroll || !grid) throw new Error('missing day timeline');
      const hourHeight = Number(grid.dataset.hourHeight) || 54;
      const pxPerMinute = hourHeight / 60;
      const targetTop = startMin * pxPerMinute;
      const scrollRect = scroll.getBoundingClientRect();
      const gridOffsetTop =
        grid.getBoundingClientRect().top - scrollRect.top + scroll.scrollTop;
      scroll.scrollTop = Math.max(
        0,
        gridOffsetTop + targetTop - scrollRect.height / 2 + pxPerMinute * 3,
      );
      const gridRect = grid.getBoundingClientRect();
      const nextScrollRect = scroll.getBoundingClientRect();
      return {
        x: nextScrollRect.x + nextScrollRect.width / 2,
        y: gridRect.top + targetTop + pxPerMinute * 3,
      };
    }, targetMin);

    const firstTrigger = page.locator('#right-rail [data-backlog-row] .backlog-row-trigger').first();
    const rowBox = await firstTrigger.boundingBox();
    expect(rowBox).not.toBeNull();

    await page.mouse.move(rowBox!.x + rowBox!.width / 2, rowBox!.y + rowBox!.height / 2);
    await page.mouse.down();
    await page.mouse.move(dropPoint.x, dropPoint.y, { steps: 10 });
    await expect(page.locator('.block-external-drop')).toBeVisible();
    await page.mouse.up();

    // Dragging must NOT open the detail modal, and must decrement backlog to 7
    await expect(page.locator('.backlog-detail-dialog')).toHaveCount(0);
    await expect(page.locator('#right-rail [data-backlog-row]')).toHaveCount(7);

    // Clicking a backlog item opens the detail modal with "Pick on timeline"
    await page.locator('#right-rail [data-backlog-row] .backlog-row-trigger').first().click();
    const detailDialog = page.locator('.backlog-detail-dialog');
    await expect(detailDialog).toBeVisible();
    await expect(detailDialog.locator('.backlog-pick-timeline-btn')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(detailDialog).toHaveCount(0);
  });
});
