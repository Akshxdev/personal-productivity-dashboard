import { afterEach, describe, expect, it, vi } from 'vitest';
import { startDataWorker, wantsWorker } from './worker-boot';

/**
 * The transport choice. `?legacy=1` is the one release where the page is
 * allowed to keep `fetch`, and it must not start a worker behind the flag: a
 * worker would answer every request from IndexedDB while the page believes it
 * is talking to the local service.
 */

interface WorkerState {
  started: number;
}

function stubBrowser(state: WorkerState): void {
  class FakeWorker {
    constructor() {
      state.started += 1;
    }
  }
  vi.stubGlobal('Worker', FakeWorker);
  vi.stubGlobal('window', {} as { __ppdWorker?: unknown });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the worker transport choice', () => {
  it('starts the worker and hands its port to the page', () => {
    const state: WorkerState = { started: 0 };
    stubBrowser(state);

    const port = startDataWorker('');

    expect(state.started).toBe(1);
    expect(port).not.toBeNull();
    expect(window.__ppdWorker).toBe(port);
  });

  it('keeps fetch on ?legacy=1 and starts nothing', () => {
    const state: WorkerState = { started: 0 };
    stubBrowser(state);
    vi.stubGlobal('fetch', vi.fn());

    expect(wantsWorker('?legacy=1')).toBe(false);
    expect(startDataWorker('?legacy=1')).toBeNull();
    expect(state.started).toBe(0);
    expect(window.__ppdWorker).toBeUndefined();
  });

  it('reads the flag beside other query parameters', () => {
    expect(wantsWorker('?day=2026-12-04&legacy=1')).toBe(false);
    expect(wantsWorker('?day=2026-12-04')).toBe(true);
    expect(wantsWorker('?legacy=0')).toBe(true);
    expect(wantsWorker('?legacy=')).toBe(true);
  });

  it('falls back to fetch when a worker cannot be started', () => {
    vi.stubGlobal('Worker', class {
      constructor() {
        throw new Error('workers are not available from file://');
      }
    });
    vi.stubGlobal('window', {} as { __ppdWorker?: unknown });

    expect(startDataWorker('')).toBeNull();
    expect(window.__ppdWorker).toBeUndefined();
  });
});
