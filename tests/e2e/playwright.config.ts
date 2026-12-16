import { defineConfig, devices } from '@playwright/test';

/**
 * The browser gates. They run against `dist/` served by `tests/e2e/run.mjs`
 * on a free loopback port; no webServer is spawned here because the runner
 * owns the build and the port.
 *
 * `PPD_E2E_ENGINES` is set by the runner from what actually launched on this
 * host. A missing engine is reported by the runner and never becomes a project
 * that silently passes.
 */
const env =
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};

if (!env.PPD_E2E_BASE_URL && env.PPD_E2E_ALLOW_DIRECT !== '1') {
  throw new Error(
    'Missing PPD_E2E_BASE_URL. Run "npm run e2e -- [spec]" (or pass PPD_E2E_ALLOW_DIRECT=1).',
  );
}

const catalog = {
  chromium: devices['Desktop Chrome'],
  firefox: devices['Desktop Firefox'],
  webkit: devices['Desktop Safari'],
} as const;

const engines = (env.PPD_E2E_ENGINES ?? 'chromium')
  .split(',')
  .map((name) => name.trim())
  .filter((name): name is keyof typeof catalog => name in catalog);

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  timeout: 180_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [
    ['list'],
    ['json', { outputFile: env.PPD_E2E_JSON ?? 'test-results/gates.json' }],
  ],
  use: {
    baseURL: env.PPD_E2E_BASE_URL,
    serviceWorkers: 'block',
    headless: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
  },
  projects: engines.map((name) => ({ name, use: catalog[name] })),
});
