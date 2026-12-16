import type { BrowserContext } from '@playwright/test';

/**
 * The deterministic wall clock for every browser gate: 2026-12-16, 09:30
 * local time. Morning rather than near midnight, so "later today" slots always
 * have room and date calculations never straddle a day boundary mid-run.
 */
export const FIXED_NOW = new Date(2026, 11, 16, 9, 30, 0, 0);

/**
 * A self-contained script that pins `Date()` / `new Date()` / `Date.now()` to
 * `epoch` without touching `setTimeout`, `setInterval`, `requestAnimationFrame`
 * or `performance.now()`. Real timers keep animations, polling and Playwright
 * timeouts working; only the calendar clock is fixed.
 */
function fixedDateSource(epoch: number): string {
  return `(() => {
  const RealDate = Date;
  const epoch = ${epoch};
  function FixedDate(...args) {
    if (!(this instanceof FixedDate)) return new RealDate(epoch).toString();
    if (args.length === 0) return new RealDate(epoch);
    return new RealDate(...args);
  }
  FixedDate.prototype = RealDate.prototype;
  FixedDate.now = () => epoch;
  FixedDate.parse = RealDate.parse.bind(RealDate);
  FixedDate.UTC = RealDate.UTC.bind(RealDate);
  Object.defineProperty(globalThis, 'Date', {
    configurable: true,
    writable: true,
    value: FixedDate,
  });
})();`;
}

/**
 * Pin the browser wall clock to `FIXED_NOW` in every page and in the data
 * worker.
 *
 * Pages get the script through `addInitScript`, so it runs before any app code
 * on every navigation and reload. The data worker is a separate module worker
 * with its own global scope, so its script is patched on the way out of the
 * static server: the same date shim is prepended without changing the module's
 * imports. Without that, the page would create a 09:30 block while the worker
 * stamped events at the host's real hour and swept the block as "missed".
 */
export async function freezeClock(context: BrowserContext): Promise<void> {
  const source = fixedDateSource(FIXED_NOW.getTime());
  await context.addInitScript({ content: source });
  await context.route(/worker-[^/]+\.js(\?.*)?$/, async (route) => {
    const response = await route.fetch();
    const body = `${source}\n${await response.text()}`;
    await route.fulfill({ response, body });
  });
}
