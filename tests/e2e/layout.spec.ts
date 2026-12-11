import { test, expect, type BrowserContext } from '@playwright/test';
import { MAX_QUICK_TITLE_LENGTH } from '../../src/QuickStart';

/**
 * The frame at the window the dogfood pass used: 923x836.
 *
 * Four facts are proved here that static markup cannot show:
 *
 * 1. the left rail is a bounded scroll port, so the backlog and the streak
 *    panel below the fold are reachable instead of clipped;
 * 2. unusable quick-start text answers with a sentence instead of silence;
 * 3. the quick-start and new-habit fields have accessible names, not only
 *    placeholders;
 * 4. a created block has its session running, and says so in words.
 *
 * The static server runs without the HTTP service on purpose (see
 * `serve.mjs`): the app records locally, and a request that reaches the
 * HTTP fallback is a real failure.
 */

const MANUAL_SEEN_KEY = 'ppd.seenManual';

async function prepare(context: BrowserContext): Promise<void> {
  await context.addInitScript((key: string) => {
    try {
      localStorage.setItem(key, '2026-01-01T00:00:00.000Z');
    } catch {
      // A context without localStorage still opens the app.
    }
  }, MANUAL_SEEN_KEY);
}

test.describe('the frame at 923x836', () => {
  test.use({ viewport: { width: 923, height: 836 } });

  test('the left rail scrolls its own content instead of hiding it', async ({
    page,
    context,
  }) => {
    await prepare(context);
    await page.goto('/');

    const rail = page.locator('.shell-rail-left');
    await expect(rail).toBeVisible();

    // A backlog full of rows is what pushed the streak panel past the
    // viewport in the dogfood pass. A tall probe stands in for it, so this
    // gate is about the rail's scrolling, not about how many items the queue
    // happens to hold.
    await rail.locator('.shell-streak').evaluate((streak) => {
      const tall = document.createElement('div');
      tall.dataset.probe = 'tall';
      tall.style.blockSize = '600px';
      tall.style.flex = '0 0 auto';
      streak.before(tall);
    });

    const before = await rail.evaluate((element) => ({
      clientHeight: element.clientHeight,
      scrollHeight: element.scrollHeight,
      overflowY: getComputedStyle(element).overflowY,
    }));
    expect(before.overflowY).toBe('auto');
    expect(before.scrollHeight).toBeGreaterThan(before.clientHeight);

    // The page itself stays one viewport tall; the rail is the scroll port.
    const documentBoxes = await page.evaluate(() => ({
      scrollHeight: document.documentElement.scrollHeight,
      innerHeight: window.innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(documentBoxes.scrollHeight).toBeLessThanOrEqual(documentBoxes.innerHeight + 1);
    expect(documentBoxes.scrollWidth).toBeLessThanOrEqual(documentBoxes.innerWidth);

    // Scrolling the rail brings the streak panel into the rail's visible box.
    await rail.locator('.shell-streak').scrollIntoViewIfNeeded();
    const boxes = await rail.evaluate((element) => {
      const railBox = element.getBoundingClientRect();
      const streakBox = element.querySelector('.shell-streak')!.getBoundingClientRect();
      return {
        railTop: railBox.top,
        railBottom: railBox.bottom,
        streakTop: streakBox.top,
        streakBottom: streakBox.bottom,
      };
    });
    expect(boxes.streakTop).toBeGreaterThanOrEqual(boxes.railTop - 1);
    expect(boxes.streakBottom).toBeLessThanOrEqual(boxes.railBottom + 1);
  });

  test('unusable quick-start text says why instead of doing nothing', async ({
    page,
    context,
  }) => {
    await prepare(context);
    await page.goto('/');

    const quick = page.locator('.quick-start-input');
    const error = page.locator('.quick-start-error');
    const hint = page.locator('#quick-start-keys');

    // Focusing QuickStart reveals its field hint unclipped below .shell-present.
    await quick.focus();
    await expect(hint).toBeVisible();
    const hintGeometry = await page.evaluate(() => {
      const present = document.querySelector('.shell-present');
      const hintEl = document.getElementById('quick-start-keys');
      if (!present || !hintEl) return null;
      const rect = hintEl.getBoundingClientRect();
      return {
        overflow: getComputedStyle(present).overflowY,
        width: rect.width,
        height: rect.height,
        top: rect.top,
        bottom: rect.bottom,
        viewportHeight: window.innerHeight,
      };
    });
    expect(hintGeometry).not.toBeNull();
    expect(hintGeometry!.overflow).toBe('visible');
    expect(hintGeometry!.width).toBeGreaterThan(40);
    expect(hintGeometry!.height).toBeGreaterThan(10);
    expect(hintGeometry!.bottom).toBeLessThanOrEqual(hintGeometry!.viewportHeight);

    // Whitespace cannot start anything, and says so before any request.
    await quick.fill('   ');
    await quick.press('Enter');
    await expect(error).toBeVisible();
    await expect(error).toContainText('Type what you want to start.');
    await expect(quick).toHaveAttribute('aria-invalid', 'true');
    await expect(quick).toHaveAttribute('aria-describedby', /\bquick-start-error\b/);

    // The refusal is about the old text: editing clears it.
    await quick.fill('Read the book');
    await expect(error).toHaveCount(0);

    // Too-long text is refused with a reason, not silently truncated.
    await quick.fill('x'.repeat(MAX_QUICK_TITLE_LENGTH + 1));
    await quick.press('Enter');
    await expect(error).toBeVisible();
    await expect(error).toContainText(
      `Keep the task under ${MAX_QUICK_TITLE_LENGTH} characters.`,
    );
  });

  test('the quick-start and new-habit inputs are named, not only placeholders', async ({
    page,
    context,
  }) => {
    await prepare(context);
    await page.goto('/');

    const quick = page.locator('.quick-start-input');
    const habit = page.locator('.habits-input');

    // Take the hints away. The real label (or explicit name) still names the
    // field; the placeholder was never the only accessible name.
    await quick.evaluate((element) => element.removeAttribute('placeholder'));
    await habit.evaluate((element) => element.removeAttribute('placeholder'));

    await expect(quick).toHaveAccessibleName('Quick start: task to start now');
    await expect(habit).toHaveAccessibleName('New habit');
  });

  test('a created block starts its session, in words as well as a timer', async ({
    page,
    context,
  }) => {
    await prepare(context);
    await page.goto('/');

    const quick = page.locator('.quick-start-input');
    // "Read the book" has no duration and needs none; the block is created at
    // the present quarter hour and its session is opened on creation.
    await quick.fill('Read the book');
    await quick.press('Enter');

    const notice = page.locator('.quick-start-notice');
    await expect(notice).toBeVisible();
    await expect(notice).toContainText('Running now: Read the book');
    await expect(notice).toHaveAttribute('role', 'status');

    await expect(page.locator('.day-grid')).toContainText('Read the book');
    await expect(page.locator('.current-strip')).toContainText('Read the book');
    await expect(page.locator('.current-strip')).toContainText('Stop');
    await expect(page.locator('.current-strip')).toContainText('CURRENT', { ignoreCase: true });
  });
});
