/**
 * Register the offline precache worker only where it can work: a production
 * build served over HTTP(S). `file://`, `about:` and the dev server never
 * register it, and it waits for `load` so it cannot delay first paint.
 */
export function shouldRegisterServiceWorker(protocol: string, isProd: boolean): boolean {
  return isProd && (protocol === 'http:' || protocol === 'https:');
}

export function registerServiceWorker(): void {
  if (typeof window === 'undefined') return;
  if (!shouldRegisterServiceWorker(window.location.protocol, import.meta.env.PROD)) return;
  if (!('serviceWorker' in navigator)) return;

  window.addEventListener(
    'load',
    () => {
      void navigator.serviceWorker.register('./sw.js').catch(() => undefined);
    },
    { once: true },
  );
}
