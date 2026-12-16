import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  BacklogPayload,
  DayLogPayload,
  DayPayload,
  IdeasPayload,
} from './api';
import {
  BACKLOG_SNAPSHOT_KEY,
  IDEAS_SNAPSHOT_KEY,
  LOG_SNAPSHOT_KEY,
  SNAPSHOT_KEY,
  SNAPSHOT_KEYS,
  WEEK_SNAPSHOT_KEY,
  clearSnapshots,
  readBacklogSnapshot,
  readIdeasSnapshot,
  readLogSnapshot,
  readSnapshot,
  readWeekSnapshot,
  writeBacklogSnapshot,
  writeIdeasSnapshot,
  writeLogSnapshot,
  writeSnapshot,
  writeWeekSnapshot,
} from './cache';
import type { WeekPayload } from './api';

const payload: DayPayload = {
  date: '2026-12-04',
  dayStart: '2026-12-04T00:00:00.000Z',
  dayEnd: '2026-12-05T00:00:00.000Z',
  blocks: [],
  sessions: [],
  openSession: null,
  markedOff: false,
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
      qOrder: 0,
      tags: [],
      dropReason: null,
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
      subject: null,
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

/**
 * One week as the service answers it: seven columns Monday to Sunday, the
 * totals derived from them. The board caches this whole answer, so the next
 * open draws the week with the service down.
 */
const weekPayload: WeekPayload = {
  start: '2026-11-30',
  end: '2026-12-06',
  days: ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06'].map(
    (day) => ({
      day,
      markedOff: false,
      sealed: false,
      blocks: [],
      stats: { plannedMinutes: 0, workedMinutes: 0 },
    }),
  ),
  stats: { plannedMinutes: 0, workedMinutes: 0 },
  generatedAt: '2026-12-04T20:00:00.000Z',
};

describe('week snapshot', () => {
  it('returns null before the first read and round-trips a written week', () => {
    const { storage } = fakeStorage();
    mount(storage);

    expect(readWeekSnapshot()).toBeNull();
    expect(writeWeekSnapshot(weekPayload)).toBe(true);
    expect(readWeekSnapshot()).toEqual({
      payload: weekPayload,
      fetchedAt: expect.any(String),
    });
  });

  it('rejects a week that is not seven days, rather than padding it', () => {
    const { storage, data } = fakeStorage();
    mount(storage);

    data.set(
      WEEK_SNAPSHOT_KEY,
      JSON.stringify({
        payload: { ...weekPayload, days: weekPayload.days.slice(0, 6) },
        fetchedAt: 'x',
      }),
    );
    expect(readWeekSnapshot()).toBeNull();
  });

  it('rejects a corrupt week and a column with no stats', () => {
    const { storage, data } = fakeStorage();
    mount(storage);

    data.set(WEEK_SNAPSHOT_KEY, '{not json');
    expect(readWeekSnapshot()).toBeNull();

    data.set(
      WEEK_SNAPSHOT_KEY,
      JSON.stringify({
        payload: {
          ...weekPayload,
          days: weekPayload.days.map((day, index) =>
            index === 0 ? { ...day, stats: { plannedMinutes: 'many' } } : day,
          ),
        },
        fetchedAt: 'x',
      }),
    );
    expect(readWeekSnapshot()).toBeNull();
  });

  it('returns false when storage refuses the week write', () => {
    const { storage } = fakeStorage({
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    });
    mount(storage);

    expect(writeWeekSnapshot(weekPayload)).toBe(false);
    // The read still works: nothing was written, so nothing is claimed.
    expect(readWeekSnapshot()).toBeNull();
  });
});

describe('clearing every cached read', () => {
  it('removes all seven surfaces and nothing else', () => {
    const { storage, data } = fakeStorage();
    mount(storage);
    for (const key of SNAPSHOT_KEYS) storage.setItem(key, '{"stale":true}');
    storage.setItem('ppd.storage', '{"lastExportAt":null}');

    clearSnapshots();

    // A wipe deleted the record; a cached read left behind would draw it again.
    for (const key of SNAPSHOT_KEYS) expect(data.has(key)).toBe(false);
    // Device state is not the record: the wipe does not forget the last export.
    expect(data.has('ppd.storage')).toBe(true);
  });

  it('is quiet when storage is unavailable', () => {
    vi.stubGlobal('window', {
      localStorage: {
        removeItem: () => {
          throw new Error('denied');
        },
      },
    });
    expect(() => clearSnapshots()).not.toThrow();
  });
});
