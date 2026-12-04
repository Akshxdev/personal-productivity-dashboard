import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DayRequestError,
  createBlock,
  fetchDay,
  parseDayPayload,
  patchBlock,
  startSession,
  stopSession,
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
  sessions: [],
  openSession: null,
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

const running: DayPayload = {
  ...payload,
  sessions: [
    {
      id: 'session-1',
      blockId: 'block-1',
      day: '2026-12-04',
      startedAt: '2026-12-04T20:00:00.000Z',
      stoppedAt: null,
      minutes: null,
    },
  ],
  openSession: {
    id: 'session-1',
    blockId: 'block-1',
    day: '2026-12-04',
    startedAt: '2026-12-04T20:00:00.000Z',
    title: 'Late session',
  },
};

describe('parseDayPayload', () => {
  it('reads the sessions and the open session', () => {
    expect(parseDayPayload(running)).toEqual(running);
  });

  it('reads a snapshot written before sessions existed', () => {
    const older: Record<string, unknown> = { ...payload };
    delete older.sessions;
    delete older.openSession;

    expect(parseDayPayload(older)).toMatchObject({ sessions: [], openSession: null });
  });

  it('drops a session row it cannot read instead of hiding the day', () => {
    const parsed = parseDayPayload({
      ...payload,
      sessions: [{ id: 'broken' }],
      openSession: { blockId: 42 },
    });

    expect(parsed).toMatchObject({ sessions: [], openSession: null });
    expect(parsed?.blocks).toHaveLength(1);
  });
});

describe('startSession', () => {
  it('posts to the block start path and returns the derived day', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(running));
    vi.stubGlobal('fetch', fetchMock);

    await expect(startSession('block-1')).resolves.toEqual(running);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4317/api/blocks/block-1/start');
    expect(init.method).toBe('POST');
    expect(init.cache).toBe('no-store');
  });

  it('carries the refusal of a second session', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        response({ error: 'session_running', detail: 'That block is already running.' }, 409),
      ),
    );

    await expect(startSession('block-1')).rejects.toMatchObject({
      name: 'DayRequestError',
      status: 409,
      detail: 'That block is already running.',
    });
  });
});

describe('stopSession', () => {
  const stopped: DayPayload = {
    ...payload,
    sessions: [
      {
        id: 'session-1',
        blockId: 'block-1',
        day: '2026-12-04',
        startedAt: '2026-12-04T20:00:00.000Z',
        stoppedAt: '2026-12-04T20:25:00.000Z',
        minutes: 25,
      },
    ],
    openSession: null,
  };

  it('posts to the block stop path and returns the derived day', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(stopped));
    vi.stubGlobal('fetch', fetchMock);

    await expect(stopSession('block-1')).resolves.toEqual(stopped);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4317/api/blocks/block-1/stop');
    expect(init.method).toBe('POST');
  });

  it('rejects when the service cannot be reached', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));

    await expect(stopSession('block-1')).rejects.toThrow('Failed to fetch');
  });
});

describe('a day whose open session cannot be read', () => {
  it('marks the payload instead of pretending nothing is running', () => {
    const parsed = parseDayPayload({ ...payload, openSession: { blockId: 42 } });

    expect(parsed).toMatchObject({ openSession: null, openSessionInvalid: true });
    expect(parsed?.blocks).toHaveLength(1);
  });

  it('does not mark a day that plainly has nothing running', () => {
    expect(parseDayPayload({ ...payload, openSession: null })?.openSessionInvalid).toBeUndefined();
    expect(parseDayPayload(payload)?.openSessionInvalid).toBeUndefined();
  });

  it('survives the trip through stopSession', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(response({ ...payload, openSession: { startedAt: 7 } })),
    );

    await expect(stopSession('block-1')).resolves.toMatchObject({
      openSession: null,
      openSessionInvalid: true,
    });
  });
});

describe('stopSession after the 05:00 rollover', () => {
  const yesterday: DayPayload = {
    ...payload,
    date: '2026-12-04',
    sessions: [
      {
        id: 'session-1',
        blockId: 'block-1',
        day: '2026-12-04',
        startedAt: '2026-12-05T04:30:00.000Z',
        stoppedAt: '2026-12-05T05:10:00.000Z',
        minutes: 40,
      },
    ],
    openSession: null,
    stats: { plannedMinutes: 120, workedMinutes: 40 },
  };

  it('answers for the day the session began, not the day it stopped', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(yesterday)));

    // The page shows 2026-12-05; the answer is 2026-12-04. Parsing must keep
    // that date so the caller can tell the two apart and merge.
    const answer = await stopSession('block-1');
    expect(answer.date).toBe('2026-12-04');
    expect(answer.sessions[0]).toMatchObject({ day: '2026-12-04', minutes: 40 });
    expect(answer.openSession).toBeNull();
  });
});
