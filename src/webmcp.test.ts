import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineWorkerPort } from './api';
import { listWebMcpTools } from '../engine/webmcp-tools';
import {
  installWebMcp,
  type ModelContextTool,
  type WebMcpModelContext,
} from './webmcp';

afterEach(() => {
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
      untrustedContentHint: true,
    });

    const writeTool = toolNamed(registered, 'create_block');
    expect(writeTool.annotations).toEqual({
      readOnlyHint: false,
      consequentialHint: true,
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

describe('the WebMCP page bridge confirmation gate', () => {
  it('blocks destructive tools when the person declines and sends confirmed only after approval', async () => {
    const { context, registered } = fakeContext();
    const { port, posted } = toolListPort();
    const confirm = vi
      .fn<(sentence: string) => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const cleanup = await installWebMcp({ context, port, confirm });
    const remove = toolNamed(registered, 'remove_block');

    const declined = await remove.execute({ blockId: 'block-1' });
    expect(declined).toMatchObject({
      ok: false,
      status: 403,
      error: { code: 'confirmation_declined' },
    });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(typeof confirm.mock.calls[0]?.[0]).toBe('string');
    expect(posted.some((message) => message.type === 'webmcp-call')).toBe(false);

    const approved = await remove.execute({ blockId: 'block-1' });
    expect(approved).toMatchObject({ ok: true, status: 200 });
    expect(confirm).toHaveBeenCalledTimes(2);
    const callMessage = posted.find((message) => message.type === 'webmcp-call');
    expect(callMessage).toMatchObject({
      name: 'remove_block',
      args: { blockId: 'block-1' },
      confirmed: true,
    });
    cleanup();
  });

  it('never confirms silently when no confirm callback or browser confirm exists', async () => {
    vi.stubGlobal('confirm', undefined);
    const { context, registered } = fakeContext();
    const { port, posted } = toolListPort();
    const cleanup = await installWebMcp({ context, port });
    const drop = toolNamed(registered, 'drop_idea');

    const result = await drop.execute({ ideaId: 'idea-1', reason: 'no' });
    expect(result).toMatchObject({
      ok: false,
      status: 403,
      error: { code: 'confirmation_declined' },
    });
    expect(posted.some((message) => message.type === 'webmcp-call')).toBe(false);
    cleanup();
  });

  it('uses the browser default confirm callback when present', async () => {
    const browserConfirm = vi.fn((sentence: string) => sentence.length > 0);
    vi.stubGlobal('confirm', browserConfirm);
    const { context, registered } = fakeContext();
    const { port, posted } = toolListPort();
    const cleanup = await installWebMcp({ context, port });
    const retire = toolNamed(registered, 'retire_habit');

    const result = await retire.execute({ habitId: 'habit-1' });
    expect(result).toMatchObject({ ok: true, status: 200 });
    expect(browserConfirm).toHaveBeenCalledTimes(1);
    expect(browserConfirm.mock.calls[0]?.[0]).toContain('Retire this habit');
    expect(posted.find((message) => message.type === 'webmcp-call')).toMatchObject({
      name: 'retire_habit',
      confirmed: true,
    });
    cleanup();
  });
});
