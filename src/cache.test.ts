import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DayPayload, IdeasPayload } from './api';
import {
  IDEAS_SNAPSHOT_KEY,
  SNAPSHOT_KEY,
  readIdeasSnapshot,
  readSnapshot,
  writeIdeasSnapshot,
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
