import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  BacklogPayload,
  DayLogPayload,
  DayPayload,
  HabitsPayload,
  IdeasPayload,
} from './api';
import {
  BACKLOG_SNAPSHOT_KEY,
  HABITS_SNAPSHOT_KEY,
  IDEAS_SNAPSHOT_KEY,
  LOG_SNAPSHOT_KEY,
  SNAPSHOT_KEY,
  readBacklogSnapshot,
  readHabitsSnapshot,
  readIdeasSnapshot,
  readLogSnapshot,
  readSnapshot,
  writeBacklogSnapshot,
  writeHabitsSnapshot,
  writeIdeasSnapshot,
  writeLogSnapshot,
  writeSnapshot,
} from './cache';

const payload: DayPayload = {
  date: '2026-12-04',
  dayStart: '2026-12-04T05:00:00.000Z',
  dayEnd: '2026-12-05T05:00:00.000Z',
  blocks: [],
  sessions: [],
  openSession: null,
  sealed: false,
  stats: { plannedMinutes: 0, workedMinutes: 0 },
  generatedAt: '2026-12-04T20:00:00.000Z',
};

/** A Map-backed localStorage that behaves like the browser's. */
function fakeStorage(overrides: Partial<Storage> = {}) {
  const data = new Map<string, string>();
  const storage: Storage = {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
    clear: () => {
      data.clear();
    },
    key: (index) => Array.from(data.keys())[index] ?? null,
    get length() {
      return data.size;
    },
    ...overrides,
  };
  return { storage, data };
}

function mount(storage: Storage) {
  vi.stubGlobal('window', { localStorage: storage });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('readSnapshot', () => {
  it('returns null when no snapshot has been written', () => {
    mount(fakeStorage().storage);
    expect(readSnapshot()).toBeNull();
  });

  it('round-trips a snapshot written to storage', () => {
    const { storage } = fakeStorage();
    mount(storage);

    expect(writeSnapshot(payload)).toBe(true);
    expect(readSnapshot()).toEqual({ payload, fetchedAt: expect.any(String) });
  });

  it('keeps a null outcome, which is a real service answer', () => {
    const { storage } = fakeStorage();
    mount(storage);

    const running: DayPayload = {
      ...payload,
      blocks: [
        {
          id: 'running-block',
          taskId: null,
          ideaId: null,
          day: '2026-12-04',
          startMin: 540,
          endMin: 600,
          title: 'Working now',
          conflict: false,
          plannedMinutes: 60,
          workedMinutes: 0,
          coverage: 0,
          outcome: null,
        },
      ],
      stats: { plannedMinutes: 60, workedMinutes: 0 },
    };

    expect(writeSnapshot(running)).toBe(true);
    expect(readSnapshot()?.payload.blocks[0]).toMatchObject({
      coverage: 0,
      outcome: null,
    });
  });

  it('returns null for corrupt JSON instead of throwing', () => {
    const { storage, data } = fakeStorage();
    data.set(SNAPSHOT_KEY, '{not json');
    mount(storage);

    expect(readSnapshot()).toBeNull();
  });
});

describe('writeSnapshot', () => {
  it('returns false when storage refuses the write', () => {
    const { storage } = fakeStorage({
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    });
    mount(storage);

    expect(writeSnapshot(payload)).toBe(false);
  });
});

const ideasPayload: IdeasPayload = {
  ideas: [
    {
      id: 'idea-1',
      title: 'A standing idea',
      body: 'Not scheduled.',
      status: 'open',
      actionTaken: '',
      createdAt: '2026-12-04T10:00:00.000Z',
      updatedAt: '2026-12-04T10:00:00.000Z',
      droppedAt: null,
      picks: [],
    },
  ],
  generatedAt: '2026-12-04T20:00:00.000Z',
};

describe('ideas snapshot', () => {
  it('returns null when nothing was cached and round-trips a written list', () => {
    const { storage } = fakeStorage();
    mount(storage);

    expect(readIdeasSnapshot()).toBeNull();
    expect(writeIdeasSnapshot(ideasPayload)).toBe(true);
    expect(readIdeasSnapshot()).toEqual({
      payload: ideasPayload,
      fetchedAt: expect.any(String),
    });
  });

  it('returns null for a corrupt or malformed ideas snapshot', () => {
    const { storage, data } = fakeStorage();
    mount(storage);

    data.set(IDEAS_SNAPSHOT_KEY, '{not json');
    expect(readIdeasSnapshot()).toBeNull();

    data.set(
      IDEAS_SNAPSHOT_KEY,
      JSON.stringify({
        payload: { ideas: [{ ...ideasPayload.ideas[0], status: 'archived' }], generatedAt: 'x' },
        fetchedAt: 'x',
      }),
    );
    expect(readIdeasSnapshot()).toBeNull();
  });

  it('returns false when storage refuses the ideas write', () => {
    const { storage } = fakeStorage({
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    });
    mount(storage);

    expect(writeIdeasSnapshot(ideasPayload)).toBe(false);
  });
});

const backlogPayload: BacklogPayload = {
  items: [
    {
      id: 'backlog-1',
      blockId: 'block-1',
      cause: 'missed',
      note: 'Ran over from the standup.',
      status: 'open',
      day: '2026-12-02',
      startMin: 240,
      endMin: 300,
      title: 'Deep work',
      enteredAt: '2026-12-02T10:00:00.000Z',
      updatedAt: '2026-12-02T10:00:00.000Z',
      resolvedAt: null,
      rescheduledBlockId: null,
      rescheduledDay: null,
      late: false,
      dropReason: null,
    },
  ],
  openCount: 1,
  oldestOpenAgeDays: 2,
  generatedAt: '2026-12-04T20:00:00.000Z',
};

describe('backlog snapshot', () => {
  it('returns null when nothing was cached and round-trips a written queue', () => {
    const { storage } = fakeStorage();
    mount(storage);

    expect(readBacklogSnapshot()).toBeNull();
    expect(writeBacklogSnapshot(backlogPayload)).toBe(true);
    expect(readBacklogSnapshot()).toEqual({
      payload: backlogPayload,
      fetchedAt: expect.any(String),
    });
  });

  it('returns null for a corrupt or malformed backlog snapshot', () => {
    const { storage, data } = fakeStorage();
    mount(storage);

    data.set(BACKLOG_SNAPSHOT_KEY, '{not json');
    expect(readBacklogSnapshot()).toBeNull();

    data.set(
      BACKLOG_SNAPSHOT_KEY,
      JSON.stringify({
        payload: {
          ...backlogPayload,
          items: [{ ...backlogPayload.items[0], cause: 'invented' }],
        },
        fetchedAt: 'x',
      }),
    );
    expect(readBacklogSnapshot()).toBeNull();
  });

  it('returns false when storage refuses the backlog write', () => {
    const { storage } = fakeStorage({
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    });
    mount(storage);

    expect(writeBacklogSnapshot(backlogPayload)).toBe(false);
  });
});

const logPayload: DayLogPayload = {
  date: '2026-12-04',
  dayStart: '2026-12-04T05:00:00.000Z',
  dayEnd: '2026-12-05T05:00:00.000Z',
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
      annotation: null,
      target: null,
    },
  ],
  generatedAt: '2026-12-04T20:00:00.000Z',
};

describe('log snapshot', () => {
  it('returns null before the first read and round-trips a written day', () => {
    const { storage } = fakeStorage();
    mount(storage);

    expect(readLogSnapshot()).toBeNull();
    expect(writeLogSnapshot(logPayload)).toBe(true);
    expect(readLogSnapshot()).toEqual({
      payload: logPayload,
      fetchedAt: expect.any(String),
    });
  });

  it('returns null for corrupt JSON or a row the page cannot render', () => {
    const { storage, data } = fakeStorage();
    mount(storage);

    data.set(LOG_SNAPSHOT_KEY, '{not json');
    expect(readLogSnapshot()).toBeNull();

    data.set(
      LOG_SNAPSHOT_KEY,
      JSON.stringify({
        payload: {
          ...logPayload,
          entries: [{ ...logPayload.entries[0], kind: 'planned' }],
        },
        fetchedAt: 'x',
      }),
    );
    expect(readLogSnapshot()).toBeNull();
  });

  it('returns false when storage refuses the log write', () => {
    const { storage } = fakeStorage({
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    });
    mount(storage);

    expect(writeLogSnapshot(logPayload)).toBe(false);
  });
});

const habitsPayload: HabitsPayload = {
  today: '2026-12-10',
  window: { from: '2026-12-04', to: '2026-12-10' },
  habits: [{ id: 'h1', title: 'Read', order: 0, retiredAt: null, ticks: ['2026-12-09'] }],
  days: [
    {
      day: '2026-12-09',
      scheduled: true,
      sealed: true,
      clean: true,
      judged: true,
      misses: 0,
      ticks: { h1: true },
    },
  ],
  streak: { current: 1, best: 2 },
  generatedAt: '2026-12-10T12:00:00.000Z',
};

describe('habits snapshot', () => {
  it('returns null when nothing was cached and round-trips a written surface', () => {
    const { storage } = fakeStorage();
    mount(storage);

    expect(readHabitsSnapshot()).toBeNull();
    expect(writeHabitsSnapshot(habitsPayload)).toBe(true);
    expect(readHabitsSnapshot()).toEqual({
      payload: habitsPayload,
      fetchedAt: expect.any(String),
    });
  });

  it('returns null for a corrupt or malformed habits snapshot', () => {
    const { storage, data } = fakeStorage();
    mount(storage);

    data.set(HABITS_SNAPSHOT_KEY, '{not json');
    expect(readHabitsSnapshot()).toBeNull();

    data.set(
      HABITS_SNAPSHOT_KEY,
      JSON.stringify({
        payload: { ...habitsPayload, streak: { current: 'one' } },
        fetchedAt: 'x',
      }),
    );
    expect(readHabitsSnapshot()).toBeNull();
  });

  it('reports a refused write instead of throwing', () => {
    const { storage } = fakeStorage();
    mount({
      ...storage,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    });
    expect(writeHabitsSnapshot(habitsPayload)).toBe(false);
  });
});
