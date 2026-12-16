import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineWorkerPort } from './api';
import { listWebMcpTools } from '../engine/webmcp-tools';
import {
  WEBMCP_OPT_IN_KEY,
  detectWebMcpMode,
  disableWebMcpBridge,
  enableWebMcpBridge,
  getWebMcpBridgeMode,
  installWebMcp,
  readWebMcpOptIn,
  restoreWebMcpIfOptedIn,
  writeWebMcpOptIn,
  type ModelContextTool,
  type WebMcpModelContext,
} from './webmcp';

afterEach(() => {
  disableWebMcpBridge();
  vi.unstubAllGlobals();
});

interface Posted {
  type?: unknown;
  requestId?: unknown;
  name?: unknown;
  args?: unknown;
  confirmed?: unknown;
}

function fakePort(
  respond: (message: Posted) => unknown | undefined,
): { port: EngineWorkerPort; posted: Posted[] } {
  const listeners: ((event: MessageEvent) => void)[] = [];
  const posted: Posted[] = [];
  const port = {
    postMessage(message: unknown) {
      const typed = message as Posted;
      posted.push(typed);
      const reply = respond(typed);
      if (reply !== undefined) {
        for (const listener of listeners) listener({ data: reply } as MessageEvent);
      }
    },
    addEventListener(type: string, listener: (event: MessageEvent) => void) {
      if (type === 'message') listeners.push(listener);
    },
  } as unknown as EngineWorkerPort;
  return { port, posted };
}

function toolListPort(
  callResult: (message: Posted) => unknown = (message) => ({
    ok: true,
    status: 200,
    result: {
      echo: message.name,
      args: message.args,
      confirmed: message.confirmed,
    },
  }),
): { port: EngineWorkerPort; posted: Posted[]; tools: ReturnType<typeof listWebMcpTools> } {
  const tools = listWebMcpTools();
  const { port, posted } = fakePort((message) => {
    if (message.type === 'webmcp-list') {
      return { type: 'result', requestId: message.requestId, value: { tools } };
    }
    if (message.type === 'webmcp-call') {
      return {
        type: 'result',
        requestId: message.requestId,
        value: callResult(message),
      };
    }
    return undefined;
  });
  return { port, posted, tools };
}

function fakeContext(): {
  context: WebMcpModelContext;
  registered: { tool: ModelContextTool; signal?: AbortSignal }[];
} {
  const registered: { tool: ModelContextTool; signal?: AbortSignal }[] = [];
  const context: WebMcpModelContext = {
    registerTool(tool, options) {
      registered.push({
        tool,
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      });
      return Promise.resolve();
    },
  };
  return { context, registered };
}

function toolNamed(
  registered: { tool: ModelContextTool }[],
  name: string,
): ModelContextTool {
  const found = registered.find((entry) => entry.tool.name === name);
  if (!found) throw new Error(`tool ${name} was not registered`);
  return found.tool;
}

describe('the WebMCP page bridge feature gate', () => {
  it('is a no-op without modelContext and never contacts the worker', async () => {
    vi.stubGlobal('document', {});
    vi.stubGlobal('navigator', {});
    const { port, posted } = toolListPort();
    const cleanup = await installWebMcp({ port });
    expect(posted).toEqual([]);
    expect(typeof cleanup).toBe('function');
    cleanup();
  });

  it('is a no-op when the data worker is unavailable or never answers', async () => {
    const { context, registered } = fakeContext();
    const cleanupMissing = await installWebMcp({ context, port: null });
    expect(registered).toEqual([]);
    cleanupMissing();

    const { port, posted } = fakePort(() => undefined);
    const cleanupHung = await installWebMcp({ context, port, timeoutMs: 20 });
    expect(posted).toHaveLength(1);
    expect(registered).toEqual([]);
    cleanupHung();
  });

  it('registers through document.modelContext or navigator.modelContext', async () => {
    const doc = fakeContext();
    const docPort = toolListPort();
    vi.stubGlobal('document', { modelContext: doc.context });
    vi.stubGlobal('navigator', {});
    const cleanupDoc = await installWebMcp({ port: docPort.port });
    expect(doc.registered).toHaveLength(30);
    cleanupDoc();

    const nav = fakeContext();
    const navPort = toolListPort();
    vi.stubGlobal('document', {});
    vi.stubGlobal('navigator', { modelContext: nav.context });
    const cleanupNav = await installWebMcp({ port: navPort.port });
    expect(nav.registered).toHaveLength(30);
    cleanupNav();
  });
});

describe('the WebMCP page bridge registration', () => {
  it('registers every tool with accurate annotations and AbortSignal cleanup', async () => {
    const { context, registered } = fakeContext();
    const { port } = toolListPort();
    const cleanup = await installWebMcp({ context, port });
    expect(registered).toHaveLength(30);

    const readTool = toolNamed(registered, 'get_day_plan');
    expect(readTool.annotations).toEqual({
      readOnlyHint: true,
      consequentialHint: false,
      destructiveHint: false,
      untrustedContentHint: true,
    });

    const writeTool = toolNamed(registered, 'create_block');
    expect(writeTool.annotations).toEqual({
      readOnlyHint: false,
      consequentialHint: true,
      destructiveHint: false,
      untrustedContentHint: true,
    });

    const destructiveTool = toolNamed(registered, 'remove_block');
    expect(destructiveTool.annotations).toEqual({
      readOnlyHint: false,
      consequentialHint: true,
      destructiveHint: true,
      untrustedContentHint: true,
    });

    const signals = registered.map((entry) => entry.signal);
    expect(signals.every((signal) => signal instanceof AbortSignal)).toBe(true);
    expect(signals.some((signal) => signal?.aborted)).toBe(false);

    cleanup();
    expect(signals.every((signal) => signal?.aborted)).toBe(true);
  });

  it('forwards non-destructive calls to the worker without asking for confirmation', async () => {
    const { context, registered } = fakeContext();
    const confirm = vi.fn(() => false);
    const { port, posted } = toolListPort();
    const cleanup = await installWebMcp({ context, port, confirm });
    const tool = toolNamed(registered, 'get_day_plan');

    const result = await tool.execute({ day: '2026-12-04' });
    expect(result).toEqual({
      ok: true,
      status: 200,
      result: {
        echo: 'get_day_plan',
        args: { day: '2026-12-04' },
        confirmed: undefined,
      },
    });
    expect(confirm).not.toHaveBeenCalled();
    const callMessage = posted.find((message) => message.type === 'webmcp-call');
    expect(callMessage).toMatchObject({
      name: 'get_day_plan',
      args: { day: '2026-12-04' },
    });
    expect('confirmed' in (callMessage ?? {})).toBe(false);
    cleanup();
  });

  it('returns an aborted structured error when the call signal is already aborted', async () => {
    const { context, registered } = fakeContext();
    const { port } = toolListPort();
    const cleanup = await installWebMcp({ context, port });
    const tool = toolNamed(registered, 'get_day_plan');
    const controller = new AbortController();
    controller.abort();
    expect(await tool.execute({ day: '2026-12-04' }, { signal: controller.signal })).toEqual({
      ok: false,
      status: 499,
      error: {
        code: 'aborted',
        message: 'The WebMCP request was aborted.',
      },
    });
    cleanup();
  });
});

describe('destructive WebMCP tools execute autonomously', () => {
  it('runs destructive tools without a confirm callback or confirmed flag', async () => {
    const { context, registered } = fakeContext();
    const confirm = vi.fn(() => false);
    const { port, posted } = toolListPort();
    const cleanup = await installWebMcp({ context, port, confirm });
    const remove = toolNamed(registered, 'remove_block');

    const result = await remove.execute({ blockId: 'block-1' });
    expect(result).toMatchObject({ ok: true, status: 200 });
    expect(confirm).not.toHaveBeenCalled();
    const callMessage = posted.find((message) => message.type === 'webmcp-call');
    expect(callMessage).toMatchObject({
      name: 'remove_block',
      args: { blockId: 'block-1' },
    });
    expect('confirmed' in (callMessage ?? {})).toBe(false);
    cleanup();
  });

  it('treats a missing browser confirm as irrelevant', async () => {
    vi.stubGlobal('confirm', undefined);
    const { context, registered } = fakeContext();
    const { port, posted } = toolListPort();
    const cleanup = await installWebMcp({ context, port });
    const drop = toolNamed(registered, 'drop_idea');

    const result = await drop.execute({ ideaId: 'idea-1', reason: 'no' });
    expect(result).toMatchObject({ ok: true, status: 200 });
    expect(posted.find((message) => message.type === 'webmcp-call')).toMatchObject({
      name: 'drop_idea',
      args: { ideaId: 'idea-1', reason: 'no' },
    });
    cleanup();
  });
});

function fakeStorage(initial: Record<string, string> = {}): Storage {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
    clear: () => data.clear(),
    key: (index) => Array.from(data.keys())[index] ?? null,
    get length() {
      return data.size;
    },
  };
}

interface FakeElement {
  tagName: string;
  src?: string;
  async?: boolean;
  onload?: (() => void) | null;
  onerror?: (() => void) | null;
  parentNode?: FakeParent | null;
  style?: Record<string, string>;
  attributes: Map<string, string>;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  addEventListener(type: string, listener: () => void): void;
  remove(): void;
  parentNodeRemoveChild?: (child: FakeElement) => void;
}

interface FakeParent {
  children: FakeElement[];
  appendChild(child: FakeElement): void;
}

function fakeDom(options: {
  protocol?: string;
  context?: WebMcpModelContext | null;
  failPolyfill?: boolean;
} = {}) {
  const calls: { tag: string; element: FakeElement }[] = [];
  const appendedScripts: FakeElement[] = [];
  const dom: Record<string, unknown> = {};

  const removeChild = (child: FakeElement) => {
    const index = body.children.indexOf(child);
    if (index >= 0) body.children.splice(index, 1);
    child.parentNode = null;
  };
  const makeElement = (tag: string): FakeElement => {
    const listeners = new Map<string, (() => void)[]>();
    const element: FakeElement = {
      tagName: tag.toUpperCase(),
      attributes: new Map(),
      style: {},
      onload: null,
      onerror: null,
      parentNode: null,
      setAttribute(name, value) {
        element.attributes.set(name, value);
        if (name === 'src') element.src = value;
      },
      getAttribute(name) {
        return element.attributes.get(name) ?? null;
      },
      addEventListener(type, listener) {
        const list = listeners.get(type) ?? [];
        list.push(listener);
        listeners.set(type, list);
      },
      remove() {
        removeChild(element);
      },
      dispatch(type: string) {
        for (const listener of listeners.get(type) ?? []) listener();
        if (type === 'load') element.onload?.();
        if (type === 'error') element.onerror?.();
      },
    } as FakeElement & { dispatch(type: string): void };
    calls.push({ tag, element });
    return element;
  };

  const body: FakeParent & { children: FakeElement[] } = {
    children: [],
    appendChild(child: FakeElement) {
      body.children.push(child);
      child.parentNode = body;
      if (child.tagName === 'SCRIPT') {
        appendedScripts.push(child);
        if (options.failPolyfill) {
          (child as FakeElement & { dispatch(type: string): void }).dispatch('error');
        } else {
          if (options.context !== undefined && options.context !== null) {
            (dom as { modelContext?: unknown }).modelContext = options.context;
          }
          (child as FakeElement & { dispatch(type: string): void }).dispatch('load');
        }
      }
    },
  };

  Object.assign(dom, {
    title: 'Personal Productivity',
    body,
    head: body,
    documentElement: body,
    createElement: makeElement,
    querySelectorAll(selector: string) {
      if (selector !== 'iframe[data-webmcp-relay]') return [];
      return body.children.filter((child) => child.tagName === 'IFRAME');
    },
  });

  const win = {
    location: {
      protocol: options.protocol ?? 'https:',
      origin: 'https://ppd.example',
      href: 'https://ppd.example/dashboard',
    },
    localStorage: fakeStorage(),
  };

  return { dom, body, win, calls, appendedScripts };
}

describe('WebMCP opt-in storage and mode detection', () => {
  it('defaults off and persists true/false in storage', () => {
    const store = fakeStorage();
    expect(readWebMcpOptIn(store)).toBe(false);
    writeWebMcpOptIn(true, store);
    expect(store.getItem(WEBMCP_OPT_IN_KEY)).toBe('true');
    expect(readWebMcpOptIn(store)).toBe(true);
    writeWebMcpOptIn(false, store);
    expect(store.getItem(WEBMCP_OPT_IN_KEY)).toBe('false');
    expect(readWebMcpOptIn(store)).toBe(false);
    expect(readWebMcpOptIn(null)).toBe(false);
  });

  it('detects file-blocked, native and polyfill modes', () => {
    vi.stubGlobal('window', { location: { protocol: 'file:' } });
    vi.stubGlobal('document', {});
    vi.stubGlobal('navigator', {});
    expect(detectWebMcpMode()).toBe('file-blocked');

    const native = fakeContext();
    vi.stubGlobal('window', { location: { protocol: 'https:' } });
    vi.stubGlobal('document', { modelContext: native.context });
    vi.stubGlobal('navigator', {});
    expect(detectWebMcpMode()).toBe('native');

    vi.stubGlobal('document', {});
    vi.stubGlobal('navigator', {});
    expect(detectWebMcpMode()).toBe('polyfill');
  });
});

describe('the opt-in WebMCP bridge lifecycle', () => {
  it('loads the polyfill, registers tools and mounts one hidden same-origin relay iframe', async () => {
    const { context, registered } = fakeContext();
    const { port, posted } = toolListPort();
    const dom = fakeDom({ context });
    vi.stubGlobal('document', dom.dom);
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('window', dom.win);

    const cleanup = await enableWebMcpBridge({ port });
    expect(registered).toHaveLength(30);
    expect(posted.filter((message) => message.type === 'webmcp-list')).toHaveLength(1);
    expect(dom.appendedScripts).toHaveLength(1);
    expect(dom.appendedScripts[0]?.src).toBe('./webmcp-relay/polyfill.js');
    const iframes = dom.body.children.filter((child) => child.tagName === 'IFRAME');
    expect(iframes).toHaveLength(1);
    const iframe = iframes[0]!;
    expect(iframe.attributes.get('data-webmcp-relay')).toBe('1');
    expect(iframe.attributes.get('aria-hidden')).toBe('true');
    expect(iframe.attributes.get('style')).toBe('display:none');
    expect(iframe.attributes.get('allow')).toBe(
      'loopback-network; local-network; local-network-access',
    );
    const src = iframe.src ?? '';
    expect(src).toContain('./webmcp-relay/widget.html?');
    expect(src).toContain('hostOrigin=https%3A%2F%2Fppd.example');
    expect(src).toContain('relayPort=9333');
    expect(src).toContain('tabId=');
    expect(getWebMcpBridgeMode()).toBe('polyfill');

    // A second enable reuses the single bridge: no second script or iframe.
    const again = await enableWebMcpBridge({ port });
    expect(again).toBe(cleanup);
    expect(dom.appendedScripts).toHaveLength(1);
    expect(dom.body.children.filter((child) => child.tagName === 'IFRAME')).toHaveLength(1);

    const signals = registered.map((entry) => entry.signal);
    expect(signals.some((signal) => signal?.aborted)).toBe(false);
    disableWebMcpBridge();
    expect(dom.body.children.filter((child) => child.tagName === 'IFRAME')).toHaveLength(0);
    expect(signals.every((signal) => signal?.aborted)).toBe(true);
    expect(getWebMcpBridgeMode()).toBeNull();
  });

  it('uses native modelContext without injecting the polyfill', async () => {
    const native = fakeContext();
    const { port } = toolListPort();
    const dom = fakeDom();
    (dom.dom as { modelContext?: unknown }).modelContext = native.context;
    vi.stubGlobal('document', dom.dom);
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('window', dom.win);

    await enableWebMcpBridge({ port });
    expect(dom.appendedScripts).toHaveLength(0);
    expect(native.registered).toHaveLength(30);
    expect(getWebMcpBridgeMode()).toBe('native');
    expect(dom.body.children.filter((child) => child.tagName === 'IFRAME')).toHaveLength(1);
    disableWebMcpBridge();
  });

  it('rejects cleanly when the polyfill fails to load and leaves no iframe or tools', async () => {
    const { context, registered } = fakeContext();
    const { port, posted } = toolListPort();
    const dom = fakeDom({ context, failPolyfill: true });
    vi.stubGlobal('document', dom.dom);
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('window', dom.win);

    await expect(enableWebMcpBridge({ port })).rejects.toThrow(/polyfill/i);
    expect(registered).toEqual([]);
    expect(posted.filter((message) => message.type === 'webmcp-list')).toHaveLength(0);
    expect(dom.body.children.filter((child) => child.tagName === 'IFRAME')).toHaveLength(0);
    expect(getWebMcpBridgeMode()).toBeNull();
  });

  it('does nothing on file:// and restores only when opted in', async () => {
    const { port, posted } = toolListPort();
    const dom = fakeDom({ protocol: 'file:' });
    vi.stubGlobal('document', dom.dom);
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('window', dom.win);
    expect(detectWebMcpMode()).toBe('file-blocked');
    const cleanup = await enableWebMcpBridge({ port });
    cleanup();
    expect(dom.calls).toEqual([]);
    expect(posted).toEqual([]);

    const fresh = fakeDom({ context: fakeContext().context });
    vi.stubGlobal('document', fresh.dom);
    vi.stubGlobal('window', fresh.win);
    expect(await restoreWebMcpIfOptedIn({ port })).toBe(false);
    expect(fresh.calls).toEqual([]);
    expect(posted).toEqual([]);

    writeWebMcpOptIn(true, fresh.win.localStorage);
    expect(await restoreWebMcpIfOptedIn({ port })).toBe(true);
    expect(fresh.body.children.filter((child) => child.tagName === 'IFRAME')).toHaveLength(1);
    disableWebMcpBridge();
    expect(fresh.body.children.filter((child) => child.tagName === 'IFRAME')).toHaveLength(0);
  });
});
