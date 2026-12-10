import { test, expect, type BrowserContext, type Page } from '@playwright/test';

/**
 * The three Day-view screenshot defects, stated in a real browser:
 *
 * 1. The mini-calendar header: the title owns its line and every control —
 *    Previous, Next and This month — sits in its own track below it. No two
 *    header rects overlap and no control's words clip, at 1440x900 (rail)
 *    and at 375x812 (the Plan sheet).
 * 2. Microtext contrast: the weekday heads, hour labels, habits legend and
 *    habits status text, measured from computed styles against the
 *    background they actually sit on, clear 4.5:1.
 * 3. The habits legend is really absent with zero habits (and returns with
 *    the first habit, through the panel's own form), and the streak row at
 *    the rail's foot is never clipped inside its box.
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

interface Box {
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
  scrollWidth: number;
  clientWidth: number;
  whiteSpace: string;
}

/** The visible leaf elements of the month header, with their rects. */
async function headerBoxes(page: Page): Promise<Box[]> {
  return page.evaluate(() => {
    const month = document.querySelector('.shell-panel-month');
    if (!month) return [];
    const wanted: Array<[string, Element | null]> = [
      ['title', month.querySelector('.month-range')],
      [
        'previous',
        [...month.querySelectorAll('.month-nav-main .panel-button')].find((el) =>
          (el.textContent ?? '').includes('Previous'),
        ) ?? null,
      ],
      [
        'next',
        [...month.querySelectorAll('.month-nav-main .panel-button')].find((el) =>
          (el.textContent ?? '').includes('Next'),
        ) ?? null,
      ],
      [
        'thisMonth',
        [...month.querySelectorAll('.month-nav-actions .panel-link')].find(
          (el) => (el.textContent ?? '').trim() === 'This month',
        ) ?? null,
      ],
    ];
    const boxes: Box[] = [];
    for (const [name, element] of wanted) {
      if (!element) continue;
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      if (rect.width === 0 || rect.height === 0 || style.display === 'none') continue;
      boxes.push({
        name,
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        right: rect.right,
        bottom: rect.bottom,
        scrollWidth: (element as HTMLElement).scrollWidth,
        clientWidth: (element as HTMLElement).clientWidth,
        whiteSpace: style.whiteSpace,
      });
    }
    return boxes;
  }) as Promise<Box[]>;
}

function expectHeaderDisjoint(boxes: Box[]): void {
  expect(boxes.map((box) => box.name)).toEqual(
    expect.arrayContaining(['title', 'previous', 'next', 'thisMonth']),
  );
  for (const box of boxes) {
    expect(box.width, box.name + ' has width').toBeGreaterThan(0);
    expect(box.height, box.name + ' has height').toBeGreaterThan(0);
  }
  // No element in the header overlaps another (1px tolerance for rounding).
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i]!;
      const b = boxes[j]!;
      const overlapX = Math.min(a.right, b.right) - Math.max(a.x, b.x);
      const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y);
      expect(
        overlapX > 1 && overlapY > 1,
        a.name + ' overlaps ' + b.name + ' by ' + overlapX + 'x' + overlapY,
      ).toBe(false);
    }
  }
  // The title is on its own line, above every control.
  const title = boxes.find((box) => box.name === 'title')!;
  for (const control of boxes.filter((box) => box.name !== 'title')) {
    expect(title.bottom, 'title above ' + control.name).toBeLessThanOrEqual(control.y + 1);
  }
  // Controls keep their words on one line, unclipped: the failure this
  // guards against read "his" for "This" and wrapped "month" away.
  for (const control of boxes.filter((box) => box.name !== 'title')) {
    expect(control.whiteSpace, control.name + ' is single-line').toBe('nowrap');
    expect(control.scrollWidth, control.name + ' is not clipped').toBeLessThanOrEqual(
      control.clientWidth + 1,
    );
  }
}

function luminance(rgb: string): number {
  const channels = rgb
    .replace(/rgba?\(([^)]+)\)/, '$1')
    .split(',')
    .slice(0, 3)
    .map((value) => Number(value.trim()) / 255)
    .map((value) => (value <= 0.03928 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4)));
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrast(one: string, other: string): number {
  const first = luminance(one);
  const second = luminance(other);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

/** Computed colour of a selector against the first opaque background above it. */
async function measuredContrast(page: Page, selector: string): Promise<number> {
  const measured = await page.evaluate((sel) => {
    const element = document.querySelector(sel);
    if (!element) return null;
    const foreground = getComputedStyle(element).color;
    let node: Element | null = element;
    let background = 'rgb(0, 0, 0)';
    while (node) {
      const candidate = getComputedStyle(node).backgroundColor;
      if (candidate && candidate !== 'rgba(0, 0, 0, 0)' && candidate !== 'transparent') {
        background = candidate;
        break;
      }
      node = node.parentElement;
    }
    return { foreground, background };
  }, selector);
  if (measured === null) return -1;
  return contrast(measured.foreground, measured.background);
}

test.describe('the day view defects at 1440x900 and 375x812', () => {
  test('the month header never overlaps and This month never clips (1440x900)', async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await prepare(context);
    await page.goto('/');
    await expect(page.locator('.shell-panel-month .month-range')).toBeVisible();
    expectHeaderDisjoint(await headerBoxes(page));
    await page.screenshot({ path: 'test-results/day-ui-1440.png' });
  });

  test('the month header never overlaps inside the Plan sheet (375x812)', async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await prepare(context);
    await page.goto('/');
    await expect(page.locator('.day-grid')).toBeVisible();
    await page
      .getByRole('button', { name: 'Open the calendar, habits, backlog and streak' })
      .click();
    await expect(page.locator('.shell-panel-month .month-range')).toBeVisible();
    expectHeaderDisjoint(await headerBoxes(page));
    await page.screenshot({ path: 'test-results/day-ui-375.png' });
  });

  test('the habits legend is absent with zero habits, and returns with one', async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await prepare(context);
    await page.goto('/');

    // A fresh profile has no habit standing: one empty line and the add
    // form, with no legend, no off-day note and no streak prose.
    await expect(page.locator('.habits-empty')).toContainText('No habits yet');
    await expect(page.locator('.habits-legend')).toHaveCount(0);
    await expect(page.locator('.habits-off-note')).toHaveCount(0);
    await expect(page.locator('.habits-best')).toHaveCount(0);

    await page.locator('.habits-input').fill('Read 20 pages');
    await page.locator('.habits-new button[type="submit"]').click();
    await expect(page.locator('.habits-row').filter({ hasText: 'Read 20 pages' })).toBeVisible();

    const legend = page.locator('.habits-legend');
    await expect(legend).toBeVisible();
    await expect(legend).toContainText('clean');
    await expect(legend).toContainText('failed');
    await expect(legend).toContainText('off');

    // The named microtext, measured from computed styles on its real
    // background in the page just seeded.
    for (const selector of [
      '.month-weekday-head',
      '.hour-label',
      '.habits-legend',
      '.habits-save',
      '.habits-best',
      '.habits-streak-unit',
    ]) {
      const ratio = await measuredContrast(page, selector);
      expect(ratio, selector + ' contrast').toBeGreaterThanOrEqual(4.5);
    }
  });

  test('the streak row is never clipped at the rail bottom edge (1440x900)', async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await prepare(context);
    await page.goto('/');

    const rail = page.locator('.shell-rail-left');
    await expect(rail).toBeVisible();

    // Push the streak below the fold, the way a full backlog does.
    await rail.locator('.shell-streak').evaluate((streak) => {
      const tall = document.createElement('div');
      tall.style.blockSize = '600px';
      tall.style.flex = '0 0 auto';
      streak.before(tall);
    });

    // Scroll the rail to its very bottom: the streak row must land wholly
    // inside the rail box, not compressed and not cut at the edge.
    await rail.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    const boxes = await page.evaluate(() => {
      const railEl = document.querySelector('.shell-rail-left')!;
      const streakEl = document.querySelector('.shell-streak')!;
      const railBox = railEl.getBoundingClientRect();
      const streakBox = streakEl.getBoundingClientRect();
      return {
        railTop: railBox.top,
        railBottom: railBox.bottom,
        streakTop: streakBox.top,
        streakBottom: streakBox.bottom,
        streakClientHeight: streakEl.clientHeight,
        streakScrollHeight: streakEl.scrollHeight,
        flexShrink: getComputedStyle(streakEl).flexShrink,
      };
    });
    expect(boxes.flexShrink).toBe('0');
    expect(boxes.streakTop).toBeGreaterThanOrEqual(boxes.railTop - 1);
    expect(boxes.streakBottom).toBeLessThanOrEqual(boxes.railBottom + 1);
    expect(boxes.streakScrollHeight).toBeLessThanOrEqual(boxes.streakClientHeight + 1);
  });
});
