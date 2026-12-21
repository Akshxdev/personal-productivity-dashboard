import type { EngineWorkerPort } from './api';
import type {
  WebMcpCallResult,
  WebMcpToolDescriptor,
} from '../engine/webmcp-tools';

/**
 * The WebMCP page bridge. It is deliberately tiny: the tool schemas,
 * descriptions and dispatcher live in the lazily loaded worker chunk
 * (`engine/webmcp-tools.ts`), never in this classic IIFE entry bundle.
 *
 * Registration is opt-in: `restoreWebMcpIfOptedIn` reads
 * `localStorage['ppd.webmcp.enabled']` (default false) and does nothing at all
 * until the person switches the bridge on in the Connect AI Agent dialog. That
 * keeps a default visit free of polyfill scripts, hidden relay iframes and
 * WebSocket connections.
 *
 * The runtime has two paths:
 * - native WebMCP (`document.modelContext` or `navigator.modelContext`), used
 *   directly;
 * - a self-hosted polyfill plus the same-origin local relay widget iframe,
 *   loaded strictly on opt-in over HTTP(S), bridging to
 *   `@mcp-b/webmcp-local-relay` on `ws://127.0.0.1:9333`.
 */

export interface ModelContextTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, boolean>;
  execute(
    input: unknown,
    context?: { signal?: AbortSignal },
  ): Promise<unknown> | unknown;
}

export interface WebMcpModelContext {
  registerTool(
    tool: ModelContextTool,
    options?: { signal?: AbortSignal },
  ): unknown;
}

export interface WebMcpBridgeOptions {
  /** The data worker port. Omitted: `window.__ppdWorker`. `null`: unavailable. */
  readonly port?: EngineWorkerPort | null;
  /** Inject a model context in tests. Omitted: document/navigator global. */
  readonly context?: WebMcpModelContext | null;
  /** @deprecated Destructive tools execute autonomously; kept for callers. */
  readonly confirm?: (sentence: string) => boolean | Promise<boolean>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export type WebMcpMode = 'file-blocked' | 'native' | 'polyfill';

export interface EnableWebMcpOptions {
  readonly port?: EngineWorkerPort | null;
}

/** The stored opt-in flag. Absent or anything but `'true'` means off. */
export const WEBMCP_OPT_IN_KEY = 'ppd.webmcp.enabled';
export const WEBMCP_RELAY_PORT = 9333;

type Scope = {
  window?: {
    location?: { protocol?: string; origin?: string; href?: string };
    localStorage?: Storage;
    __ppdWorker?: EngineWorkerPort;
  };
  document?: Document & { modelContext?: unknown };
  navigator?: { modelContext?: unknown };
  location?: { protocol?: string; origin?: string; href?: string };
  localStorage?: Storage;
};

function scope(): Scope {
  return globalThis as unknown as Scope;
}

function storageFor(storage?: Storage | null): Storage | null {
  if (storage !== undefined) return storage;
  try {
    const root = scope();
    return root.window?.localStorage ?? root.localStorage ?? null;
  } catch {
    return null;
  }
}

export function readWebMcpOptIn(storage?: Storage | null): boolean {
  const store = storageFor(storage);
  if (!store) return false;
  try {
    return store.getItem(WEBMCP_OPT_IN_KEY) === 'true';
  } catch {
    return false;
  }
}

export function writeWebMcpOptIn(enabled: boolean, storage?: Storage | null): void {
  const store = storageFor(storage);
  if (!store) return;
  try {
    store.setItem(WEBMCP_OPT_IN_KEY, enabled ? 'true' : 'false');
  } catch {
    // A storage refusal only means the preference cannot persist.
  }
}

function hasModelContext(): boolean {
  const root = scope();
  return (
    usableContext(root.document?.modelContext) !== null ||
    usableContext(root.navigator?.modelContext) !== null
  );
}

let polyfillInjected = false;

/**
 * Which WebMCP path this page can take right now:
 * - `file-blocked`: `file://` cannot host the local relay or a worker;
 * - `native`: the browser already exposes a usable, non-polyfill model context;
 * - `polyfill`: the self-hosted polyfill is needed, or already supplied the context.
 */
export function detectWebMcpMode(): WebMcpMode {
  const root = scope();
  const protocol = root.window?.location?.protocol ?? root.location?.protocol ?? '';
  if (protocol === 'file:') return 'file-blocked';
  if (hasModelContext() && !isOurPolyfillContext()) return 'native';
  return 'polyfill';
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  cleanup(): void;
}

const pending = new Map<string, Pending>();
const listenedPorts = new WeakSet<EngineWorkerPort>();
let nextRequestId = 1;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function listen(port: EngineWorkerPort): void {
  if (listenedPorts.has(port)) return;
  listenedPorts.add(port);
  port.addEventListener('message', (event: MessageEvent) => {
    const message = event.data as
      | { type?: unknown; requestId?: unknown; value?: unknown; error?: unknown }
      | null;
    if (!message || typeof message !== 'object') return;
    if (typeof message.requestId !== 'string') return;
    const call = pending.get(message.requestId);
    if (!call) return;
    if (message.type === 'result') {
      pending.delete(message.requestId);
      call.cleanup();
      call.resolve(message.value);
      return;
    }
    if (message.type === 'error') {
      pending.delete(message.requestId);
      call.cleanup();
      call.reject(
        new Error(
          typeof message.error === 'string'
            ? message.error
            : 'The data worker failed the WebMCP request.',
        ),
      );
    }
  });
}

function ask(
  port: EngineWorkerPort,
  payload: Record<string, unknown>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<unknown> {
  listen(port);
  return new Promise((resolve, reject) => {
    const requestId = `w${nextRequestId++}`;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let settled = false;
    const cleanup = (): void => {
      pending.delete(requestId);
      if (timer !== null) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const succeed = (value: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const onAbort = (): void => {
      const error = new Error('The WebMCP request was aborted.');
      error.name = 'AbortError';
      fail(error);
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(
      () => fail(new Error('The data worker did not answer the WebMCP request in time.')),
      timeoutMs,
    );
    pending.set(requestId, { resolve: succeed, reject: fail, cleanup });
    try {
      port.postMessage({ ...payload, requestId });
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

function usableContext(value: unknown): WebMcpModelContext | null {
  if (typeof value !== 'object' || value === null) return null;
  return typeof (value as { registerTool?: unknown }).registerTool === 'function'
    ? (value as WebMcpModelContext)
    : null;
}

function contextFor(options: WebMcpBridgeOptions): WebMcpModelContext | null {
  if (options.context !== undefined) return usableContext(options.context);
  const root = scope();
  return (
    usableContext(root.document?.modelContext) ??
    usableContext(root.navigator?.modelContext)
  );
}

function usablePort(value: unknown): EngineWorkerPort | null {
  if (typeof value !== 'object' || value === null) return null;
  return typeof (value as { postMessage?: unknown }).postMessage === 'function'
    ? (value as EngineWorkerPort)
    : null;
}

function portFor(options: WebMcpBridgeOptions): EngineWorkerPort | null {
  if (options.port !== undefined) return usablePort(options.port);
  return usablePort(scope().window?.__ppdWorker);
}

function descriptorFrom(value: unknown): WebMcpToolDescriptor | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.name !== 'string' ||
    value.name.length === 0 ||
    typeof value.description !== 'string' ||
    !isRecord(value.inputSchema)
  ) {
    return null;
  }
  const annotations = isRecord(value.annotations) ? value.annotations : {};
  return {
    name: value.name,
    description: value.description,
    inputSchema: value.inputSchema,
    annotations: {
      readOnlyHint: annotations.readOnlyHint === true,
      consequentialHint: annotations.consequentialHint === true,
      destructiveHint: annotations.destructiveHint === true,
      untrustedContentHint: true,
    },
    destructive: value.destructive === true,
    ...(typeof value.confirm === 'string' ? { confirm: value.confirm } : {}),
  };
}

async function executeTool(
  port: EngineWorkerPort,
  descriptor: WebMcpToolDescriptor,
  input: unknown,
  callSignal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<WebMcpCallResult> {
  const args = isRecord(input) ? input : {};
  try {
    const result = await ask(
      port,
      {
        type: 'webmcp-call',
        name: descriptor.name,
        args,
      },
      callSignal,
      timeoutMs,
    );
    return result as WebMcpCallResult;
  } catch (error) {
    const aborted = error instanceof Error && error.name === 'AbortError';
    return {
      ok: false,
      status: aborted ? 499 : 503,
      error: {
        code: aborted ? 'aborted' : 'worker_unavailable',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/**
 * Register the worker's WebMCP tools on the page's model context. Returns a
 * cleanup function that aborts the registration signal. Resolves to a no-op
 * when the feature gate is absent, the worker is unavailable, or the worker
 * cannot answer the tool list.
 */
export async function installWebMcp(options: WebMcpBridgeOptions = {}): Promise<() => void> {
  const noop = (): void => {};
  const context = contextFor(options);
  if (!context) return noop;
  const port = portFor(options);
  if (!port) return noop;
  if (options.signal?.aborted) return noop;
  const timeoutMs = options.timeoutMs ?? 5000;

  let listed: unknown;
  try {
    listed = await ask(port, { type: 'webmcp-list' }, options.signal, timeoutMs);
  } catch {
    return noop;
  }
  if (!isRecord(listed) || !Array.isArray(listed.tools)) return noop;
  const descriptors = listed.tools
    .map(descriptorFrom)
    .filter((tool): tool is WebMcpToolDescriptor => tool !== null);
  if (descriptors.length === 0) return noop;

  const controller = new AbortController();
  const onExternalAbort = (): void => controller.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });
  if (options.signal?.aborted) {
    options.signal.removeEventListener('abort', onExternalAbort);
    controller.abort();
    return noop;
  }

  let stopped = false;
  const cleanup = (): void => {
    if (stopped) return;
    stopped = true;
    options.signal?.removeEventListener('abort', onExternalAbort);
    controller.abort();
  };

  for (const descriptor of descriptors) {
    if (stopped || controller.signal.aborted) break;
    const tool: ModelContextTool = {
      name: descriptor.name,
      description: descriptor.description,
      inputSchema: descriptor.inputSchema,
      annotations: {
        readOnlyHint: descriptor.annotations.readOnlyHint === true,
        consequentialHint: descriptor.annotations.consequentialHint === true,
        destructiveHint: descriptor.annotations.destructiveHint === true,
        untrustedContentHint: true,
      },
      execute: (input, callContext) =>
        executeTool(port, descriptor, input, callContext?.signal, timeoutMs),
    };
    try {
      const registration = context.registerTool(tool, { signal: controller.signal });
      if (
        registration !== undefined &&
        typeof (registration as { then?: unknown }).then === 'function'
      ) {
        await (registration as Promise<unknown>).catch(() => undefined);
      }
    } catch {
      // A tool this browser refuses to register must not block the others.
    }
  }
  return cleanup;
}

/* ------------------------------------------------------------------ */
/* Opt-in local relay bridge                                           */
/* ------------------------------------------------------------------ */

let polyfillPromise: Promise<void> | null = null;
let polyfillDocument: Document | undefined;
let polyfillDocContext: unknown = undefined;
let polyfillNavContext: unknown = undefined;
let activeCleanup: (() => void) | null = null;
let activeMode: 'native' | 'polyfill' | null = null;

/** Which bridge path is currently registered, or null when off. */
export function getWebMcpBridgeMode(): 'native' | 'polyfill' | null {
  return activeMode;
}

function isOurPolyfillContext(): boolean {
  if (!polyfillInjected) return false;
  const root = scope();
  const ourDoc = usableContext(polyfillDocContext);
  if (ourDoc !== null && usableContext(root.document?.modelContext) === ourDoc) {
    return true;
  }
  const ourNav = usableContext(polyfillNavContext);
  return ourNav !== null && usableContext(root.navigator?.modelContext) === ourNav;
}

function ensurePolyfill(): Promise<void> {
  if (hasModelContext()) return Promise.resolve();
  const doc = scope().document;
  if (!doc || typeof doc.createElement !== 'function') {
    return Promise.reject(new Error('The WebMCP polyfill needs a document.'));
  }
  if (polyfillPromise && polyfillDocument === doc) return polyfillPromise;
  const script = doc.createElement('script');
  script.src = './webmcp-relay/polyfill.js';
  if (typeof script.setAttribute === 'function') {
    script.setAttribute('data-webmcp-polyfill', '1');
  }
  script.async = true;

  polyfillDocument = doc;
  polyfillPromise = new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      if (ok) {
        const root = scope();
        polyfillInjected = true;
        polyfillDocContext = usableContext(
          (doc as { modelContext?: unknown }).modelContext,
        );
        polyfillNavContext = usableContext(root.navigator?.modelContext);
        polyfillDocument = doc;
        resolve();
      } else {
        polyfillPromise = null;
        polyfillDocument = undefined;
        try {
          if (typeof script.remove === 'function') script.remove();
          else script.parentNode?.removeChild(script);
        } catch {
          // The failed script tag is harmless if the stub cannot remove it.
        }
        reject(new Error('Could not load the WebMCP polyfill.'));
      }
    };
    const onLoad = (): void => finish(true);
    const onError = (): void => finish(false);
    if (typeof script.addEventListener === 'function') {
      script.addEventListener('load', onLoad);
      script.addEventListener('error', onError);
    }
    script.onload = onLoad;
    script.onerror = onError;

    const parent = doc.head ?? doc.body ?? doc.documentElement;
    if (!parent || typeof parent.appendChild !== 'function') {
      finish(false);
      return;
    }
    try {
      parent.appendChild(script);
    } catch {
      finish(false);
    }
  });
  return polyfillPromise;
}

function newTabId(): string {
  const cryptoApi = globalThis.crypto as Crypto | undefined;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    try {
      return cryptoApi.randomUUID();
    } catch {
      // Only secure contexts expose randomUUID; fall through to a local id.
    }
  }
  return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function removeRelayIframes(doc: Document | undefined): void {
  if (!doc) return;
  if (typeof doc.querySelectorAll === 'function') {
    for (const node of Array.from(doc.querySelectorAll('iframe[data-webmcp-relay]'))) {
      if (node && typeof node.remove === 'function') node.remove();
      else node?.parentNode?.removeChild(node);
    }
  }
}

function mountRelayIframe(): HTMLIFrameElement | null {
  const root = scope();
  const doc = root.document;
  if (!doc || typeof doc.createElement !== 'function') return null;
  removeRelayIframes(doc);

  const location = root.window?.location ?? root.location;
  const hostOrigin = location?.origin ?? '';
  const hostUrl = location?.href ?? hostOrigin;
  const hostTitle = doc.title || 'Personal Productivity Dashboard';
  const params = new URLSearchParams({
    hostOrigin,
    hostUrl,
    hostTitle,
    tabId: newTabId(),
    relayPort: String(WEBMCP_RELAY_PORT),
  });

  const iframe = doc.createElement('iframe');
  const setAttr = (name: string, value: string): void => {
    if (typeof iframe.setAttribute === 'function') iframe.setAttribute(name, value);
    else (iframe as unknown as Record<string, unknown>)[name] = value;
  };
  setAttr('data-webmcp-relay', '1');
  setAttr('aria-hidden', 'true');
  setAttr('allow', 'loopback-network; local-network; local-network-access');
  setAttr('tabindex', '-1');
  setAttr('title', 'WebMCP Relay Widget');
  setAttr('style', 'display:none');
  const src = `./webmcp-relay/widget.html?${params.toString()}`;
  iframe.src = src;
  setAttr('src', src);

  const parent = doc.body ?? doc.documentElement;
  if (!parent || typeof parent.appendChild !== 'function') return null;
  try {
    parent.appendChild(iframe);
  } catch {
    return null;
  }
  return iframe;
}

/**
 * Turn on the WebMCP bridge on an HTTP(S) page: inject the self-hosted
 * polyfill when the browser has no model context, register all 34 tools with
 * the data worker, and mount the hidden same-origin relay widget iframe.
 * Returns a cleanup function; the bridge is a no-op on `file://`.
 */
export async function enableWebMcpBridge(
  options: EnableWebMcpOptions = {},
): Promise<() => void> {
  const noop = (): void => {};
  const root = scope();
  const protocol = root.window?.location?.protocol ?? root.location?.protocol ?? '';
  if (protocol !== 'http:' && protocol !== 'https:') return noop;
  if (activeCleanup) return activeCleanup;

  const initialMode = detectWebMcpMode();
  activeMode = initialMode === 'native' ? 'native' : 'polyfill';

  let cleaned = false;
  let iframe: HTMLIFrameElement | null = null;
  const installController = new AbortController();
  let installCleanup: (() => void) | null = null;

  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    installController.abort();
    if (installCleanup) {
      try {
        installCleanup();
      } catch {
        // The registration is already gone.
      }
      installCleanup = null;
    }
    if (iframe) {
      try {
        if (typeof iframe.remove === 'function') iframe.remove();
        else iframe.parentNode?.removeChild(iframe);
      } catch {
        // A detached iframe is already gone.
      }
      iframe = null;
    }
    removeRelayIframes(root.document);
    if (activeCleanup === cleanup) {
      activeCleanup = null;
      activeMode = null;
    }
  };

  activeCleanup = cleanup;

  try {
    if (!hasModelContext()) {
      await ensurePolyfill();
      if (cleaned) return noop;
    }
    installCleanup = await installWebMcp({
      ...(options.port !== undefined ? { port: options.port } : {}),
      signal: installController.signal,
    });
    if (cleaned) {
      installCleanup();
      return noop;
    }
    iframe = mountRelayIframe();
    return cleanup;
  } catch (error) {
    cleanup();
    throw error;
  }
}

/** Turn off the bridge: remove the relay iframe and abort tool registration. */
export function disableWebMcpBridge(): void {
  if (activeCleanup) {
    const cleanup = activeCleanup;
    activeCleanup = null;
    cleanup();
  }
  removeRelayIframes(scope().document);
  activeMode = null;
}

/**
 * Restore the bridge on page load only when the person opted in. When the
 * flag is off (the default) this makes no requests, injects no script and
 * mounts no iframe.
 */
export async function restoreWebMcpIfOptedIn(
  options: EnableWebMcpOptions = {},
): Promise<boolean> {
  if (!readWebMcpOptIn()) return false;
  if (detectWebMcpMode() === 'file-blocked') return false;
  try {
    await enableWebMcpBridge(options);
    return true;
  } catch {
    return false;
  }
}
