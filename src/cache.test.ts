import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DayPayload } from './api';
import { SNAPSHOT_KEY, readSnapshot, writeSnapshot } from './cache';

const payload: DayPayload = {
  date: '2026-12-04',
  dayStart: '2026-12-04T05:00:00.000Z',
  dayEnd: '2026-12-05T05:00:00.000Z',
  blocks: [],
  sessions: [],
  openSession: null,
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
