import { attachWorkerFailureListeners, type EngineWorkerPort } from './api';

/**
 * Whether this page should read and write through the data worker.
 *
 * `?legacy=1` keeps `fetch`: the ticket keeps the old transport reachable for
 * one release, and a page that started the worker anyway would answer every
 * request locally, over IndexedDB, while claiming to be the legacy route. The
 * page's own data would come from a different store than the service it is
 * meant to be talking to.
 */
export function wantsWorker(search: string): boolean {
  try {
    return new URLSearchParams(search).get('legacy') !== '1';
  } catch {
    return true;
  }
}

/**
 * Start the data worker and hand its port to `api.ts`. Returns null when the
 * page asked for the legacy transport, or when this context cannot start a
 * worker at all (`file://`, a browser that refuses module workers, a test): the
 * page then keeps the HTTP service as its transport, and the app still opens.
 */
/**
 * The active page worker, if one was started. Components that opt into the
 * WebMCP bridge read this so they use the same port `api.ts` talks to.
 */
export function getDefaultWorkerPort(): EngineWorkerPort | null {
  if (typeof window === 'undefined') return null;
  const port = window.__ppdWorker;
  if (!port || typeof port.postMessage !== 'function') return null;
  return port;
}

export function startDataWorker(search: string): EngineWorkerPort | null {
  if (!wantsWorker(search)) return null;
  try {
    const worker = new Worker(new URL('../engine/worker.ts', import.meta.url), {
      type: 'module',
    });
    // Failure listeners go on now, at creation — before React mounts and long
    // before the first request. A worker that cannot load fails in exactly
    // this window, and an `error` nobody is listening for is a failure the
    // page reads as a slow worker: every later write would hang on it.
    attachWorkerFailureListeners(worker);
    window.__ppdWorker = worker;
    return worker;
  } catch {
    return null;
  }
}
