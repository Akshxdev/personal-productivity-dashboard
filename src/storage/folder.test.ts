import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  chooseBackupFolder,
  folderPermission,
  listBackups,
  requestFolderPermission,
  saveFolderHandle,
  supportsBackupFolder,
  writeBackup,
} from './folder';

/**
 * The backup folder is a browser capability, so the tests stub the one global
 * that provides it. The rule that matters for the panel is the quiet one: a
 * cancelled picker is a decision, not an error, and it must not put a sentence
 * on the screen.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

interface StubHandle {
  name: string;
  queryPermission?: () => Promise<PermissionState>;
  requestPermission?: () => Promise<PermissionState>;
}

function stubPicker(impl: () => Promise<unknown>): void {
  vi.stubGlobal('showDirectoryPicker', vi.fn(impl));
}

/**
 * A controllable IndexedDB: `open` succeeds, and each transaction waits for the
 * test to call `complete()` or `abort()`. That is the point of the test — a
 * write must not be reported as committed until `oncomplete`, so the test has
 * to be able to hold the transaction open.
 */
interface TransactionControl {
  complete(): void;
  abort(error: Error): void;
}

function stubIndexedDb(): { factory: IDBFactory; pending: TransactionControl[] } {
  const store = new Map<string, unknown>();
  const pending: TransactionControl[] = [];

  const database = {
    transaction() {
      const transaction: Record<string, any> = { error: null };
      let value: unknown = undefined;
      let key: string | undefined;
      let request: Record<string, any> | null = null;

      transaction.objectStore = () => ({
        put(nextValue: unknown, nextKey: string) {
          value = nextValue;
          key = nextKey;
          request = { result: nextKey, error: null };
          return request;
        },
        get(nextKey: string) {
          key = nextKey;
          request = { result: store.get(nextKey), error: null };
          return request;
        },
        delete(nextKey: string) {
          key = nextKey;
          request = { result: undefined, error: null };
          return request;
        },
      });

      pending.push({
        complete() {
          if (key !== undefined && value !== undefined) store.set(key, value);
          request?.onsuccess?.();
          transaction.oncomplete?.();
        },
        abort(error: Error) {
          transaction.error = error;
          request?.onerror?.();
          transaction.onabort?.();
        },
      });
      return transaction;
    },
    close() {},
  };

  const factory = {
    open() {
      const request: Record<string, any> = { result: database, error: null };
      queueMicrotask(() => request.onsuccess?.());
      return request;
    },
  } as unknown as IDBFactory;

  return { factory, pending };
}

/** Let `openDb`, the transaction and its handlers run. */
async function tick(): Promise<void> {
  for (let index = 0; index < 5; index += 1) await Promise.resolve();
}

describe('whether the browser has a folder to offer', () => {
  it('is unsupported with no picker on the global, and supported with one', () => {
    vi.stubGlobal('showDirectoryPicker', undefined);
    expect(supportsBackupFolder()).toBe(false);
    stubPicker(async () => ({ name: 'Backups' }));
    expect(supportsBackupFolder()).toBe(true);
  });

  it('asks for read-write, and returns the folder with whether it was remembered', async () => {
    const handle = { name: 'Backups' };
    const picker = vi.fn(async () => handle);
    vi.stubGlobal('showDirectoryPicker', picker);
    // No IndexedDB on the global: the handle works now but cannot be kept.
    await expect(chooseBackupFolder()).resolves.toEqual({ handle, remembered: false });
    expect(picker).toHaveBeenCalledWith({ id: 'ppd-backup', mode: 'readwrite' });
  });

  it('reports the handle as remembered only when the handle transaction commits', async () => {
    const handle = { name: 'Backups' };
    stubPicker(async () => handle);
    const indexed = stubIndexedDb();
    vi.stubGlobal('indexedDB', indexed.factory);

    const choosing = chooseBackupFolder();
    await tick();
    expect(indexed.pending).toHaveLength(1);
    indexed.pending[0]!.complete();

    await expect(choosing).resolves.toEqual({ handle, remembered: true });
  });

  it('answers a cancelled picker with null, not an error', async () => {
    stubPicker(async () => {
      throw new DOMException('The user aborted a request.', 'AbortError');
    });
    await expect(chooseBackupFolder()).resolves.toBeNull();
  });

  it('propagates a picker failure that is not a cancel', async () => {
    stubPicker(async () => {
      throw new DOMException('The request is not allowed.', 'SecurityError');
    });
    await expect(chooseBackupFolder()).rejects.toThrow(/not allowed/);
  });

  it('answers a browser without a picker with null', async () => {
    vi.stubGlobal('showDirectoryPicker', undefined);
    await expect(chooseBackupFolder()).resolves.toBeNull();
  });
});

describe('remembering the folder handle', () => {
  it('resolves true only after the transaction commits', async () => {
    const indexed = stubIndexedDb();
    vi.stubGlobal('indexedDB', indexed.factory);

    let settled: boolean | null = null;
    const saving = saveFolderHandle({ name: 'Backups' } as never).then((ok) => {
      settled = ok;
      return ok;
    });
    await tick();
    // The request succeeded, but the transaction has not committed: a page that
    // reported success here would be claiming a write that can still abort.
    expect(settled).toBeNull();
    indexed.pending[0]!.complete();
    await expect(saving).resolves.toBe(true);
  });

  it('rejects with the transaction error instead of reporting a quiet failure', async () => {
    const indexed = stubIndexedDb();
    vi.stubGlobal('indexedDB', indexed.factory);

    const saving = saveFolderHandle({ name: 'Backups' } as never);
    await tick();
    indexed.pending[0]!.abort(new Error('the disk is full'));
    await expect(saving).rejects.toThrow(/disk is full/);
  });
});

describe('permission', () => {
  it('assumes a handle with no permission API is granted', async () => {
    await expect(folderPermission({ name: 'Backups' } as StubHandle as never)).resolves.toBe(
      'granted',
    );
  });

  it('reports what the browser answers, and asks again only on a click', async () => {
    const handle = {
      name: 'Backups',
      queryPermission: async () => 'prompt' as PermissionState,
      requestPermission: async () => 'granted' as PermissionState,
    };
    await expect(folderPermission(handle as unknown as never)).resolves.toBe('prompt');
    await expect(requestFolderPermission(handle as unknown as never)).resolves.toBe(
      'granted',
    );
  });

  it('turns a thrown permission request into a refusal', async () => {
    const handle = {
      name: 'Backups',
      requestPermission: async () => {
        throw new Error('denied by policy');
      },
    };
    await expect(requestFolderPermission(handle as unknown as never)).resolves.toBe(
      'denied',
    );
  });
});

describe('writing a backup', () => {
  it('writes the bytes, closes the file, and prunes to the fourteen newest backups', async () => {
    const removed: string[] = [];
    const written: number[] = [];
    let closed = 0;
    // Seventeen matching files, including the one about to be written; the two
    // decoys must survive the prune.
    const names = [
      'notes.txt',
      'backup-2026-11-02 (copy).zip',
      ...Array.from(
        { length: 17 },
        (_unused, index) => `backup-2026-11-${String(index + 1).padStart(2, '0')}.zip`,
      ),
    ];
    const handle = {
      async getFileHandle(name: string) {
        expect(name).toBe('backup-2026-11-04.zip');
        return {
          async createWritable() {
            return {
              async write(bytes: Uint8Array) {
                written.push(bytes.length);
              },
              async close() {
                closed += 1;
              },
            };
          },
        };
      },
      async *keys() {
        for (const name of names) yield name;
      },
      async removeEntry(name: string) {
        removed.push(name);
      },
    };

    await writeBackup(
      handle as unknown as FileSystemDirectoryHandle,
      'backup-2026-11-04.zip',
      new Uint8Array(12),
    );

    expect(written).toEqual([12]);
    expect(closed).toBe(1);
    // Seventeen real backups; the oldest three go, and nothing else is named.
    expect(removed).toEqual([
      'backup-2026-11-01.zip',
      'backup-2026-11-02.zip',
      'backup-2026-11-03.zip',
    ]);
    expect(removed).not.toContain('notes.txt');
    expect(removed).not.toContain('backup-2026-11-02 (copy).zip');
  });

  it('keeps every existing file in overwrite mode', async () => {
    const removed: string[] = [];
    let writtenName = '';
    const handle = {
      async getFileHandle(name: string) {
        writtenName = name;
        return {
          async createWritable() {
            return { async write() {}, async close() {} };
          },
        };
      },
      async *keys() {
        yield 'backup-2026-11-01.zip';
        yield 'backup-latest.zip';
        yield 'notes.txt';
      },
      async removeEntry(name: string) {
        removed.push(name);
      },
    };

    await writeBackup(
      handle as unknown as FileSystemDirectoryHandle,
      'backup-latest.zip',
      new Uint8Array(4),
      'overwrite',
    );

    expect(writtenName).toBe('backup-latest.zip');
    expect(removed).toEqual([]);
  });

  it('keeps a file it cannot remove, and carries on', async () => {
    const handle = {
      async getFileHandle() {
        return {
          async createWritable() {
            return { async write() {}, async close() {} };
          },
        };
      },
      async *keys() {
        for (let day = 1; day <= 16; day += 1) {
          yield `backup-2026-11-${String(day).padStart(2, '0')}.zip`;
        }
      },
      async removeEntry() {
        throw new Error('in use');
      },
    };

    await expect(
      writeBackup(
        handle as unknown as FileSystemDirectoryHandle,
        'backup-2026-11-17.zip',
        new Uint8Array(4),
      ),
    ).resolves.toBeUndefined();
  });

  it('lists only the files this page wrote, oldest first', async () => {
    const handle = {
      async *keys() {
        yield 'backup-2026-11-03.zip';
        yield 'photo.jpg';
        yield 'backup-2026-11-02 (copy).zip';
        yield 'backup-2026-11-01.zip';
        yield 'backup-2026-11-02.zip';
      },
    };
    await expect(listBackups(handle as unknown as FileSystemDirectoryHandle)).resolves.toEqual([
      'backup-2026-11-01.zip',
      'backup-2026-11-02.zip',
      'backup-2026-11-03.zip',
    ]);
  });
});
