import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DayRequestError,
  createBlock,
  fetchDay,
  patchBlock,
  type DayPayload,
} from './api';

const payload: DayPayload = {
  date: '2026-12-04',
  dayStart: '2026-12-04T05:00:00.000Z',
  dayEnd: '2026-12-05T05:00:00.000Z',
  blocks: [
    {
      id: 'block-1',
      taskId: null,
      day: '2026-12-04',
      startMin: 1080,
      endMin: 1200,
      title: 'Late session',
      conflict: false,
    },
  ],
  stats: { plannedMinutes: 120, workedMinutes: 0 },
  generatedAt: '2026-12-04T20:00:00.000Z',
};

function response(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('fetchDay', () => {
  it('returns the parsed payload when the service answers', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(payload));
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchDay('2026-12-04')).resolves.toEqual(payload);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4317/api/day/2026-12-04');
    expect(init.method).toBe('GET');
    expect(init.cache).toBe('no-store');
  });

  it('rejects when the service cannot be reached', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));

    await expect(fetchDay('2026-12-04')).rejects.toThrow('Failed to fetch');
  });

  it('rejects a non-200 response and carries its status', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(response({ error: 'internal_error' }, 500)),
    );

    await expect(fetchDay('2026-12-04')).rejects.toMatchObject({
      name: 'DayRequestError',
      status: 500,
    });
    await expect(fetchDay('2026-12-04')).rejects.toBeInstanceOf(DayRequestError);
  });

  it('aborts a request that outlives the timeout', async () => {
    const fetchMock = vi.fn((_input: unknown, init?: RequestInit) => {
      return new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) {
          reject(new Error('fetchDay did not pass a signal'));
          return;
        }
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchDay('2026-12-04', { timeoutMs: 10 })).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('createBlock', () => {
  const created = {
    id: 'block-2',
    taskId: null,
    day: '2026-12-04',
    startMin: 540,
    endMin: 570,
    title: 'Write the ticket',
    conflict: false,
  };

  it('posts the block and returns the projection', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(created, 201));
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      createBlock({
        day: '2026-12-04',
        startMin: 540,
        endMin: 570,
        title: 'Write the ticket',
      }),
    ).resolves.toEqual(created);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4317/api/blocks');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({
      day: '2026-12-04',
      startMin: 540,
      endMin: 570,
      title: 'Write the ticket',
    });
  });

  it('carries the status and detail of a rejected write', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        response({ error: 'invalid_range', detail: 'startMin must be earlier than endMin.' }, 400),
      ),
    );

    await expect(
      createBlock({ day: '2026-12-04', startMin: 600, endMin: 540, title: 'x' }),
    ).rejects.toMatchObject({
      name: 'DayRequestError',
      status: 400,
      detail: 'startMin must be earlier than endMin.',
    });
  });
});

describe('patchBlock', () => {
  const moved = {
    id: 'block-1',
    taskId: null,
    day: '2026-12-04',
    startMin: 555,
    endMin: 615,
    title: 'Late session',
    conflict: false,
  };

  it('patches the block and returns the projection', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(moved));
    vi.stubGlobal('fetch', fetchMock);

    await expect(patchBlock('block-1', { startMin: 555, endMin: 615 })).resolves.toEqual(
      moved,
    );

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4317/api/blocks/block-1');
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(String(init.body))).toEqual({ startMin: 555, endMin: 615 });
  });

  it('rejects when the service cannot be reached', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));

    await expect(patchBlock('block-1', { title: 'x' })).rejects.toThrow('Failed to fetch');
  });
});
