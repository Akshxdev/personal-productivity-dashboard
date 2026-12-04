/**
 * The line to the extension's service worker, when this page is running inside
 * the extension. One message shape per thing the worker owns: the day's future
 * alerts, a cancellation, the focus countdown's end, and its cancellation.
 *
 * Detecting the worker is one property: `chrome.runtime.id`. Inside the
 * extension it exists and the worker owns notification delivery; on the dev
 * server and on `file://` it does not, and the page's own engine stays in
 * charge. The page never reads the worker's storage and the worker never writes
 * the page's: the ledger key is the only shared word between them.
 */

export type WorkerAlertKind = 'pre' | 'start';

export interface WorkerAlert {
  /** The same key the page's ledger uses, so neither side can fire it twice. */
  key: string;
  /** Absolute instant, milliseconds since the epoch. */
  atMs: number;
  title: string;
  body: string;
  kind: WorkerAlertKind;
}

export interface ExtensionWorker {
  /** True whenever the worker exists: it, not the page, raises notifications. */
  readonly ownsDelivery: true;
  schedule(alerts: readonly WorkerAlert[]): void;
  cancel(key: string): void;
  /** `endsAtMs` is the running session's planned end, not a pomodoro. */
  focus(endsAtMs: number, title: string, body: string): void;
  focusCancel(): void;
}

interface ChromeRuntimeLike {
  id?: unknown;
  sendMessage?: (message: unknown) => unknown;
}

interface ChromeLike {
  runtime?: ChromeRuntimeLike;
}

/**
 * @param scope the global object, or a stand-in in a test.
 * @returns the bridge, or null when this page is not inside the extension.
 */
export function extensionWorker(scope: unknown = globalThis): ExtensionWorker | null {
  if (typeof scope !== 'object' || scope === null) return null;

  const chrome = (scope as { chrome?: ChromeLike }).chrome;
  const runtime = chrome?.runtime;
  if (!runtime) return null;
  if (typeof runtime.id !== 'string' || runtime.id.length === 0) return null;
  if (typeof runtime.sendMessage !== 'function') return null;
  const sendMessage = runtime.sendMessage;

  const post = (message: unknown): void => {
    try {
      // A method call, so the API keeps its own receiver. The worker may be
      // asleep; the runtime wakes it. A rejection means no worker is listening,
      // and the page's banner still runs, so it is swallowed.
      const answer = sendMessage.call(runtime, message);
      if (answer && typeof (answer as Promise<unknown>).catch === 'function') {
        void (answer as Promise<unknown>).catch(() => undefined);
      }
    } catch {
      // The extension context was invalidated (reload, update): the page keeps
      // working with its own engine.
    }
  };

  return {
    ownsDelivery: true,
    schedule: (alerts) => {
      post({
        type: 'schedule',
        alerts: alerts.map((alert) => ({
          key: alert.key,
          atMs: alert.atMs,
          title: alert.title,
          body: alert.body,
          kind: alert.kind,
        })),
      });
    },
    cancel: (key) => post({ type: 'cancel', key }),
    focus: (endsAtMs, title, body) => post({ type: 'focus', endsAt: endsAtMs, title, body }),
    focusCancel: () => post({ type: 'focusCancel' }),
  };
}
