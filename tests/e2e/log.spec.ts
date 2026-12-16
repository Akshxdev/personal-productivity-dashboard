import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { FIXED_NOW, freezeClock } from './support';
import { DAY_START_HOUR } from '../../service/day.mjs';

/**
 * The Log drawer, driven the way a person drives it: a real browser, real
 * clicks, real keys, and the app's own data worker underneath. The static
 * markup test (`src/LogDrawer.test.tsx`) can only prove the first paint; this
 * file proves the behavior the ticket asks for:
 *
 * 1. the drawer follows the record while it is open, filters it, annotates a
 *    row, and Escape closes it and gives focus back;
 * 2. a sealed, past day's log opens from the day control, and a note can still
 *    be added to it;
 * 3. a page whose data worker cannot start says the log could not be read,
 *    rather than claiming a service answered with nonsense.
 *
 * The helpers are deliberately local: each gate file owns the setup it needs,
 * and a shared helper that drifted would hide which test stopped waiting for
 * what.
 */

const MANUAL_SEEN_KEY = 'ppd.seenManual';

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function dayKey(date: Date): string {
  const shifted = new Date(date.getTime() - DAY_START_HOUR * 60 * 60 * 1000);
  return `${shifted.getFullYear()}-${pad2(shifted.getMonth() + 1)}-${pad2(shifted.getDate())}`;
}

interface WindowWithLog {
  __ppdReady?: boolean;
  __ppdWorker?: {
    postMessage(message: unknown): void;
    addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
    removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  };
}

/** Skip the manual and remember the worker's boot, the same way the gates do. */
async function prepare(context: BrowserContext): Promise<void> {
  await freezeClock(context);
  await context.addInitScript((key: string) => {
    try {
      localStorage.setItem(key, '2026-01-01T00:00:00.000Z');
    } catch {
      // A context without localStorage still opens the app.
    }

    const gates = window as unknown as WindowWithLog;
    gates.__ppdReady = false;
    let worker: WindowWithLog['__ppdWorker'];
    Object.defineProperty(window, '__ppdWorker', {
      configurable: true,
      get: () => worker,
      set: (value: WindowWithLog['__ppdWorker']) => {
        worker = value;
        value?.addEventListener('message', (event: MessageEvent) => {
          const data = event.data as { type?: unknown } | null;
          if (data?.type === 'ready') gates.__ppdReady = true;
        });
      },
    });
  }, MANUAL_SEEN_KEY);
}

/** Open the app and wait until the day it draws has been read. */
async function openApp(page: Page): Promise<void> {
  await page.goto('/');
  await page.waitForFunction(() => {
    const gates = window as unknown as WindowWithLog;
    return Boolean(gates.__ppdWorker) && gates.__ppdReady === true;
  });
  await expect(page.locator('.day-grid')).toBeVisible();
  await page.waitForFunction(
    () => document.querySelector('.current-strip')?.getAttribute('data-state') !== 'loading',
  );
}

/** Send one message to the engine and resolve its `value`. */
async function engineAsk<T>(page: Page, message: Record<string, unknown>): Promise<T> {
  return page.evaluate((payload) => {
    return new Promise<T>((resolve, reject) => {
      const worker = (window as unknown as WindowWithLog).__ppdWorker;
      if (!worker) {
        reject(new Error('the page has no data worker'));
        return;
      }
      const requestId = `log-${String(payload.type)}-${Date.now()}-${Math.random()}`;
      const timer = setTimeout(() => {
        worker.removeEventListener('message', onMessage);
        reject(new Error(`the data worker did not answer ${String(payload.type)}`));
      }, 15_000);

      const onMessage = (event: MessageEvent): void => {
        const data = event.data as
          | {
              requestId?: string;
              type?: string;
              value?: unknown;
              body?: unknown;
              error?: string;
            }
          | null;
        if (!data || data.requestId !== requestId) return;
        clearTimeout(timer);
        worker.removeEventListener('message', onMessage);
        if (data.type === 'error') reject(new Error(data.error ?? 'the data worker failed'));
        // A `request` answers with a body and a status; every other message
        // answers with a value.
        else resolve((data.value === undefined ? data.body : data.value) as T);
      };

      worker.addEventListener('message', onMessage);
      worker.postMessage({ ...payload, requestId });
    });
  }, message);
}

/** Create one Block through the grid's own keyboard path. */
async function createBlock(page: Page, title: string): Promise<void> {
  await expect(page.locator('.block-draft')).toHaveCount(0);
  await page.locator('.day-grid').focus();
  await page.keyboard.press('Enter');

  const input = page.locator('input[aria-label="Block title"]');
  await input.waitFor({ state: 'visible' });
  await input.fill(title);
  await input.press('Enter');

  await page
    .locator('.block-title')
    .filter({ hasText: new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) })
    .first()
    .waitFor({ state: 'visible' });
  await expect(page.locator('.block-draft')).toHaveCount(0);
  await page.waitForTimeout(60);
}

async function openLog(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Open the log' }).click();
  await expect(page.locator('#log-drawer')).toBeVisible();
}

async function waitForLogRead(page: Page): Promise<void> {
  await page.waitForFunction(
    () => document.querySelector('#log-drawer')?.getAttribute('data-status') !== 'loading',
  );
}

test.describe('the log drawer', () => {
  test('filters, refreshes as the day fills, annotates, and closes on Escape', async ({
    page,
    context,
    browserName,
  }, testInfo) => {
    await prepare(context);
    await openApp(page);
    console.log(`[log] engine: ${browserName}`);

    await createBlock(page, 'Deep work');
    await openLog(page);
    await waitForLogRead(page);

    const drawer = page.locator('#log-drawer');
    await expect(drawer.locator('.log-row')).toHaveCount(1);
    await expect(drawer.locator('.log-sentence').first()).toContainText('Deep work');
    await expect(drawer.locator('.log-subject-name').first()).toHaveText('Deep work');

    // The drawer follows the record while it is open: the block written a
    // moment ago is on screen without closing and reopening it. The shell
    // frame behind the drawer is inert, so the write comes through the data
    // worker (the same commit path another surface or tab uses), not by
    // reaching behind the dialog.
    const today = dayKey(FIXED_NOW);
    const dayPlan = await engineAsk<{ blocks?: Array<{ startMin: number; endMin: number }> }>(
      page,
      { type: 'request', method: 'GET', path: `/api/day/${today}` },
    );
    const existing = dayPlan.blocks ?? [];
    const overlaps = (startMin: number, endMin: number) =>
      existing.some((b) => b.startMin < endMin && startMin < b.endMin);
    let reviewStart = 1380;
    let reviewEnd = 1440;
    if (overlaps(reviewStart, reviewEnd)) {
      const first = existing[0]!;
      if (first.endMin + 30 <= 1440 && !overlaps(first.endMin, first.endMin + 30)) {
        reviewStart = first.endMin;
        reviewEnd = first.endMin + 30;
      } else {
        reviewStart = Math.max(0, first.startMin - 30);
        reviewEnd = first.startMin;
      }
    }
    const reviewed = await engineAsk<{ id?: string }>(page, {
      type: 'request',
      method: 'POST',
      path: '/api/blocks',
      body: { day: today, startMin: reviewStart, endMin: reviewEnd, title: 'Review' },
    });
    expect(reviewed.id).toBeTruthy();
    await expect(drawer.locator('.log-row')).toHaveCount(2);
    await expect(drawer.locator('.log-sentence', { hasText: 'Review' })).toHaveCount(1);

    // A filter hides rows, and the count says how many. Nothing is deleted:
    // the day still holds both facts.
    await drawer.locator('.log-filter[data-filter="habits"]').click();
    await expect(drawer.locator('.log-count')).toContainText('0 of 2 shown');
    await expect(drawer.locator('.log-empty')).toContainText('No habits in this day');
    await expect(drawer.locator('.log-row')).toHaveCount(0);

    await drawer.locator('.log-filter[data-filter="blocks"]').click();
    await expect(drawer.locator('.log-row')).toHaveCount(2);
    await expect(drawer.locator('.log-filter[data-filter="blocks"]')).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    // WCAG 2.2 SC 2.5.8: a control is a least 24 by 24 CSS pixels. Measured,
    // not asserted from the stylesheet.
    for (const control of [
      drawer.locator('.log-filter[data-filter="all"]'),
      drawer.locator('.log-annotate').first(),
      drawer.locator('#log-day'),
    ]) {
      const box = await control.boundingBox();
      expect(box, 'the control is laid out').not.toBeNull();
      expect(box!.width).toBeGreaterThanOrEqual(24);
      expect(box!.height).toBeGreaterThanOrEqual(24);
    }

    // Annotate the newest row. The control's name carries the event, so this
    // click is the one a screen reader would announce.
    const row = drawer.locator('.log-row', { hasText: 'Review' }).first();
    await row.locator('.log-annotate').click();
    const input = row.locator('.log-annotate-input');
    await expect(input).toBeFocused();

    // Switching the filter drops an open form rather than hiding it: the form
    // would otherwise be invisible with focus still inside it.
    await drawer.locator('.log-filter[data-filter="habits"]').click();
    await expect(drawer.locator('.log-annotate-input')).toHaveCount(0);
    await drawer.locator('.log-filter[data-filter="blocks"]').click();

    await row.locator('.log-annotate').click();
    await input.fill('The hard part');
    await input.press('Enter');

    // The note is a new row about the row it explains, and the row it explains
    // is unchanged.
    await expect(drawer.locator('.log-note-text')).toHaveText('The hard part');
    await expect(drawer.locator('.log-row[data-kind="annotation"]')).toHaveCount(1);
    await expect(drawer.locator('.log-sentence', { hasText: 'Review' })).toHaveCount(1);

    // It is in the journal, not only on screen: a read after the note agrees.
    const log = await engineAsk<{ entries?: Array<{ sentence?: string }> }>(page, {
      type: 'request',
      method: 'GET',
      path: `/api/day/${dayKey(FIXED_NOW)}/log`,
    });
    expect(log.entries?.map((entry) => entry.sentence)).toContain('The hard part');

    // Escape closes the drawer and gives focus back to the button that opened
    // it, whether the focus was on a row's note or anywhere else.
    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Open the log' })).toBeFocused();

    // And once with the keyboard only: L opens it again.
    await page.keyboard.press('l');
    await expect(page.locator('#log-drawer')).toBeVisible();
    await waitForLogRead(page);
    await page.keyboard.press('Escape');
    await expect(page.locator('#log-drawer')).toHaveCount(0);

    testInfo.annotations.push({
      type: 'evidence',
      description: JSON.stringify({ engine: browserName, rows: 2, notes: 1 }),
    });
  });

  test('opens a sealed, past day and still takes a note', async ({ page, context }) => {
    await prepare(context);
    await openApp(page);

    const today = dayKey(FIXED_NOW);
    const [year, month, day] = today.split('-').map(Number);
    // 09:00 on the calendar day before the app's today: an instant that
    // belongs to that day under the 05:00 boundary.
    const previous = new Date(year!, month! - 1, day! - 1, 9, 0, 0, 0);
    const yesterday = dayKey(previous);

    // A record from the previous session: the row was written on that day, so
    // it belongs to that day's log, and that day is now sealed.
    await engineAsk(page, {
      type: 'append',
      events: [
        {
          ts: previous.toISOString(),
          kind: 'block.created',
          payload: {
            title: 'Yesterday work',
            startMin: 540,
            endMin: 600,
            dayKey: yesterday,
            v1Id: 'seeded-block-event',
          },
        },
      ],
    });

    await openLog(page);
    await waitForLogRead(page);

    const drawer = page.locator('#log-drawer');
    // The drawer starts on the page's day, and can leave it.
    await expect(drawer).toHaveAttribute('data-day', today);
    await expect(drawer.locator('.log-today')).toHaveCount(0);

    await drawer.locator('#log-day').fill(yesterday);
    await expect(drawer).toHaveAttribute('data-day', yesterday);
    await expect(drawer.locator('.log-today')).toBeVisible();

    // A sealed day is still the record of that day: it opens, says so, and
    // still offers the one-line note. The seal the sweep wrote is itself a row
    // in that day's log.
    await expect(drawer.locator('.log-sealed-mark')).toHaveText('sealed');
    await expect(drawer.locator('.log-sealed-hint')).toContainText('notes can still be added');
    await expect(drawer.locator('.log-sentence', { hasText: 'Sealed the day' })).toHaveCount(1);

    const row = drawer.locator('.log-row', { hasText: 'Yesterday work' }).first();
    await expect(row.locator('.log-sentence')).toContainText('Yesterday work');
    await expect(row.locator('.log-subject-name')).toHaveText('Yesterday work');

    await row.locator('.log-annotate').click();
    await row.locator('.log-annotate-input').fill('Worth repeating');
    await row.locator('.log-annotate-save').click();

    await expect(drawer.locator('.log-note-text')).toHaveText('Worth repeating');
    await expect(drawer.locator('.log-row[data-kind="annotation"]')).toHaveCount(1);
    // The note belongs to the sealed day, not to today.
    const sealedLog = await engineAsk<{ date?: string; entries?: unknown[] }>(page, {
      type: 'request',
      method: 'GET',
      path: `/api/day/${yesterday}/log`,
    });
    expect(sealedLog.date).toBe(yesterday);
    expect(sealedLog.entries?.length).toBe(3);

    // Back to today in one click, with the day control and the plan untouched.
    await drawer.locator('.log-today').click();
    await expect(drawer).toHaveAttribute('data-day', today);
  });

  test('says the log could not be read when the data worker cannot start', async ({
    page,
    context,
  }) => {
    // The page falls back to the local service over HTTP, which is not running
    // in this suite. Both transports are down: the drawer must say the record
    // could not be read, and must not claim a service answered with nonsense.
    await freezeClock(context);
    await context.addInitScript((key: string) => {
      try {
        localStorage.setItem(key, '2026-01-01T00:00:00.000Z');
      } catch {
        // Nothing cached is exactly the state under test.
      }
      Object.defineProperty(window, 'Worker', { configurable: true, value: undefined });
    }, MANUAL_SEEN_KEY);

    await page.route('http://127.0.0.1:4317/**', (route) => route.abort());

    await page.goto('/');
    await page.keyboard.press('l');

    const drawer = page.locator('#log-drawer');
    await expect(drawer).toBeVisible();
    await page.waitForFunction(
      () => document.querySelector('#log-drawer')?.getAttribute('data-status') !== 'loading',
    );

    await expect(drawer).toHaveAttribute('data-status', 'offline');
    await expect(drawer.locator('.log-empty')).toContainText('data store is not answering');
    await expect(drawer.locator('.log-empty')).not.toContainText('service answered');
    await expect(drawer.getByRole('button', { name: 'Try again' })).toBeVisible();

    // Still a drawer, still a way out.
    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);
  });
});
