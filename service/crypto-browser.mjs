/**
 * `node:crypto`'s `randomUUID` for the browser.
 *
 * The service modules are the product's domain rules and they are shared
 * unchanged with the local service, so they import `randomUUID` from
 * `node:crypto`. The browser has the same function on the Web Crypto global;
 * this module is what `vite.config.ts` aliases the specifier to in a browser
 * build. Node (and the test suite, which runs on node:crypto) never sees it.
 */
export function randomUUID() {
  return globalThis.crypto.randomUUID();
}
