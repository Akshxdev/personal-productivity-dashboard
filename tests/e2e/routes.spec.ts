import { test, expect } from '@playwright/test';
import { freezeClock } from './support';

/**
 * The three-route split: `/` Landing, `/manual` Interactive Manual, and
 * `/dashboard` workspace. The returning-user gate is a localStorage flag read
 * before React mounts, never a cookie.
 */

test.describe('landing, manual and dashboard routes', () => {
  test('first visit to / renders Landing with zero cookies and no cookie banner', async ({
    page,
    context,
  }) => {
    await freezeClock(context);
    await page.goto('/');

    await expect(page.locator('.landing')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Personal Productivity Board.' })).toBeVisible();
    await expect(page.getByText('Your quiet desk.')).toBeVisible();
    await expect(page.locator('.landing-cta')).toHaveText(/Open Dashboard/);
    await expect(page.locator('.landing a', { hasText: 'Interactive Manual' }).first()).toBeVisible();
    await expect(page.locator('.landing-foot-legal .legal-trigger')).toBeVisible();

    expect(await page.evaluate(() => document.cookie)).toBe('');
    expect(await page.locator('[class*="cookie" i], [id*="cookie" i]').count()).toBe(0);
    expect(
      await page.getByRole('button', { name: /accept.*cookie|consent/i }).count(),
    ).toBe(0);

    // The landing legal dialog carries the four launch sections.
    await page.locator('.landing-foot-legal .legal-trigger').click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    for (const title of [
      'Terms of Use',
      'Local-First Privacy Policy',
      'Copyright & Open-Source Attribution',
      'Third-Party Radio Stream Notice',
    ]) {
      await expect(dialog.getByRole('heading', { name: title })).toBeVisible();
    }
  });

  test('Open Dashboard goes to /dashboard and records returning, then / redirects before paint', async ({
    page,
    context,
  }) => {
    await freezeClock(context);
    await page.goto('/');
    await expect(page.locator('.landing')).toBeVisible();

    await page.locator('.landing-cta').click();
    await expect(page).toHaveURL(/\/dashboard$/);
    await expect(page.locator('.shell')).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem('ppd.returning')))
      .toBe('1');
    expect(await page.evaluate(() => document.cookie)).toBe('');

    await page.addInitScript(() => {
      const state = window as unknown as { __sawLanding?: boolean };
      state.__sawLanding = false;
      new MutationObserver(() => {
        if (document.querySelector('.landing')) state.__sawLanding = true;
      }).observe(document.documentElement, { childList: true, subtree: true });
    });

    await page.goto('/');
    await expect(page).toHaveURL(/\/dashboard$/);
    await expect(page.locator('.shell')).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { __sawLanding?: boolean }).__sawLanding)).toBe(false);
  });

  test('/?landing=1 and the header Home icon stay on Landing without redirecting', async ({
    page,
    context,
  }) => {
    await freezeClock(context);
    await page.goto('/dashboard');
    await expect(page.locator('.shell')).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem('ppd.returning')))
      .toBe('1');

    await page.goto('/?landing=1');
    await expect(page.locator('.landing')).toBeVisible();
    expect(new URL(page.url()).pathname).toBe('/');
    expect(new URL(page.url()).searchParams.get('landing')).toBe('1');

    await page.goto('/dashboard');
    await expect(page.locator('.shell')).toBeVisible();
    await page.locator('[aria-label="Home"]').click();
    await expect(page).toHaveURL(/\/\?landing=1$/);
    await expect(page.locator('.landing')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Personal Productivity Board.' })).toBeVisible();
    await expect(page.getByText('Your quiet desk.')).toBeVisible();
  });

  test('/manual is a standalone manual with only Home and Open Dashboard nav and Legal footer', async ({
    page,
    context,
  }) => {
    await freezeClock(context);
    await page.goto('/manual');

    await expect(page.locator('.manual')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Your day, on one timeline.' })).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    const navLinks = page.locator('.manual-nav a');
    await expect(navLinks).toHaveCount(2);
    await expect(navLinks.nth(0)).toHaveText('Home');
    await expect(navLinks.nth(0)).toHaveAttribute('href', '/?landing=1');
    await expect(navLinks.nth(1)).toHaveText('Open Dashboard');
    await expect(navLinks.nth(1)).toHaveAttribute('href', '/dashboard');
    await expect(page.getByText('Back to Dashboard')).toHaveCount(0);

    const legal = page.locator('.manual-foot-legal .legal-trigger');
    await expect(legal).toBeVisible();
    await legal.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    for (const title of [
      'Terms of Use',
      'Local-First Privacy Policy',
      'Copyright & Open-Source Attribution',
      'Third-Party Radio Stream Notice',
    ]) {
      await expect(dialog.getByRole('heading', { name: title })).toBeVisible();
    }
  });

  test.describe('with service worker enabled', () => {
    test.use({ serviceWorkers: 'allow' });

    test('service worker precaches clean-URL redirects without breaking /dashboard, /manual or /sync navigation', async ({
      page,
      context,
    }) => {
      await freezeClock(context);
      await page.goto('/');
      await expect(page.locator('.landing')).toBeVisible();

      const redirectedEntries = await page.evaluate(async () => {
        await navigator.serviceWorker.ready;
        const redirected: string[] = [];
        for (const name of await caches.keys()) {
          const cache = await caches.open(name);
          for (const req of await cache.keys()) {
            const match = await cache.match(req);
            if (match?.redirected) redirected.push(req.url);
          }
        }
        return redirected;
      });
      expect(redirectedEntries).toEqual([]);

      await page.locator('.landing-cta').click();
      await expect(page).toHaveURL(/\/dashboard$/);
      await expect(page.locator('.shell')).toBeVisible();

      await page.locator('.shell-sync-trigger').click();
      await expect(page).toHaveURL(/\/sync$/);
      await expect(page.locator('.sync-page')).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Sync & encrypted backup' })).toBeVisible();

      await page.goto('/?landing=1');
      await expect(page.locator('.landing')).toBeVisible();
      await page.locator('.landing a', { hasText: 'Interactive Manual' }).first().click();
      await expect(page).toHaveURL(/\/manual$/);
      await expect(page.locator('.manual')).toBeVisible();

      // Non-shell static files like /llms.txt must bypass the HTML shell
      // fallback even after ppd.returning is set and the SW is active.
      const llmsResponse = await page.goto('/llms.txt');
      expect(llmsResponse?.status()).toBe(200);
      expect(page.url()).toMatch(/\/llms\.txt$/);
      await expect(page.locator('body')).toContainText('# PPBoard');
    });
  });
});
