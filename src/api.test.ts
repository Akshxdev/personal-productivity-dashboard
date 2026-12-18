import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DayRequestError,
  LOG_WORKER_TIMEOUT_MS,
  REQUEST_TIMEOUT_MS,
  annotateEvent,
  createBlock,
  createIdea,
  createNote,
  deleteNoteById,
  duplicateBlock,
  exportArchive,
  exportState,
  exportEvents,
  fetchDay,
  fetchDayLog,
  fetchDayNotes,
  fetchBacklog,
  fetchIdeas,
  fetchMonth,
  fetchNote,
  fetchNoteById,
  fetchNotes,
  fetchHabits,
  parseDayLogPayload,
  parseDayPayload,
  parseHabitsPayload,
  parseIdeasPayload,
  parseLogEntry,
  parseNotePayload,
  patchBlock,
  patchIdea,
  importArchive,
  importState,
  interruptBlock,
  pickIdea,
  removeBlock,
  restoreBlock,
  saveBacklogNote,
  saveNote,
  saveNoteById,
  setDayOff,
  setNoteCheck,
  startSession,
  toggleNoteCheck,
  stopSession,
  wipeAll,
  type BacklogItem,
  type DayLogPayload,
  type DayPayload,
  type Idea,
} from './api';

const payload: DayPayload = {
  date: '2026-12-04',
  dayStart: '2026-12-04T00:00:00.000Z',
  dayEnd: '2026-12-05T00:00:00.000Z',
  blocks: [
    {
      id: 'block-1',
      taskId: null,
      ideaId: null,
      day: '2026-12-04',
      startMin: 1080,
      endMin: 1200,
      title: 'Late session',
      conflict: false,
      plannedMinutes: 120,
      workedMinutes: 0,
      coverage: 0,
      outcome: 'missed',
    },
  ],
  sessions: [],
  openSession: null,
  markedOff: false,
  sealed: false,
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

const backlogItem: BacklogItem = {
  id: 'backlog-1',
  blockId: 'block-1',
  cause: 'missed',
  note: 'why it slipped',
  status: 'open',
  day: '2026-12-04',
  startMin: 540,
  endMin: 600,
  title: 'Deep work',
  enteredAt: '2026-12-04T10:00:00.000Z',
  updatedAt: '2026-12-04T10:05:00.000Z',
  resolvedAt: null,
  rescheduledBlockId: null,
  rescheduledDay: null,
  late: false,
  dropReason: null,
};

describe('saveBacklogNote', () => {
  it('carries keepalive when the closing tab flushes the note', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(backlogItem));
    vi.stubGlobal('fetch', fetchMock);

    await saveBacklogNote('backlog-1', 'why it slipped', { keepalive: true });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4317/api/backlog/backlog-1');
    expect(init.method).toBe('PATCH');
    expect(init.keepalive).toBe(true);
  });

  it('leaves keepalive off an ordinary save', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(backlogItem));
    vi.stubGlobal('fetch', fetchMock);

    await saveBacklogNote('backlog-1', 'why it slipped');

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.keepalive).toBeUndefined();
  });
});

describe('interruptBlock', () => {
  it('posts to the block interrupt route and returns the item it answers', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response({ item: backlogItem }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(interruptBlock('block-1')).resolves.toEqual(backlogItem);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4317/api/blocks/block-1/interrupt');
    expect(init.method).toBe('POST');
  });

  it('keeps the service detail on a refusal', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(response({ error: 'conflict', detail: 'Already in the backlog.' }, 409)),
    );

    await expect(interruptBlock('block-1')).rejects.toMatchObject({
      name: 'DayRequestError',
      status: 409,
      detail: 'Already in the backlog.',
    });
  });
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

describe('the HTTP fallback on a public HTTPS origin', () => {
  it('fails closed without calling the local service when no worker is available', async () => {
    vi.stubGlobal('window', {
      location: { protocol: 'https:', hostname: 'example.pages.dev' },
    });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchDay('2026-12-04')).rejects.toMatchObject({
      name: 'DayRequestError',
      status: null,
      detail: 'Local data worker unavailable',
      message: 'Offline: local data worker is unavailable on this HTTPS origin.',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('blocks the direct export fallback on a public HTTPS origin too', async () => {
    vi.stubGlobal('window', {
      location: { protocol: 'https:', hostname: 'example.pages.dev' },
    });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(exportState()).rejects.toMatchObject({
      name: 'DayRequestError',
      status: null,
      detail: 'Local data worker unavailable',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('still allows the local service from http://localhost:5173', async () => {
    vi.stubGlobal('window', {
      location: { protocol: 'http:', hostname: 'localhost' },
    });
    const fetchMock = vi.fn().mockResolvedValue(response(payload));
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchDay('2026-12-04')).resolves.toEqual(payload);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('still allows the local service from file://', async () => {
    vi.stubGlobal('window', {
      location: { protocol: 'file:', hostname: '' },
    });
    const fetchMock = vi.fn().mockResolvedValue(response(payload));
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchDay('2026-12-04')).resolves.toEqual(payload);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps HTTPS loopback hostnames on the HTTP fallback', async () => {
    vi.stubGlobal('window', {
      location: { protocol: 'https:', hostname: 'localhost' },
    });
    const fetchMock = vi.fn().mockResolvedValue(response(payload));
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchDay('2026-12-04')).resolves.toEqual(payload);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('createBlock', () => {
  const created = {
    id: 'block-2',
    taskId: null,
    ideaId: null,
    day: '2026-12-04',
    startMin: 540,
    endMin: 570,
    title: 'Write the ticket',
    conflict: false,
    plannedMinutes: 30,
    workedMinutes: 0,
    coverage: 0,
    outcome: 'missed' as const,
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
    ideaId: null,
    day: '2026-12-04',
    startMin: 555,
    endMin: 615,
    title: 'Late session',
    conflict: false,
    plannedMinutes: 60,
    workedMinutes: 0,
    coverage: 0,
    outcome: 'missed' as const,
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

describe('block actions: remove, restore, duplicate', () => {
  const removed = {
    id: 'block-1',
    taskId: null,
    ideaId: null,
    day: '2026-12-04',
    startMin: 540,
    endMin: 600,
    title: 'Deep work',
    conflict: false,
    plannedMinutes: 60,
    workedMinutes: 0,
    coverage: 0,
    outcome: 'missed' as const,
  };

  it('removes with DELETE and returns the removed snapshot', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(removed));
    vi.stubGlobal('fetch', fetchMock);

    await expect(removeBlock('block-1')).resolves.toEqual(removed);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4317/api/blocks/block-1');
    expect(init.method).toBe('DELETE');
  });

  it('carries the running refusal with its reason', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        response(
          {
            error: 'block_running',
            detail: 'This block is running. Stop its session before it can be removed.',
          },
          409,
        ),
      ),
    );

    await expect(removeBlock('block-1')).rejects.toMatchObject({
      name: 'DayRequestError',
      status: 409,
      detail: 'This block is running. Stop its session before it can be removed.',
    });
  });

  it('restores with POST to the restore path', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(removed));
    vi.stubGlobal('fetch', fetchMock);

    await expect(restoreBlock('block-1')).resolves.toEqual(removed);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4317/api/blocks/block-1/restore');
    expect(init.method).toBe('POST');
  });

  it('duplicates with POST to the duplicate path and returns the copy', async () => {
    const copy = { ...removed, id: 'block-2' };
    const fetchMock = vi.fn().mockResolvedValue(response(copy, 201));
    vi.stubGlobal('fetch', fetchMock);

    await expect(duplicateBlock('block-1')).resolves.toEqual(copy);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4317/api/blocks/block-1/duplicate');
    expect(init.method).toBe('POST');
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

  it('keeps coverage unknown for a snapshot written before coverage existed', () => {
    const parsed = parseDayPayload({
      ...payload,
      blocks: [
        {
          id: 'old-block',
          taskId: null,
          day: '2026-12-04',
          startMin: 540,
          endMin: 600,
          title: 'Old row',
          conflict: false,
        },
      ],
    });

    // Geometry is still readable; the band is unknown, not "missed", until a
    // read from the service answers.
    expect(parsed?.blocks[0]).toMatchObject({
      plannedMinutes: 60,
      workedMinutes: 0,
      coverage: null,
      outcome: null,
    });
  });

  it('reads a sealed day and treats an older snapshot as unsealed', () => {
    expect(parseDayPayload({ ...payload, sealed: true })?.sealed).toBe(true);

    const older: Record<string, unknown> = { ...payload };
    delete older.sealed;
    expect(parseDayPayload(older)?.sealed).toBe(false);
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

describe('stopSession after the midnight rollover', () => {
  const yesterday: DayPayload = {
    ...payload,
    date: '2026-12-04',
    sessions: [
      {
        id: 'session-1',
        blockId: 'block-1',
        day: '2026-12-04',
        startedAt: '2026-12-04T23:30:00.000Z',
        stoppedAt: '2026-12-05T00:10:00.000Z',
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

const idea: Idea = {
  id: 'idea-1',
  title: 'A standing idea',
  body: 'Not scheduled.',
  status: 'open',
  actionTaken: '',
  qOrder: 0,
  tags: [],
  dropReason: null,
  createdAt: '2026-12-04T10:00:00.000Z',
  updatedAt: '2026-12-04T10:00:00.000Z',
  droppedAt: null,
  picks: [],
};

const pickedBlock = {
  id: 'block-9',
  taskId: null,
  ideaId: idea.id,
  day: '2026-12-04',
  startMin: 240,
  endMin: 270,
  title: idea.title,
  conflict: false,
  plannedMinutes: 30,
  workedMinutes: 0,
  coverage: 0,
  outcome: 'missed' as const,
};

describe('parseIdeasPayload', () => {
  it('reads an empty list, which is a valid read', () => {
    expect(
      parseIdeasPayload({ ideas: [], generatedAt: '2026-12-04T20:00:00.000Z' }),
    ).toEqual({ ideas: [], generatedAt: '2026-12-04T20:00:00.000Z' });
  });

  it('refuses a status outside the allowed set', () => {
    expect(
      parseIdeasPayload({
        ideas: [{ ...idea, status: 'archived' }],
        generatedAt: '2026-12-04T20:00:00.000Z',
      }),
    ).toBeNull();
  });

  it('refuses a malformed pick', () => {
    expect(
      parseIdeasPayload({
        ideas: [{ ...idea, picks: [{ blockId: 'block-9' }] }],
        generatedAt: '2026-12-04T20:00:00.000Z',
      }),
    ).toBeNull();
  });

  it('defaults the picks of a payload written before picks existed', () => {
    const { picks: _picks, ...withoutPicks } = idea;
    expect(
      parseIdeasPayload({
        ideas: [withoutPicks],
        generatedAt: '2026-12-04T20:00:00.000Z',
      }),
    ).toMatchObject({ ideas: [{ id: idea.id, picks: [] }] });
  });
});

describe('fetchIdeas', () => {
  it('reads the list and returns the parsed payload', async () => {
    const payload = { ideas: [idea], generatedAt: '2026-12-04T20:00:00.000Z' };
    const fetchMock = vi.fn().mockResolvedValue(response(payload));
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchIdeas()).resolves.toEqual(payload);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4317/api/ideas');
    expect(init.method).toBe('GET');
    expect(init.cache).toBe('no-store');
  });

  it('rejects a malformed payload instead of rendering it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        response({
          ideas: [{ ...idea, status: 'archived' }],
          generatedAt: '2026-12-04T20:00:00.000Z',
        }),
      ),
    );

    await expect(fetchIdeas()).rejects.toMatchObject({
      name: 'DayRequestError',
      message: 'Service answered with a malformed ideas payload',
    });
  });

  it('rejects when the service is down', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    await expect(fetchIdeas()).rejects.toThrow('Failed to fetch');
  });
});

describe('createIdea', () => {
  it('posts the title and body and returns the idea', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(idea, 201));
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      createIdea({ title: idea.title, body: idea.body }),
    ).resolves.toEqual(idea);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4317/api/ideas');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({
      title: idea.title,
      body: idea.body,
    });
  });

  it('carries the service detail of a refused idea', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        response({ error: 'invalid_title', detail: 'title must be 1..200 characters after trim.' }, 400),
      ),
    );

    await expect(createIdea({ title: '   ' })).rejects.toMatchObject({
      name: 'DayRequestError',
      status: 400,
      detail: 'title must be 1..200 characters after trim.',
    });
  });
});

describe('patchIdea', () => {
  it('patches the idea and returns the projection', async () => {
    const done = { ...idea, status: 'done' as const, actionTaken: 'Sent it.' };
    const fetchMock = vi.fn().mockResolvedValue(response(done));
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      patchIdea('idea-1', { status: 'done', actionTaken: 'Sent it.' }),
    ).resolves.toEqual(done);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4317/api/ideas/idea-1');
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(String(init.body))).toEqual({
      status: 'done',
      actionTaken: 'Sent it.',
    });
  });

  it('rejects when the service cannot be reached', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    await expect(patchIdea('idea-1', { title: 'x' })).rejects.toThrow('Failed to fetch');
  });
});

describe('pickIdea', () => {
  it('posts the day and returns the idea and the candidate block', async () => {
    const pickedIdea = {
      ...idea,
      picks: [{ blockId: pickedBlock.id, day: '2026-12-04', startMin: 240, endMin: 270 }],
    };
    const fetchMock = vi.fn().mockResolvedValue(
      response({ idea: pickedIdea, block: pickedBlock }, 201),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(pickIdea('idea-1', { day: '2026-12-04' })).resolves.toEqual({
      idea: pickedIdea,
      block: pickedBlock,
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4317/api/ideas/idea-1/pick');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ day: '2026-12-04' });
  });

  it('carries the detail of a day with no free slot', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        response(
          { error: 'no_slot', detail: 'No free 30-minute slot from 09:00. Move a block, then pick again.' },
          409,
        ),
      ),
    );

    await expect(pickIdea('idea-1', { day: '2026-12-04' })).rejects.toMatchObject({
      name: 'DayRequestError',
      status: 409,
      detail: 'No free 30-minute slot from 09:00. Move a block, then pick again.',
    });
  });

  it('rejects a pick result whose block is malformed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(response({ idea, block: { id: 'block-9' } }, 201)),
    );

    await expect(pickIdea('idea-1', { day: '2026-12-04' })).rejects.toMatchObject({
      name: 'DayRequestError',
      message: 'Service answered with a malformed pick result',
    });
  });
});

describe('parseDayPayload with a block from before idea ids', () => {
  it('reads the block as not picked from an idea', () => {
    const parsed = parseDayPayload({
      ...payload,
      blocks: [
        {
          id: 'from-before-idea-ids',
          taskId: null,
          day: '2026-12-04',
          startMin: 240,
          endMin: 270,
          title: 'Older block',
          conflict: false,
        },
      ],
    });

    expect(parsed?.blocks[0]?.ideaId).toBeNull();
  });
});

describe('a service answer that is not JSON', () => {
  function brokenResponse() {
    return {
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token');
      },
    };
  }

  it('is a bad answer for the ideas read, not offline', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(brokenResponse()));

    await expect(fetchIdeas()).rejects.toMatchObject({
      name: 'DayRequestError',
      status: null,
      message: 'Service answered with a malformed ideas payload',
    });
  });

  it('is a bad answer for an idea write, not offline', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(brokenResponse()));

    await expect(createIdea({ title: 'x' })).rejects.toMatchObject({
      name: 'DayRequestError',
      status: null,
      message: 'Service answered with a malformed idea',
    });
  });
});

const note = {
  date: '2026-12-04',
  markdown: '# Day\n- [ ] ship it',
  checks: { 'abc-0': true },
  updatedAt: '2026-12-04T20:00:00.000Z',
  saved: true,
};

describe('parseNotePayload', () => {
  it('reads a saved note', () => {
    expect(parseNotePayload(note)).toEqual(note);
  });

  it('reads a date that was never written', () => {
    expect(
      parseNotePayload({
        date: '2026-12-04',
        markdown: '',
        checks: {},
        updatedAt: null,
        saved: false,
      }),
    ).toEqual({
      date: '2026-12-04',
      markdown: '',
      checks: {},
      updatedAt: null,
      saved: false,
    });
  });

  it('drops tick state that is not a true value', () => {
    expect(
      parseNotePayload({
        ...note,
        checks: { 'abc-0': true, 'abc-1': false, 'abc-2': 'yes', 'abc-3': 1 },
      })?.checks,
    ).toEqual({ 'abc-0': true });
  });

  it('rejects a payload that is not a note', () => {
    expect(parseNotePayload(null)).toBeNull();
    expect(parseNotePayload({ ...note, markdown: 42 })).toBeNull();
    expect(parseNotePayload({ ...note, saved: 'yes' })).toBeNull();
    expect(parseNotePayload({ ...note, updatedAt: 7 })).toBeNull();
  });
});

describe('note requests', () => {
  it('reads a date with no note without treating it as an error', async () => {
    const missing = { date: '2026-12-04', markdown: '', checks: {}, updatedAt: null, saved: false };
    const fetchMock = vi.fn().mockResolvedValue(response(missing));
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchNote('2026-12-04')).resolves.toEqual(missing);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4317/api/notes/2026-12-04');
    expect(init.method).toBe('GET');
    expect(init.body).toBeUndefined();
  });

  it('saves markdown with a PUT and returns the note', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(note));
    vi.stubGlobal('fetch', fetchMock);

    await expect(saveNote('2026-12-04', note.markdown)).resolves.toEqual(note);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4317/api/notes/2026-12-04');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(String(init.body))).toEqual({ markdown: note.markdown });
  });

  it('stores a tick against the note, not the text', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(note));
    vi.stubGlobal('fetch', fetchMock);

    await expect(setNoteCheck('2026-12-04', 'abc-0', true)).resolves.toEqual(note);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4317/api/notes/2026-12-04/checks');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ key: 'abc-0', checked: true });
  });

  it('carries the status of a refused tick', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(response({ error: 'not_found', detail: 'No note.' }, 404)),
    );

    await expect(setNoteCheck('2026-12-04', 'abc-0', true)).rejects.toMatchObject({
      name: 'DayRequestError',
      status: 404,
      detail: 'No note.',
    });
  });

  it('rejects a malformed note answer', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({ date: '2026-12-04' })));

    await expect(fetchNote('2026-12-04')).rejects.toThrow('malformed note');
  });
});

const listedNote = {
  id: 'note-1',
  date: '2026-12-04',
  title: 'Day note',
  markdown: '# Day',
  createdAt: '2026-12-04T19:00:00.000Z',
  updatedAt: '2026-12-04T20:00:00.000Z',
};

const noteItem = {
  ...note,
  id: 'note-1',
  title: 'Day note',
  createdAt: '2026-12-04T19:00:00.000Z',
};

describe('multi-note requests', () => {
  it('lists all notes or one day', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response({ notes: [listedNote] }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchNotes()).resolves.toEqual([listedNote]);
    await expect(fetchDayNotes('2026-12-04')).resolves.toEqual([listedNote]);

    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://127.0.0.1:4317/api/notes');
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      'http://127.0.0.1:4317/api/notes?day=2026-12-04',
    );
  });

  it('creates, reads, saves, ticks and deletes by note id', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response({ note: noteItem }, 201))
      .mockResolvedValueOnce(response(noteItem))
      .mockResolvedValueOnce(response(noteItem))
      .mockResolvedValueOnce(response(noteItem))
      .mockResolvedValueOnce(response({ deleted: true, id: 'note-1' }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      createNote({ day: '2026-12-04', title: 'Day note', markdown: '# Day' }),
    ).resolves.toEqual(noteItem);
    await expect(fetchNoteById('note-1')).resolves.toEqual(noteItem);
    await expect(
      saveNoteById('note-1', '# Day', {
        title: 'Day note',
        baseUpdatedAt: noteItem.updatedAt,
      }),
    ).resolves.toEqual(noteItem);
    await expect(toggleNoteCheck('note-1', 'abc-0', true)).resolves.toEqual(noteItem);
    await expect(deleteNoteById('note-1')).resolves.toEqual({ deleted: true, id: 'note-1' });

    const calls = fetchMock.mock.calls as Array<[string, RequestInit]>;
    expect(calls[0]?.[0]).toBe('http://127.0.0.1:4317/api/notes');
    expect(calls[0]?.[1].method).toBe('POST');
    expect(JSON.parse(String(calls[0]?.[1].body))).toEqual({
      day: '2026-12-04',
      title: 'Day note',
      markdown: '# Day',
    });
    expect(calls[1]?.[0]).toBe('http://127.0.0.1:4317/api/notes/items/note-1');
    expect(calls[2]?.[1].method).toBe('PUT');
    expect(JSON.parse(String(calls[2]?.[1].body))).toEqual({
      markdown: '# Day',
      title: 'Day note',
      baseUpdatedAt: noteItem.updatedAt,
    });
    expect(calls[3]?.[0]).toBe('http://127.0.0.1:4317/api/notes/items/note-1/checks');
    expect(calls[3]?.[1].method).toBe('POST');
    expect(calls[4]?.[1].method).toBe('DELETE');
  });
});

const logPayload: DayLogPayload = {
  date: '2026-12-04',
  dayStart: '2026-12-04T00:00:00.000Z',
  dayEnd: '2026-12-05T00:00:00.000Z',
  sealed: false,
  entries: [
    {
      id: 'event-1',
      at: '2026-12-04T09:00:00.000Z',
      day: '2026-12-04',
      type: 'block_created',
      kind: 'system',
      timeLabel: '09:00',
      afterMidnight: false,
      outOfDay: false,
      sentence: 'Created "Deep work", 09:00–10:00',
      subject: { kind: 'block', label: 'Deep work' },
      annotation: null,
      target: null,
    },
    {
      id: 'event-2',
      at: '2026-12-04T09:05:00.000Z',
      day: '2026-12-04',
      type: 'event_annotated',
      kind: 'annotation',
      timeLabel: '09:05',
      afterMidnight: false,
      outOfDay: false,
      sentence: 'The hard part',
      subject: null,
      annotation: null,
      target: {
        id: 'event-1',
        timeLabel: '09:00',
        sentence: 'Created "Deep work", 09:00–10:00',
      },
    },
  ],
  generatedAt: '2026-12-04T20:00:00.000Z',
};

describe('fetchDayLog', () => {
  it('reads one day, ordered and already in sentences', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(logPayload));
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchDayLog('2026-12-04')).resolves.toEqual(logPayload);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4317/api/day/2026-12-04/log');
    expect(init.method).toBe('GET');
    expect(init.cache).toBe('no-store');
  });

  it('carries the status of a bad read', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(response({ error: 'invalid_date' }, 400)),
    );

    await expect(fetchDayLog('2026-02-30')).rejects.toMatchObject({
      name: 'DayRequestError',
      status: 400,
    });
  });

  it('rejects a malformed log answer rather than drawing half a day', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(response({ ...logPayload, entries: [{ id: 'x' }] })),
    );

    await expect(fetchDayLog('2026-12-04')).rejects.toThrow('malformed log payload');
  });

  it('gives a live worker longer than REQUEST_TIMEOUT_MS while honoring explicit timeoutMs', async () => {
    expect(LOG_WORKER_TIMEOUT_MS).toBeGreaterThan(REQUEST_TIMEOUT_MS);

    vi.useFakeTimers();
    try {
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
        const controller = new AbortController();
        setTimeout(
          () => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')),
          ms,
        );
        return controller.signal;
      });
      const silentPort = {
        postMessage: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      };
      vi.stubGlobal('window', { __ppdWorker: silentPort });

      const pending = fetchDayLog('2026-12-04');
      let settled = false;
      pending.catch(() => {
        settled = true;
      });

      // Past REQUEST_TIMEOUT_MS (800 ms), the worker call is still waiting.
      await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 100);
      expect(settled).toBe(false);

      // Explicit timeoutMs still wins for callers/tests that set one.
      const explicit = fetchDayLog('2026-12-04', { timeoutMs: 25 });
      const explicitRejection = expect(explicit).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(25);
      await explicitRejection;
      expect(timeoutSpy).toHaveBeenCalledWith(LOG_WORKER_TIMEOUT_MS);
      expect(timeoutSpy).toHaveBeenCalledWith(25);

      await vi.advanceTimersByTimeAsync(LOG_WORKER_TIMEOUT_MS);
      await expect(pending).rejects.toThrow();
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
});

describe('worker cold-start read deadlines', () => {
  function stubAbortTimeouts() {
    return vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      const controller = new AbortController();
      setTimeout(
        () => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')),
        ms,
      );
      return controller.signal;
    });
  }

  it('lets a live worker answer after REQUEST_TIMEOUT_MS without tripping offline', async () => {
    vi.useFakeTimers();
    try {
      const timeoutSpy = stubAbortTimeouts();
      const habitsPayload = {
        today: '2026-12-04',
        window: { from: '2026-12-04', to: '2026-12-04' },
        habits: [],
        days: [],
        streak: { current: 0, best: 0 },
        lastJudgedDay: null,
        generatedAt: '2026-12-04T12:00:00.000Z',
      };
      const backlogPayload = {
        items: [],
        openCount: 0,
        oldestOpenAgeDays: null,
        generatedAt: '2026-12-04T12:00:00.000Z',
      };
      const monthPayload = {
        month: '2026-12',
        days: Array.from({ length: 7 }, (_, index) => ({
          day: `2026-12-0${index + 1}`,
          markedOff: false,
          sealed: false,
          hasNote: false,
          slips: 0,
          stats: { plannedMinutes: 0, workedMinutes: 0 },
        })),
        stats: { plannedMinutes: 0, workedMinutes: 0, slips: 0, plannedDays: 0 },
        firstRecordedDay: null,
        generatedAt: '2026-12-04T12:00:00.000Z',
      };
      const expectedMonth = {
        ...monthPayload,
        days: monthPayload.days.map((day) => ({ ...day, known: true })),
        known: true,
      };

      const listeners = new Map<string, Array<(event: unknown) => void>>();
      const port = {
        postMessage(message: unknown) {
          const request = message as { requestId: string; path: string };
          const body = request.path.startsWith('/api/day/')
            ? payload
            : request.path.startsWith('/api/habits')
              ? habitsPayload
              : request.path === '/api/backlog'
                ? backlogPayload
                : request.path.startsWith('/api/month/')
                  ? monthPayload
                  : null;
          setTimeout(() => {
            for (const listener of listeners.get('message') ?? []) {
              listener({
                data: {
                  type: 'result',
                  requestId: request.requestId,
                  status: 200,
                  body,
                },
              });
            }
          }, REQUEST_TIMEOUT_MS + 100);
        },
        addEventListener(type: string, listener: (event: unknown) => void) {
          const list = listeners.get(type) ?? [];
          list.push(listener);
          listeners.set(type, list);
        },
      };
      vi.stubGlobal('window', { __ppdWorker: port });
      vi.stubGlobal('fetch', vi.fn());

      const reads = Promise.all([
        fetchDay('2026-12-04'),
        fetchHabits('2026-12-04'),
        fetchBacklog(),
        fetchMonth('2026-12-04'),
      ]);
      // A cold start slower than the old 800 ms deadline but well inside the
      // worker's read deadline must still answer, not fail as offline.
      await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 100);
      await expect(reads).resolves.toEqual([
        payload,
        habitsPayload,
        backlogPayload,
        expectedMonth,
      ]);
      expect(timeoutSpy).toHaveBeenCalledWith(LOG_WORKER_TIMEOUT_MS);
      expect(timeoutSpy).not.toHaveBeenCalledWith(REQUEST_TIMEOUT_MS);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it('still honors an explicit timeoutMs on a worker read', async () => {
    vi.useFakeTimers();
    try {
      const timeoutSpy = stubAbortTimeouts();
      const silentPort = {
        postMessage: vi.fn(),
        addEventListener: vi.fn(),
      };
      vi.stubGlobal('window', { __ppdWorker: silentPort });
      vi.stubGlobal('fetch', vi.fn());

      const pending = fetchDay('2026-12-04', { timeoutMs: 25 });
      const rejection = expect(pending).rejects.toMatchObject({ name: 'TimeoutError' });
      await vi.advanceTimersByTimeAsync(25);
      await rejection;
      expect(timeoutSpy).toHaveBeenCalledWith(25);
      expect(timeoutSpy).not.toHaveBeenCalledWith(LOG_WORKER_TIMEOUT_MS);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it('rejects a dead worker at once instead of waiting the worker deadline', async () => {
    vi.useFakeTimers();
    try {
      stubAbortTimeouts();
      const listeners = new Map<string, Array<(event: unknown) => void>>();
      const posted: unknown[] = [];
      const port = {
        postMessage(message: unknown) {
          posted.push(message);
          for (const listener of listeners.get('error') ?? []) {
            listener({ type: 'error' });
          }
        },
        addEventListener(type: string, listener: (event: unknown) => void) {
          const list = listeners.get(type) ?? [];
          list.push(listener);
          listeners.set(type, list);
        },
      };
      vi.stubGlobal('window', { __ppdWorker: port });
      vi.stubGlobal('fetch', vi.fn());

      await expect(fetchDay('2026-12-04')).rejects.toMatchObject({
        name: 'DayRequestError',
        detail: 'The data worker could not be loaded.',
      });
      await expect(fetchBacklog()).rejects.toMatchObject({
        name: 'DayRequestError',
        detail: 'The data worker could not be loaded.',
      });
      // The dead port is recorded per worker, so the second read never even
      // posts into the void, and neither waited for a timer to fire.
      expect(posted).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it('keeps REQUEST_TIMEOUT_MS on the HTTP fallback', async () => {
    vi.useFakeTimers();
    try {
      const timeoutSpy = stubAbortTimeouts();
      vi.stubGlobal('window', {});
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

      let settled = false;
      const pending = fetchDay('2026-12-04');
      pending.catch(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      const rejection = expect(pending).rejects.toMatchObject({ name: 'TimeoutError' });
      await vi.advanceTimersByTimeAsync(1);
      await rejection;
      expect(timeoutSpy).toHaveBeenCalledWith(REQUEST_TIMEOUT_MS);
      expect(timeoutSpy).not.toHaveBeenCalledWith(LOG_WORKER_TIMEOUT_MS);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
});

describe('annotateEvent', () => {
  it('posts one line and adopts the whole log the service answers with', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(logPayload, 201));
    vi.stubGlobal('fetch', fetchMock);

    await expect(annotateEvent('event-1', 'The hard part')).resolves.toEqual(logPayload);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4317/api/events/event-1/annotation');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ text: 'The hard part' });
  });

  it('names the write when the drawer retries one, so a timeout cannot duplicate it', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(logPayload, 201));
    vi.stubGlobal('fetch', fetchMock);

    await annotateEvent('event-1', 'The hard part', { annotationId: 'page-write-1' });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({
      text: 'The hard part',
      annotationId: 'page-write-1',
    });
  });

  it('carries the 404 for an event that does not exist', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(response({ error: 'not_found', detail: 'No event.' }, 404)),
    );

    await expect(annotateEvent('gone', 'hello')).rejects.toMatchObject({
      name: 'DayRequestError',
      status: 404,
      detail: 'No event.',
    });
  });
});

describe('parseDayLogPayload', () => {
  it('keeps the after-midnight and out-of-day marks', () => {
    const payload = parseDayLogPayload({
      ...logPayload,
      entries: [
        {
          ...logPayload.entries[0],
          timeLabel: '00:12',
          afterMidnight: true,
        },
      ],
    });

    expect(payload?.entries[0]).toMatchObject({
      timeLabel: '00:12',
      afterMidnight: true,
      outOfDay: false,
    });
  });

  it('keeps a sealed flag and treats an absent one as unsealed', () => {
    expect(parseDayLogPayload({ ...logPayload, sealed: true })?.sealed).toBe(true);
    expect(parseDayLogPayload({ ...logPayload, sealed: 'yes' })?.sealed).toBe(false);
  });

  it('rejects a row of an unknown kind, which the page has no glyph for', () => {
    expect(
      parseDayLogPayload({
        ...logPayload,
        entries: [{ ...logPayload.entries[0], kind: 'planned' }],
      }),
    ).toBeNull();
  });

  it('rejects a malformed annotation attached to a row', () => {
    expect(
      parseLogEntry({
        ...logPayload.entries[0],
        annotation: { id: 'event-2', text: 'missing a time' },
      }),
    ).toBeNull();
  });

  it('rejects a non-object entry', () => {
    expect(parseLogEntry('not an event')).toBeNull();
  });

  it('reads the Block or Habit a row belongs to, and tolerates a snapshot without one', () => {
    expect(parseLogEntry(logPayload.entries[0])?.subject).toEqual({
      kind: 'block',
      label: 'Deep work',
    });

    // A snapshot written before subjects existed still reads; the sentence
    // already carries the fact, so the subject is null rather than fatal.
    const legacy: Record<string, unknown> = { ...logPayload.entries[0] };
    delete legacy.subject;
    expect(parseLogEntry(legacy)?.subject).toBeNull();

    expect(
      parseLogEntry({ ...logPayload.entries[0], subject: { kind: 'idea', label: 'Ship it' } })
        ?.subject,
    ).toBeNull();
  });
});

describe('parseHabitsPayload', () => {
  const surface = {
    today: '2026-12-10',
    window: { from: '2026-12-04', to: '2026-12-10' },
    habits: [
      { id: 'h1', title: 'Read', order: 0, retiredAt: null, ticks: ['2026-12-09'] },
    ],
    days: [
      {
        day: '2026-12-09',
        scheduled: true,
        markedOff: false,
        sealed: true,
        clean: true,
        judged: true,
        misses: 0,
        ticks: { h1: true },
      },
    ],
    streak: { current: 1, best: 3 },
    lastJudgedDay: '2026-12-09',
    generatedAt: '2026-12-10T12:00:00.000Z',
  };

  it('reads a well-formed surface, including the last judged day', () => {
    expect(parseHabitsPayload(surface)).toMatchObject({
      today: '2026-12-10',
      streak: { current: 1, best: 3 },
      lastJudgedDay: '2026-12-09',
    });
  });

  it('treats an older cached surface with no judged date as unknown', () => {
    const { lastJudgedDay: _unused, ...older } = surface;
    expect(parseHabitsPayload(older)?.lastJudgedDay).toBeNull();
    expect(parseHabitsPayload({ ...surface, lastJudgedDay: 7 })).toBeNull();
  });

  it('refuses a payload that cannot name its window or its streak', () => {
    expect(parseHabitsPayload({ ...surface, window: null })).toBeNull();
    expect(parseHabitsPayload({ ...surface, streak: { current: 'x' } })).toBeNull();
    expect(parseHabitsPayload({ ...surface, today: 4 })).toBeNull();
  });

  it('drops a malformed habit rather than drawing a nameless square', () => {
    const parsed = parseHabitsPayload({
      ...surface,
      habits: [{ id: 'h1' }, ...surface.habits],
    });
    expect(parsed?.habits).toHaveLength(1);
  });

  it('drops a malformed day rather than claiming a verdict', () => {
    const parsed = parseHabitsPayload({
      ...surface,
      days: [{ day: '2026-12-08' }, ...surface.days],
    });
    expect(parsed?.days).toHaveLength(1);
  });

  it('reduces ticks to the ids that are true', () => {
    const parsed = parseHabitsPayload({
      ...surface,
      days: [{ ...surface.days[0], ticks: { h1: true, h2: false } }],
    });
    expect(parsed?.days[0]?.ticks).toEqual({ h1: true });
  });

  it('reads an empty surface as a real answer, not a failure', () => {
    const parsed = parseHabitsPayload({
      ...surface,
      habits: [],
      days: [],
      streak: { current: 0, best: 0 },
    });
    expect(parsed?.habits).toEqual([]);
    expect(parsed?.streak).toEqual({ current: 0, best: 0 });
  });
});

describe('fetchHabits', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('asks for the window ending on the requested day', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', (url: string) => {
      calls.push(url);
      return Promise.resolve(
        new Response(
          JSON.stringify({
            today: '2026-12-10',
            window: { from: '2026-12-04', to: '2026-12-10' },
            habits: [],
            days: [],
            streak: { current: 0, best: 0 },
            generatedAt: '2026-12-10T12:00:00.000Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    });

    await fetchHabits('2026-12-10');
    expect(calls[0]).toContain('/api/habits?day=2026-12-10');
  });

  it('turns a refused read into a request error with its status', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(
        new Response(JSON.stringify({ error: 'invalid_date' }), { status: 400 }),
      ),
    );

    await expect(fetchHabits('nope')).rejects.toBeInstanceOf(DayRequestError);
  });
});

describe('the worker transport', () => {
  interface FakePort {
    postMessage(message: unknown): void;
    addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  }

  function fakePort(
    reply: (request: { requestId: string; method: string; path: string; body?: unknown }) =>
      | { type: 'result'; status: number; body: unknown }
      | { type: 'error'; error: string }
      | null,
  ): {
    port: FakePort;
    posted: Array<{ requestId: string; method: string; path: string; body?: unknown }>;
    emit: (type: string, event: unknown) => void;
  } {
    const listeners = new Map<string, Array<(event: unknown) => void>>();
    const posted: Array<{
      requestId: string;
      method: string;
      path: string;
      body?: unknown;
    }> = [];
    const emit = (type: string, event: unknown): void => {
      for (const listener of listeners.get(type) ?? []) listener(event);
    };
    const port: FakePort = {
      postMessage(message: unknown) {
        const request = message as {
          requestId: string;
          method: string;
          path: string;
          body?: unknown;
        };
        posted.push(request);
        const answer = reply(request);
        if (!answer) return;
        queueMicrotask(() => {
          emit('message', { data: { ...answer, requestId: request.requestId } });
        });
      },
      addEventListener(type, listener) {
        const forType = listeners.get(type) ?? [];
        forType.push(listener as (event: unknown) => void);
        listeners.set(type, forType);
      },
    };
    return { port, posted, emit };
  }

  it('asks the worker instead of the service, with the same path and method', async () => {
    const { port, posted } = fakePort(() => ({ type: 'result', status: 200, body: payload }));
    vi.stubGlobal('window', { __ppdWorker: port });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchDay('2026-12-04')).resolves.toEqual(payload);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({
      type: 'request',
      method: 'GET',
      path: '/api/day/2026-12-04',
    });
  });

  it('sends a command body and reads the answer with its status', async () => {
    const created = {
      id: 'block-9',
      taskId: null,
      ideaId: null,
      day: '2026-12-04',
      startMin: 540,
      endMin: 570,
      title: 'Through the worker',
      conflict: false,
      plannedMinutes: 30,
      workedMinutes: 0,
      coverage: 0,
      outcome: 'missed' as const,
    };
    const { port, posted } = fakePort(() => ({ type: 'result', status: 201, body: created }));
    vi.stubGlobal('window', { __ppdWorker: port });
    vi.stubGlobal('fetch', vi.fn());

    await expect(
      createBlock({ day: '2026-12-04', startMin: 540, endMin: 570, title: 'Through the worker' }),
    ).resolves.toEqual(created);
    expect(posted[0]).toMatchObject({
      method: 'POST',
      path: '/api/blocks',
      body: { day: '2026-12-04', startMin: 540, endMin: 570, title: 'Through the worker' },
    });
  });

  it('keeps a refusal a DayRequestError with its status and detail', async () => {
    const { port } = fakePort(() => ({
      type: 'result',
      status: 409,
      body: { error: 'session_running', detail: 'Another block is already running.' },
    }));
    vi.stubGlobal('window', { __ppdWorker: port });
    vi.stubGlobal('fetch', vi.fn());

    await expect(startSession('block-9')).rejects.toMatchObject({
      name: 'DayRequestError',
      status: 409,
      detail: 'Another block is already running.',
    });
  });

  it('fails a request the worker cannot answer, and times out like fetch', async () => {
    const failed = fakePort(() => ({ type: 'error', error: 'IndexedDB is not available' }));
    vi.stubGlobal('window', { __ppdWorker: failed.port });
    vi.stubGlobal('fetch', vi.fn());
    await expect(dayRequest(failed.port)).rejects.toMatchObject({
      name: 'DayRequestError',
    });

    const silent = fakePort(() => null);
    vi.stubGlobal('window', { __ppdWorker: silent.port });
    await expect(fetchDay('2026-12-04', { timeoutMs: 10 })).rejects.toMatchObject({
      name: 'TimeoutError',
    });
  });

  async function dayRequest(port: FakePort) {
    vi.stubGlobal('window', { __ppdWorker: port });
    return fetchDay('2026-12-04', { timeoutMs: 50 });
  }

  it('fails every waiting call when the worker fails to load', async () => {
    const { port, emit } = fakePort(() => null);
    vi.stubGlobal('window', { __ppdWorker: port });
    vi.stubGlobal('fetch', vi.fn());

    const first = dayRequest(port);
    const second = dayRequest(port);
    emit('error', { type: 'error', message: 'the module could not be fetched' });

    await expect(first).rejects.toMatchObject({
      name: 'DayRequestError',
      detail: 'The data worker could not be loaded.',
    });
    await expect(second).rejects.toMatchObject({ name: 'DayRequestError' });
  });

  it('fails every waiting call when the worker sends a message it cannot read', async () => {
    const { port, emit } = fakePort(() => null);
    vi.stubGlobal('window', { __ppdWorker: port });
    vi.stubGlobal('fetch', vi.fn());

    const waiting = dayRequest(port);
    emit('messageerror', { type: 'messageerror' });

    await expect(waiting).rejects.toMatchObject({
      name: 'DayRequestError',
      detail: 'The data worker sent a message this page cannot read.',
    });
  });

  it('fails every waiting call on the worker fatal notice, which names no request', async () => {
    const { port, emit } = fakePort(() => null);
    vi.stubGlobal('window', { __ppdWorker: port });
    vi.stubGlobal('fetch', vi.fn());

    const waiting = dayRequest(port);
    emit('message', { data: { type: 'fatal', error: 'IndexedDB is not available' } });

    await expect(waiting).rejects.toMatchObject({
      name: 'DayRequestError',
      detail: 'IndexedDB is not available',
    });
  });

  it('gives a read a deadline and a write none, so a late commit is not a failed write', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      const { port } = fakePort((request) =>
        request.path.startsWith('/api/day')
          ? { type: 'result', status: 200, body: payload }
          : request.path === '/api/export'
            ? { type: 'result', status: 200, body: new Uint8Array([1, 2, 3]) }
            : request.path === '/api/import'
              ? { type: 'result', status: 200, body: { imported: 1, lastSeq: 1 } }
              : { type: 'result', status: 200, body: { wiped: true, lastSeq: 0 } },
      );
      vi.stubGlobal('window', { __ppdWorker: port });
      vi.stubGlobal('fetch', vi.fn());

      await wipeAll();
      await importState(new Uint8Array([1, 2, 3]));
      expect(timeout).not.toHaveBeenCalled();

      await fetchDay('2026-12-04');
      expect(timeout).toHaveBeenCalledWith(LOG_WORKER_TIMEOUT_MS);
    } finally {
      timeout.mockRestore();
    }
  });

  it('still lets the caller abort a write', async () => {
    const { port } = fakePort(() => null);
    vi.stubGlobal('window', { __ppdWorker: port });
    vi.stubGlobal('fetch', vi.fn());

    const controller = new AbortController();
    const waiting = createBlock(
      { day: '2026-12-04', startMin: 540, endMin: 570, title: 'Abandoned' },
      { signal: controller.signal },
    );
    controller.abort(new Error('the drawer closed'));

    await expect(waiting).rejects.toMatchObject({ message: 'the drawer closed' });
  });
});

/**
 * The archive over the worker: one `.zip` built from a single `/api/snapshot`
 * answer, and an import that is proved before a byte is sent and then sends
 * both halves of the archive. The endpoints are the router's `/api/snapshot`,
 * `/api/import` and `/api/wipe`.
 */
describe('the archive over the worker transport', () => {
  const MAGIC = new Uint8Array([
    0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33,
    0x00,
  ]);

  function stateBytes(): Uint8Array {
    const bytes = new Uint8Array(MAGIC.length + 8);
    bytes.set(MAGIC);
    return bytes;
  }

  const rows = [
    {
      seq: 1,
      id: '018f0000-0000-7000-8000-000000000001',
      ts: '2026-12-04T09:00:00.000Z',
      kind: 'block.created',
      payload: '{"dayKey":"2026-12-04"}',
      schema: 1,
    },
  ];

  function port() {
    const listeners = new Map<string, Array<(event: unknown) => void>>();
    const posted: Array<{ path: string; method: string; body?: unknown }> = [];
    const worker = {
      postMessage(message: unknown) {
        const request = message as {
          requestId: string;
          method: string;
          path: string;
          body?: unknown;
        };
        posted.push({ path: request.path, method: request.method, body: request.body });
        const answer =
          request.path === '/api/events'
            ? { type: 'result', status: 200, body: { events: rows, count: rows.length, lastSeq: 1 } }
            : request.path === '/api/snapshot'
              ? {
                  type: 'result',
                  status: 200,
                  body: { events: rows, count: rows.length, lastSeq: 1, bytes: stateBytes() },
                }
              : request.path === '/api/export'
                ? { type: 'result', status: 200, body: stateBytes() }
                : request.method === 'POST' && request.path === '/api/import'
                  ? { type: 'result', status: 200, body: { imported: 1, lastSeq: 1 } }
                  : request.path === '/api/wipe'
                    ? { type: 'result', status: 200, body: { wiped: true, lastSeq: 0 } }
                    : { type: 'result', status: 404, body: { error: 'not_found' } };
        queueMicrotask(() => {
          for (const listener of listeners.get('message') ?? []) {
            listener({ data: { ...answer, requestId: request.requestId } });
          }
        });
      },
      addEventListener(type: string, listener: (event: MessageEvent) => void) {
        const forType = listeners.get(type) ?? [];
        forType.push(listener as (event: unknown) => void);
        listeners.set(type, forType);
      },
    };
    return { worker, posted };
  }

  it('builds one archive from one serialized snapshot', async () => {
    const { worker, posted } = port();
    vi.stubGlobal('window', { __ppdWorker: worker });
    vi.stubGlobal('fetch', vi.fn());

    const blob = await exportArchive();
    expect(blob.type).toBe('application/zip');
    expect(blob.size).toBeGreaterThan(0);
    // One request: events and checkpoint bytes cannot come from two moments.
    expect(posted.map((entry) => entry.path)).toEqual(['/api/snapshot']);

    const { readArchive } = await import('./storage/archive');
    const archive = await readArchive(new Uint8Array(await blob.arrayBuffer()));
    expect(archive.manifest.eventCount).toBe(1);
    expect(archive.events).toEqual(rows);
  });

  it('refuses a truncated archive before it sends anything to be imported', async () => {
    const { worker, posted } = port();
    vi.stubGlobal('window', { __ppdWorker: worker });
    vi.stubGlobal('fetch', vi.fn());

    const full = (await exportArchive()).arrayBuffer();
    const cut = new Uint8Array(await full).subarray(0, 40);
    posted.length = 0;

    await expect(importArchive(cut)).rejects.toThrow(/truncated|too short/i);
    expect(posted).toEqual([]);
  });

  it('imports a verified archive by sending both halves of it', async () => {
    const { worker, posted } = port();
    vi.stubGlobal('window', { __ppdWorker: worker });
    vi.stubGlobal('fetch', vi.fn());

    const bytes = new Uint8Array(await (await exportArchive()).arrayBuffer());
    posted.length = 0;

    await expect(importArchive(bytes)).resolves.toEqual({ imported: 1, lastSeq: 1 });
    expect(posted).toHaveLength(1);
    expect(posted[0]!.path).toBe('/api/import');
    expect(posted[0]!.method).toBe('POST');
    const sent = posted[0]!.body as { events: Uint8Array; state: Uint8Array };
    // The log and the checkpoint travel together: the worker proves they agree
    // before it replaces anything.
    expect(sent.events).toBeInstanceOf(Uint8Array);
    expect(sent.state).toBeInstanceOf(Uint8Array);
    expect([...sent.state.subarray(0, 16)]).toEqual([...MAGIC]);
    const jsonl = new TextDecoder().decode(sent.events);
    expect(JSON.parse(jsonl.trim())).toMatchObject({ seq: 1, kind: 'block.created' });
  });

  it('refuses a log row the journal would not accept', async () => {
    const listeners: Array<(event: MessageEvent) => void> = [];
    const worker = {
      postMessage(message: unknown) {
        const request = message as { requestId: string; path: string };
        const body =
          request.path === '/api/events'
            ? { events: [{ ...rows[0], schema: 0 }], count: 1, lastSeq: 1 }
            : { error: 'not_found' };
        queueMicrotask(() => {
          for (const listener of listeners) {
            listener({
              data: { type: 'result', requestId: request.requestId, status: 200, body },
            } as MessageEvent);
          }
        });
      },
      addEventListener(_type: string, listener: (event: MessageEvent) => void) {
        listeners.push(listener);
      },
    };
    vi.stubGlobal('window', { __ppdWorker: worker });
    vi.stubGlobal('fetch', vi.fn());

    // The page proves a row with the same rule the journal uses, not a second
    // field check that accepts a schema the engine would refuse.
    await expect(exportEvents()).rejects.toThrow(/malformed event log/);
  });

  it('gives an archive import no read deadline, so a slow commit is not reported as an abort', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      const { worker } = port();
      vi.stubGlobal('window', { __ppdWorker: worker });
      vi.stubGlobal('fetch', vi.fn());

      const bytes = new Uint8Array(await (await exportArchive()).arrayBuffer());
      timeout.mockClear();

      await expect(importArchive(bytes)).resolves.toEqual({ imported: 1, lastSeq: 1 });
      // A write gets no 800 ms deadline (signalFor 'write', as importState and
      // wipeAll already do): the commit can land long after a read would have
      // given up, and an abort in that window used to reach the panel as
      // "Nothing was replaced." for a record that had been replaced.
      expect(timeout).not.toHaveBeenCalled();
    } finally {
      timeout.mockRestore();
    }
  });

  it('refuses an archive import with no data worker instead of fetching a route the service does not have', async () => {
    const { worker } = port();
    vi.stubGlobal('window', { __ppdWorker: worker });
    vi.stubGlobal('fetch', vi.fn());
    const bytes = new Uint8Array(await (await exportArchive()).arrayBuffer());

    vi.stubGlobal('window', {});
    const fetchMock = vi.fn(async () => response({ imported: 1, lastSeq: 1 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(importArchive(bytes)).rejects.toMatchObject({
      name: 'DayRequestError',
      message: expect.stringMatching(/data worker/),
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('wipes through the worker and reports the empty seq', async () => {
    const { worker, posted } = port();
    vi.stubGlobal('window', { __ppdWorker: worker });
    vi.stubGlobal('fetch', vi.fn());

    await expect(wipeAll()).resolves.toEqual({ lastSeq: 0 });
    expect(posted).toEqual([{ path: '/api/wipe', method: 'POST', body: undefined }]);
  });
});

/**
 * The two halves of the archive on their own: the checkpoint bytes out and the
 * checkpoint bytes back in. The archive tests above cover the zip around them;
 * these cover the transport, whose failure modes are "answered with something
 * that is not bytes" and "refused, and said why".
 */
describe('exportState and importState', () => {
  interface PageWorker {
    postMessage(message: unknown): void;
    addEventListener(type: string, listener: (event: unknown) => void): void;
  }

  function pagePort(
    answer: (request: { method: string; path: string; body?: unknown }) =>
      | { type: 'result'; status: number; body: unknown }
      | { type: 'error'; error: string },
  ): { worker: PageWorker; posted: Array<{ method: string; path: string; body?: unknown }> } {
    const listeners = new Map<string, Array<(event: unknown) => void>>();
    const posted: Array<{ method: string; path: string; body?: unknown }> = [];
    const worker: PageWorker = {
      postMessage(message: unknown) {
        const request = message as { requestId: string; method: string; path: string; body?: unknown };
        posted.push({ method: request.method, path: request.path, body: request.body });
        const reply = answer(request);
        queueMicrotask(() => {
          for (const listener of listeners.get('message') ?? []) {
            listener({ data: { ...reply, requestId: request.requestId } });
          }
        });
      },
      addEventListener(type, listener) {
        const forType = listeners.get(type) ?? [];
        forType.push(listener);
        listeners.set(type, forType);
      },
    };
    return { worker, posted };
  }

  it('exports the worker checkpoint as bytes', async () => {
    const bytes = new Uint8Array([0x53, 0x51, 0x4c, 0x69, 0x74, 0x65]);
    const { worker, posted } = pagePort(() => ({ type: 'result', status: 200, body: bytes }));
    vi.stubGlobal('window', { __ppdWorker: worker });
    vi.stubGlobal('fetch', vi.fn());

    await expect(exportState()).resolves.toEqual(bytes);
    expect(posted).toEqual([{ method: 'GET', path: '/api/export', body: undefined }]);
  });

  it('refuses a worker export that is not bytes', async () => {
    const { worker } = pagePort(() => ({ type: 'result', status: 200, body: { bytes: [] } }));
    vi.stubGlobal('window', { __ppdWorker: worker });
    vi.stubGlobal('fetch', vi.fn());

    await expect(exportState()).rejects.toMatchObject({
      name: 'DayRequestError',
      message: 'The data worker answered with a malformed export',
    });
  });

  it('exports over HTTP when there is no worker', async () => {
    const bytes = new Uint8Array([0x53, 0x51, 0x4c, 0x69, 0x74, 0x65]);
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => bytes.buffer,
    }));
    vi.stubGlobal('window', {});
    vi.stubGlobal('fetch', fetchMock);

    await expect(exportState()).resolves.toEqual(bytes);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:4317/api/export',
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('imports through the worker and reports what was committed', async () => {
    const { worker, posted } = pagePort(() => ({
      type: 'result',
      status: 200,
      body: { imported: 2, lastSeq: 2 },
    }));
    vi.stubGlobal('window', { __ppdWorker: worker });
    vi.stubGlobal('fetch', vi.fn());

    const bytes = new Uint8Array([1, 2, 3]);
    await expect(importState(bytes)).resolves.toEqual({ imported: 2, lastSeq: 2 });
    expect(posted).toHaveLength(1);
    expect(posted[0]!.path).toBe('/api/import');
    expect(posted[0]!.method).toBe('POST');
    expect(posted[0]!.body).toEqual(bytes);
  });

  it('carries the refusal of an import this build cannot replay', async () => {
    const { worker } = pagePort(() => ({
      type: 'result',
      status: 400,
      body: { error: 'invalid_import', detail: 'Event x cannot be replayed.' },
    }));
    vi.stubGlobal('window', { __ppdWorker: worker });
    vi.stubGlobal('fetch', vi.fn());

    await expect(importState(new Uint8Array([9]))).rejects.toMatchObject({
      name: 'DayRequestError',
      status: 400,
      detail: 'Event x cannot be replayed.',
    });
  });

  it('refuses a malformed import result instead of reporting zero rows', async () => {
    const { worker } = pagePort(() => ({
      type: 'result',
      status: 200,
      body: { imported: 'lots' },
    }));
    vi.stubGlobal('window', { __ppdWorker: worker });
    vi.stubGlobal('fetch', vi.fn());

    await expect(importState(new Uint8Array([1]))).rejects.toMatchObject({
      name: 'DayRequestError',
      message: 'Service answered with a malformed import result',
    });
  });

  it('refuses an import with no data worker instead of fetching a route the service does not have', async () => {
    // service/server.mjs has no /api/import route (fallthrough 404), so the
    // old HTTP fallback could only ever fail — after the caller was told it
    // was importing. With no worker there is nothing to import into, and the
    // refusal must say so without touching the network.
    const fetchMock = vi.fn(async () => response({ imported: 1, lastSeq: 1 }));
    vi.stubGlobal('window', {});
    vi.stubGlobal('fetch', fetchMock);

    const bytes = new Uint8Array([1, 2, 3]);
    await expect(importState(bytes)).rejects.toMatchObject({
      name: 'DayRequestError',
      message: expect.stringMatching(/data worker/),
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('saveBacklogNote keepalive', () => {
  const backlogItem = {
    id: 'backlog-1',
    blockId: 'block-1',
    cause: 'missed',
    note: 'typed while closing',
    status: 'open',
    day: '2026-12-08',
    startMin: 540,
    endMin: 600,
    title: 'Deep work',
    enteredAt: '2026-12-08T10:00:00.000Z',
    updatedAt: '2026-12-08T10:00:00.000Z',
    resolvedAt: null,
    rescheduledBlockId: null,
    rescheduledDay: null,
    late: false,
    dropReason: null,
  };

  it('passes keepalive to the fetch when the caller asks for it', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(backlogItem));
    vi.stubGlobal('fetch', fetchMock);

    await saveBacklogNote('backlog-1', 'typed while closing', { keepalive: true });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.keepalive).toBe(true);
    expect(init.method).toBe('PATCH');
  });
});

describe('parseDayPayload interrupted block flag (#56)', () => {
  it('preserves interrupted: true and leaves normal blocks unchanged', () => {
    const parsed = parseDayPayload({
      ...payload,
      blocks: [
        payload.blocks[0],
        { ...payload.blocks[0], id: 'block-2', interrupted: true },
        { ...payload.blocks[0], id: 'block-3', urgent: true },
      ],
    });
    expect(parsed?.blocks[0]?.interrupted).toBeUndefined();
    expect(parsed?.blocks[0]?.urgent).toBeUndefined();
    expect(parsed?.blocks[1]?.interrupted).toBe(true);
    expect(parsed?.blocks[1]?.urgent).toBeUndefined();
    expect(parsed?.blocks[2]?.urgent).toBe(true);
  });
});

describe('setDayOff', () => {
  it('posts the toggle and returns the day payload with movedToBacklog', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      response({
        ...payload,
        blocks: [],
        markedOff: true,
        movedToBacklog: 2,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await setDayOff('2026-12-04', {
      off: true,
      movePlannedToBacklog: true,
    });

    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:4317/api/day/2026-12-04/off',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ off: true, movePlannedToBacklog: true }),
      }),
    );
    expect(result).toMatchObject({ markedOff: true, movedToBacklog: 2, blocks: [] });
  });

  it('surfaces day_has_blocks with blockCount and code on the refusal', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        response(
          {
            error: 'day_has_blocks',
            detail: '2026-12-04 has 3 planned blocks.',
            blockCount: 3,
          },
          409,
        ),
      ),
    );

    await expect(setDayOff('2026-12-04', { off: true })).rejects.toMatchObject({
      name: 'DayRequestError',
      status: 409,
      code: 'day_has_blocks',
      blockCount: 3,
      detail: '2026-12-04 has 3 planned blocks.',
    });
  });
});
