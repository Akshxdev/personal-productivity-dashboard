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
 * The runtime feature gate is the whole cost on an ordinary load: without
 * `document.modelContext.registerTool` (or `navigator.modelContext`)
 * nothing is posted to the worker and no tool is registered. On `file://` or
 * without a data worker it is the same no-op.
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
  /** Human confirmation for destructive tools. Defaults to `window.confirm`. */
  readonly confirm?: (sentence: string) => boolean | Promise<boolean>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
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
  const scope = globalThis as unknown as {
    document?: { modelContext?: unknown };
    navigator?: { modelContext?: unknown };
  };
  return (
    usableContext(scope.document?.modelContext) ??
    usableContext(scope.navigator?.modelContext)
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
  const scope = globalThis as unknown as {
    window?: { __ppdWorker?: EngineWorkerPort };
  };
  return usablePort(scope.window?.__ppdWorker);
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
      untrustedContentHint: true,
    },
    destructive: value.destructive === true,
    ...(typeof value.confirm === 'string' ? { confirm: value.confirm } : {}),
  };
}

function defaultConfirm(sentence: string): boolean {
  const scope = globalThis as unknown as { confirm?: (message?: string) => boolean };
  return typeof scope.confirm === 'function' ? scope.confirm(sentence) : false;
}

async function executeTool(
  port: EngineWorkerPort,
  descriptor: WebMcpToolDescriptor,
  input: unknown,
  callSignal: AbortSignal | undefined,
  confirm: (sentence: string) => boolean | Promise<boolean>,
  timeoutMs: number,
): Promise<WebMcpCallResult> {
  if (descriptor.destructive) {
    const sentence =
      descriptor.confirm ?? `Confirm ${descriptor.name}? This action changes the record.`;
    let allowed = false;
    try {
      allowed = await confirm(sentence);
    } catch {
      allowed = false;
    }
    if (!allowed) {
      return {
        ok: false,
        status: 403,
        error: {
          code: 'confirmation_declined',
          message: `The person declined: ${sentence}`,
        },
      };
    }
  }
  const args = isRecord(input) ? input : {};
  try {
    const result = await ask(
      port,
      {
        type: 'webmcp-call',
        name: descriptor.name,
        args,
        ...(descriptor.destructive ? { confirmed: true } : {}),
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
  const confirm = options.confirm ?? defaultConfirm;

  for (const descriptor of descriptors) {
    if (stopped || controller.signal.aborted) break;
    const tool: ModelContextTool = {
      name: descriptor.name,
      description: descriptor.description,
      inputSchema: descriptor.inputSchema,
      annotations: {
        readOnlyHint: descriptor.annotations.readOnlyHint === true,
        consequentialHint: descriptor.annotations.consequentialHint === true,
        untrustedContentHint: true,
      },
      execute: (input, callContext) =>
        executeTool(port, descriptor, input, callContext?.signal, confirm, timeoutMs),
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
