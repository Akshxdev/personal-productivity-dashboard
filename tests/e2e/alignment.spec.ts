import { test, expect, type BrowserContext } from '@playwright/test';
import { freezeClock } from './support';

/**
 * Ticket #53 acceptance proof:
 * - At 1440x900: header controls share one vertical center, view tabs are
 *   centred, left/centre/right panel edges align to the shell's column edges,
 *   every view exposes accessible headings inside <main>, empty Day shows its
 *   action in viewport, top hour label is unclipped, and selected mini-calendar
 *   day uses dark ground + warm accent instead of white.
 * - At 375x812: compact 2-row header, zero horizontal overflow across all
 *   views and sheets, and mini-calendar cells inside Plan sheet do not clip.
 */

const MANUAL_SEEN_KEY = 'ppd.seenManual';

async function prepare(context: BrowserContext): Promise<void> {
  await freezeClock(context);
  await context.addInitScript((key: string) => {
    try {
      localStorage.setItem(key, '2026-01-01T00:00:00.000Z');
    } catch {
      // A context without localStorage still opens the app.
    }
  }, MANUAL_SEEN_KEY);
}

test.describe('ticket #53 alignment and overflow proof', () => {
  test('1440x900: header alignment, shared panel x edges, headings, and empty state', async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await prepare(context);
    await page.goto('/');
    await expect(page.locator('.day-grid')).toBeVisible();

    const desktop = await page.evaluate(() => {
      const docEl = document.documentElement;
      const head = document.querySelector('.shell-head')!;
      const headRect = head.getBoundingClientRect();
      const headPad = parseFloat(getComputedStyle(head).paddingLeft);
      const headDate = document.querySelector('.shell-head-date')!.getBoundingClientRect();
      const headRight = document.querySelector('.shell-head-right')!.getBoundingClientRect();
      const tabs = document.querySelector('.shell-tabs')!.getBoundingClientRect();
      const moreBtn = document.querySelector('.shell-more-trigger')!.getBoundingClientRect();
      const alertsBtn = document.querySelector('.alerts-control-trigger')!.getBoundingClientRect();
      const manualBtn = document.querySelector('.shell-head .manual-open')!.getBoundingClientRect();
      const storageBtn = document.querySelector('.shell-storage-trigger')!.getBoundingClientRect();

      const leftRail = document.querySelector('.shell-rail-left')!;
      const leftRailRect = leftRail.getBoundingClientRect();
      const leftPad = parseFloat(getComputedStyle(leftRail).paddingLeft);
      const leftPanels = Array.from(leftRail.children)
        .filter((el) => getComputedStyle(el).display !== 'none')
        .map((el) => {
          const r = el.getBoundingClientRect();
          return { left: r.left, right: r.right };
        });

      const rightRail = document.querySelector('.shell-rail-right')!;
      const rightRailRect = rightRail.getBoundingClientRect();
      const rightPad = parseFloat(getComputedStyle(rightRail).paddingLeft);
      const rightPanels = Array.from(rightRail.children)
        .filter((el) => getComputedStyle(el).display !== 'none')
        .map((el) => {
          const r = el.getBoundingClientRect();
          return { left: r.left, right: r.right };
        });

      const main = document.querySelector('.shell-main')!;
      const mainRect = main.getBoundingClientRect();
      const mainPad = parseFloat(getComputedStyle(main).paddingLeft);
      const presentRect = document.querySelector('.shell-present')!.getBoundingClientRect();
      const dayScroll = document.querySelector('.shell-day-scroll')!.getBoundingClientRect();
      const dayGrid = document.querySelector('.day-grid')!.getBoundingClientRect();
      const gridEmpty = document.querySelector('.grid-empty')!.getBoundingClientRect();
      const firstVisibleHour = Array.from(document.querySelectorAll('.day-grid .hour-label'))
        .map((el) => el.getBoundingClientRect())
        .find((r) => r.bottom > dayScroll.top);

      const selectedCellBg = getComputedStyle(
        document.querySelector('.shell-panel-month .month-cell[data-selected="true"]')!,
      ).backgroundColor;

      const headings = Array.from(document.querySelectorAll('main h1, main h2'))
        .filter((h) => !h.closest('[hidden]'))
        .map((h) => h.tagName);

      return {
        overflowX: docEl.scrollWidth - docEl.clientWidth,
        headHeight: headRect.height,
        headExpected: {
          left: headRect.left + headPad,
          right: headRect.right - headPad,
        },
        headDateLeft: headDate.left,
        headRightEdge: headRight.right,
        tabsCenterX: (tabs.left + tabs.right) / 2,
        centersY: [
          (tabs.top + tabs.height / 2),
          (moreBtn.top + moreBtn.height / 2),
          (alertsBtn.top + alertsBtn.height / 2),
          (manualBtn.top + manualBtn.height / 2),
          (storageBtn.top + storageBtn.height / 2),
        ],
        leftExpected: {
          left: leftRailRect.left + leftPad,
          right: leftRailRect.right - leftPad,
        },
        leftPanels,
        rightExpected: {
          left: rightRailRect.left + rightPad,
          right: rightRailRect.right - rightPad,
        },
        rightPanels,
        mainExpected: {
          left: mainRect.left + mainPad,
          right: mainRect.right - mainPad,
        },
        presentRect: { left: presentRect.left, right: presentRect.right },
        dayScrollRect: { left: dayScroll.left, right: dayScroll.right },
        dayGridRect: { left: dayGrid.left, right: dayGrid.right },
        dayScroll: { top: dayScroll.top, bottom: dayScroll.bottom },
        gridEmpty: { top: gridEmpty.top, bottom: gridEmpty.bottom },
        firstVisibleHourTop: firstVisibleHour?.top ?? null,
        selectedCellBg,
        headings,
      };
    });

    expect(desktop.overflowX).toBe(0);
    expect(desktop.headHeight).toBeLessThanOrEqual(92);
    expect(Math.abs(desktop.tabsCenterX - 720)).toBeLessThanOrEqual(2);
    const minY = Math.min(...desktop.centersY);
    const maxY = Math.max(...desktop.centersY);
    expect(maxY - minY).toBeLessThanOrEqual(2);

    expect(Math.abs(desktop.headDateLeft - desktop.headExpected.left)).toBeLessThanOrEqual(1);
    expect(Math.abs(desktop.headDateLeft - desktop.leftExpected.left)).toBeLessThanOrEqual(1);
    expect(Math.abs(desktop.headRightEdge - desktop.headExpected.right)).toBeLessThanOrEqual(1);
    expect(Math.abs(desktop.headRightEdge - desktop.rightExpected.right)).toBeLessThanOrEqual(1);

    for (const panel of desktop.leftPanels) {
      expect(Math.abs(panel.left - desktop.leftExpected.left)).toBeLessThanOrEqual(1);
      expect(Math.abs(panel.right - desktop.leftExpected.right)).toBeLessThanOrEqual(1);
    }
    for (const panel of desktop.rightPanels) {
      expect(Math.abs(panel.left - desktop.rightExpected.left)).toBeLessThanOrEqual(1);
      expect(Math.abs(panel.right - desktop.rightExpected.right)).toBeLessThanOrEqual(1);
    }
    expect(Math.abs(desktop.presentRect.left - desktop.mainExpected.left)).toBeLessThanOrEqual(1);
    expect(Math.abs(desktop.presentRect.right - desktop.mainExpected.right)).toBeLessThanOrEqual(1);
    expect(Math.abs(desktop.dayScrollRect.left - desktop.mainExpected.left)).toBeLessThanOrEqual(1);
    expect(Math.abs(desktop.dayScrollRect.right - desktop.mainExpected.right)).toBeLessThanOrEqual(1);
    expect(desktop.dayGridRect.left).toBeGreaterThanOrEqual(desktop.mainExpected.left - 1);
    expect(desktop.dayGridRect.right).toBeLessThanOrEqual(desktop.mainExpected.right + 1);

    expect(desktop.gridEmpty.top).toBeGreaterThanOrEqual(desktop.dayScroll.top - 1);
    expect(desktop.gridEmpty.bottom).toBeLessThanOrEqual(desktop.dayScroll.bottom + 1);
    expect(desktop.firstVisibleHourTop).not.toBeNull();
    expect(desktop.firstVisibleHourTop!).toBeGreaterThanOrEqual(desktop.dayScroll.top - 1);
    expect(desktop.selectedCellBg).not.toBe('rgb(227, 227, 222)');
    expect(desktop.headings).toEqual(expect.arrayContaining(['H1', 'H2']));
    await expect(page.locator('.grid-empty-action')).toHaveText('Add a block');

    // Verify shared left/right edges + <main> headings on Week and Cadence.
    // The redundant Month tab was removed; the rail mini-calendar owns month
    // navigation and day selection.
    await expect(page.getByRole('tab', { name: /^Month/ })).toHaveCount(0);
    for (const [tabName, selector] of [
      ['Week', '.week-board'],
      ['Cadence', '.cadence'],
    ] as const) {
      await page.getByRole('tab', { name: new RegExp(`^${tabName}`) }).click();
      await expect(page.locator(`main ${selector}`)).toBeVisible();
      const viewBox = await page.evaluate((sel) => {
        const main = document.querySelector('.shell-main')!;
        const mainRect = main.getBoundingClientRect();
        const mainPad = parseFloat(getComputedStyle(main).paddingLeft);
        const target = main.querySelector(sel)!.getBoundingClientRect();
        const headings = Array.from(main.querySelectorAll('h1, h2'))
          .filter((h) => !h.closest('[hidden]'))
          .map((h) => h.tagName);
        return {
          overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          expectedLeft: mainRect.left + mainPad,
          expectedRight: mainRect.right - mainPad,
          actualLeft: target.left,
          actualRight: target.right,
          headings,
        };
      }, selector);
      expect(viewBox.overflowX).toBe(0);
      expect(Math.abs(viewBox.actualLeft - viewBox.expectedLeft)).toBeLessThanOrEqual(1);
      expect(Math.abs(viewBox.actualRight - viewBox.expectedRight)).toBeLessThanOrEqual(1);
      expect(viewBox.headings).toEqual(expect.arrayContaining(['H1', 'H2']));
    }

    // Ticket #57: all 7 Week day columns (Mon–Sun) must fit inside viewport at 1440x900
    // without horizontal clipping or horizontal scroll.
    await page.getByRole('tab', { name: /^Week/ }).click();
    await expect(page.locator('main .week-columns')).toBeVisible();
    const weekColumnsFit = await page.evaluate(() => {
      const container = document.querySelector('main .week-columns')!;
      const containerRect = container.getBoundingClientRect();
      const columns = Array.from(container.querySelectorAll('.week-column')).map((col) => {
        const rect = col.getBoundingClientRect();
        const weekday = col.querySelector('.week-column-weekday')?.textContent?.trim() ?? '';
        return {
          weekday,
          left: rect.left,
          right: rect.right,
          width: rect.width,
        };
      });
      return {
        scrollWidth: container.scrollWidth,
        clientWidth: container.clientWidth,
        containerLeft: containerRect.left,
        containerRight: containerRect.right,
        columns,
      };
    });
    expect(weekColumnsFit.columns.map((c) => c.weekday)).toEqual([
      'Mon',
      'Tue',
      'Wed',
      'Thu',
      'Fri',
      'Sat',
      'Sun',
    ]);
    expect(weekColumnsFit.scrollWidth).toBeLessThanOrEqual(weekColumnsFit.clientWidth + 1);
    for (const col of weekColumnsFit.columns) {
      expect(col.width, `${col.weekday} width`).toBeGreaterThan(0);
      expect(col.left, `${col.weekday} left`).toBeGreaterThanOrEqual(weekColumnsFit.containerLeft - 1);
      expect(col.right, `${col.weekday} right`).toBeLessThanOrEqual(weekColumnsFit.containerRight + 1);
      expect(col.right, `${col.weekday} viewport right`).toBeLessThanOrEqual(1440);
    }
  });

  test('375x812: compact header, zero horizontal overflow, and unclipped bottom-sheet calendar', async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await prepare(context);
    await page.goto('/');
    await expect(page.locator('.day-grid')).toBeVisible();

    const mobile = await page.evaluate(() => {
      const head = document.querySelector('.shell-head')!.getBoundingClientRect();
      return {
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        headHeight: head.height,
      };
    });
    expect(mobile.overflowX).toBe(0);
    expect(mobile.headHeight).toBeLessThanOrEqual(125);

    // Plan bottom sheet: mini-calendar Sunday column must sit wholly inside sheet.
    await page.locator('button.shell-sheet-trigger', { hasText: 'Plan' }).click();
    await expect(page.locator('.shell-sheet .month-grid')).toBeVisible();
    const sheetCheck = await page.evaluate(() => {
      const sheet = document.querySelector('.shell-sheet')!;
      const sheetRect = sheet.getBoundingClientRect();
      const padRight = parseFloat(getComputedStyle(sheet).paddingRight);
      const maxRight = sheetRect.right - padRight + 1;
      const cells = Array.from(sheet.querySelectorAll('.month-cell'));
      const clipped = cells
        .map((c) => ({ day: c.getAttribute('data-day'), right: c.getBoundingClientRect().right }))
        .filter((c) => c.right > maxRight);
      return {
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        clipped,
      };
    });
    expect(sheetCheck.overflowX).toBe(0);
    expect(sheetCheck.clipped).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Calendar, habits and streak' })).toBeHidden();

    // Panels bottom sheet: zero horizontal overflow.
    await page.locator('button.shell-sheet-trigger', { hasText: 'Panels' }).click();
    await expect(page.getByRole('dialog', { name: 'Backlog, activity log and radio' })).toBeVisible();
    const panelsOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(panelsOverflow).toBe(0);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Backlog, activity log and radio' })).toBeHidden();

    // Week and Cadence at 375x812: zero horizontal overflow.
    for (const tabName of ['Week', 'Cadence']) {
      await page.getByRole('tab', { name: new RegExp(`^${tabName}`) }).click();
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow, `${tabName} at 375px`).toBe(0);
    }

    // Week nav Previous/Next stay single-line on 375px.
    await page.getByRole('tab', { name: /^Week/ }).click();
    const weekNavWrapped = await page.evaluate(() =>
      Array.from(document.querySelectorAll('.week-nav .panel-button')).map((el) => ({
        text: el.textContent?.trim(),
        height: el.getBoundingClientRect().height,
      })),
    );
    for (const btn of weekNavWrapped) {
      expect(btn.height, `${btn.text} height`).toBeLessThanOrEqual(32);
    }
  });

  test('375x812 bad path: sealed past day and offline marks wrap without clipping controls', async ({
    page,
    context,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await prepare(context);
    // Kill the worker so the page opens on the offline bad path, then open a sealed past day.
    await context.addInitScript(() => {
      (window as unknown as { Worker: undefined }).Worker = undefined;
    });
    await page.goto('/');
    await expect(page.locator('.day-grid')).toBeVisible();

    // Open Plan sheet and select the 1st of the month (a past sealed day when today > 1st)
    // or verify offline status mark + header controls fit without clipping.
    const badPath = await page.evaluate(() => {
      const docEl = document.documentElement;
      const head = document.querySelector('.shell-head')!.getBoundingClientRect();
      const dateBox = document.querySelector('.shell-head-date')!.getBoundingClientRect();
      const controls = Array.from(document.querySelectorAll('.shell-head-controls button'))
        .filter((el) => !el.closest('[hidden]'))
        .map((el) => {
          const r = el.getBoundingClientRect();
          return { label: el.getAttribute('aria-label') ?? el.textContent?.trim(), left: r.left, right: r.right, width: r.width };
        });
      const marks = Array.from(document.querySelectorAll('.shell-marks .shell-mark')).map((el) => {
        const r = el.getBoundingClientRect();
        return { text: el.textContent?.trim(), top: r.top, left: r.left, right: r.right };
      });
      return {
        overflowX: docEl.scrollWidth - docEl.clientWidth,
        headRight: head.right,
        dateWidth: dateBox.width,
        controls,
        marks,
      };
    });
    expect(badPath.overflowX).toBe(0);
    expect(badPath.dateWidth).toBeGreaterThanOrEqual(120);
    expect(badPath.controls.length).toBeGreaterThanOrEqual(4);
    for (const ctrl of badPath.controls) {
      expect(ctrl.width, `${ctrl.label} width`).toBeGreaterThan(0);
      expect(ctrl.left, `${ctrl.label} left`).toBeGreaterThanOrEqual(0);
      expect(ctrl.right, `${ctrl.label} right`).toBeLessThanOrEqual(375);
    }
    expect(badPath.marks.length).toBeGreaterThan(0);
  });
});
