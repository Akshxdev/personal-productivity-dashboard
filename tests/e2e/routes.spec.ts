import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { freezeClock } from './support';

function readGlobalCsp(): string {
  const headersPath = fileURLToPath(new URL('../../public/_headers', import.meta.url));
  const lines = readFileSync(headersPath, 'utf8').split(/\r?\n/);
  let inGlobal = false;
  for (const line of lines) {
    if (line.trim() === '/*') {
      inGlobal = true;
      continue;
    }
    if (inGlobal && !/^\s/.test(line) && line.trim() !== '') break;
    if (inGlobal && line.trim().startsWith('Content-Security-Policy:')) {
      return line.trim().slice('Content-Security-Policy:'.length).trim();
    }
  }
  throw new Error('Could not find global Content-Security-Policy in public/_headers');
}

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
      await expect(page.getByRole('heading', { level: 1, name: 'Sync' })).toBeVisible();

      await page.goto('/?landing=1');
      await expect(page.locator('.landing')).toBeVisible();
      await page.locator('.landing a', { hasText: 'Interactive Manual' }).first().click();
      await expect(page).toHaveURL(/\/manual$/);
      await expect(page.locator('.manual')).toBeVisible();

      // Non-shell static files like /llms.txt, /robots.txt and /sitemap.xml
      // must bypass the HTML shell fallback even after ppd.returning is set
      // and the SW is active.
      const precachedUrls = await page.evaluate(async () => {
        const urls: string[] = [];
        for (const name of await caches.keys()) {
          const cache = await caches.open(name);
          for (const req of await cache.keys()) urls.push(new URL(req.url).pathname);
        }
        return urls;
      });
      for (const excluded of ['/llms.txt', '/robots.txt', '/sitemap.xml', '/og-card.png']) {
        expect(precachedUrls).not.toContain(excluded);
      }

      const llmsResponse = await page.goto('/llms.txt');
      expect(llmsResponse?.status()).toBe(200);
      expect(llmsResponse?.headers()['content-type']).toContain('text/plain');
      expect(page.url()).toMatch(/\/llms\.txt$/);
      await expect(page.locator('body')).toContainText('# PPBoard');

      const robotsResponse = await page.goto('/robots.txt');
      expect(robotsResponse?.status()).toBe(200);
      expect(robotsResponse?.headers()['content-type']).toBe('text/plain; charset=utf-8');
      expect(page.url()).toMatch(/\/robots\.txt$/);
      const robotsBody = await robotsResponse?.text();
      expect(robotsBody).toContain('User-agent: *');
      expect(robotsBody).toContain('Allow: /');
      expect(robotsBody).toContain('Sitemap: https://ppboard.pages.dev/sitemap.xml');

      const sitemapResponse = await page.goto('/sitemap.xml');
      expect(sitemapResponse?.status()).toBe(200);
      expect(sitemapResponse?.headers()['content-type']).toBe('application/xml; charset=utf-8');
      expect(page.url()).toMatch(/\/sitemap\.xml$/);
      const sitemapBody = (await sitemapResponse?.text()) ?? '';
      const sitemapLocs = await page.evaluate((xml) => {
        const doc = new DOMParser().parseFromString(xml, 'application/xml');
        if (doc.querySelector('parsererror')) return null;
        return [...doc.querySelectorAll('url > loc')].map((el) => el.textContent?.trim());
      }, sitemapBody);
      expect(sitemapLocs).toEqual([
        'https://ppboard.pages.dev/',
        'https://ppboard.pages.dev/manual',
        'https://ppboard.pages.dev/dashboard',
      ]);

      const ogResponse = await page.goto('/og-card.png');
      expect(ogResponse?.status()).toBe(200);
      expect(ogResponse?.headers()['content-type']).toBe('image/png');
      const ogBytes = await ogResponse?.body();
      expect(ogBytes ? [...ogBytes.subarray(0, 8)] : []).toEqual([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      ]);
    });
  });

  test('routes emit zero CSP errors, mount expected titles/canonicals, and never fetch og-card.png', async ({
    page,
    context,
  }) => {
    await freezeClock(context);
    const csp = readGlobalCsp();
    const cspIssues: string[] = [];
    const ogRequests: string[] = [];

    page.on('console', (msg) => {
      const text = msg.text();
      if (/content security policy|invalid source|\bcsp\b/i.test(text)) {
        cspIssues.push(`${msg.type()}: ${text}`);
      }
    });
    page.on('request', (req) => {
      if (req.url().includes('og-card.png')) ogRequests.push(req.url());
    });

    await page.route('**/*', async (route) => {
      if (route.request().resourceType() !== 'document') {
        await route.continue();
        return;
      }
      const response = await route.fetch();
      await route.fulfill({
        response,
        headers: {
          ...response.headers(),
          'content-security-policy': csp,
        },
      });
    });

    const expectations = [
      {
        path: '/?landing=1',
        landmark: '.landing',
        title: 'PPBoard — Your quiet desk',
        canonical: 'https://ppboard.pages.dev/',
      },
      {
        path: '/manual',
        landmark: '.manual',
        title: 'Interactive Manual — PPBoard',
        canonical: 'https://ppboard.pages.dev/manual',
      },
      {
        path: '/sync',
        landmark: '.sync-page',
        title: 'Sync & Encrypted Backup — PPBoard',
        canonical: 'https://ppboard.pages.dev/sync',
      },
      {
        path: '/dashboard',
        landmark: '.shell',
        title: 'Dashboard — PPBoard',
        canonical: 'https://ppboard.pages.dev/dashboard',
      },
    ];

    for (const routeCheck of expectations) {
      const response = await page.goto(routeCheck.path);
      expect(response?.status(), routeCheck.path).toBe(200);
      await expect(page.locator(routeCheck.landmark)).toBeVisible();
      await expect(page).toHaveTitle(routeCheck.title);
      const canonical = await page.locator('link[rel="canonical"]').getAttribute('href');
      expect(canonical, `${routeCheck.path} canonical`).toBe(routeCheck.canonical);
    }

    expect(cspIssues).toEqual([]);
    expect(ogRequests).toEqual([]);
  });

  test('built HTML shells open cleanly from file:// with expected metadata and zero page errors', async ({
    page,
    context,
  }) => {
    await freezeClock(context);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    const entries = [
      { file: '../../dist/index.html', landmark: '.landing', title: 'PPBoard — Your quiet desk' },
      { file: '../../dist/manual.html', landmark: '.manual', title: 'Interactive Manual — PPBoard' },
      { file: '../../dist/sync.html', landmark: '.sync-page', title: 'Sync & Encrypted Backup — PPBoard' },
      { file: '../../dist/dashboard.html', landmark: '.shell', title: 'Dashboard — PPBoard' },
    ];

    for (const entry of entries) {
      const fileUrl = new URL(entry.file, import.meta.url).href;
      await page.goto(fileUrl);
      await expect(page.locator(entry.landmark)).toBeVisible();
      await expect(page).toHaveTitle(entry.title);
    }

    expect(pageErrors).toEqual([]);
  });
});
