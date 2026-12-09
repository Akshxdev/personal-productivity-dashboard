import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  chooseBackupFolder,
  folderPermission,
  listBackups,
  requestFolderPermission,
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

describe('whether the browser has a folder to offer', () => {
  it('is unsupported with no picker on the global, and supported with one', () => {
    vi.stubGlobal('showDirectoryPicker', undefined);
    expect(supportsBackupFolder()).toBe(false);
    stubPicker(async () => ({ name: 'Backups' }));
    expect(supportsBackupFolder()).toBe(true);
  });

  it('asks for read-write and returns the folder the person chose', async () => {
    const handle = { name: 'Backups' };
    const picker = vi.fn(async () => handle);
    vi.stubGlobal('showDirectoryPicker', picker);

    await expect(chooseBackupFolder()).resolves.toBe(handle);
    expect(picker).toHaveBeenCalledWith({ id: 'ppd-backup', mode: 'readwrite' });
  });

  it('answers a cancelled picker with null, not an error', async () => {
    stubPicker(async () => {
      throw new DOMException('The user aborted a request.', 'AbortError');
    });
    await expect(chooseBackupFolder()).resolves.toBeNull();
  });

  it('answers a browser without a picker with null', async () => {
    vi.stubGlobal('showDirectoryPicker', undefined);
    await expect(chooseBackupFolder()).resolves.toBeNull();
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
  it('writes the bytes, then removes only this page’s oldest files', async () => {
    const removed: string[] = [];
    const written: number[] = [];
    const names = [
      'notes.txt',
      'backup-2026-11-01.zip',
      'backup-2026-11-02.zip',
      'backup-2026-11-03.zip',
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
                // Closed after the write, exactly once.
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
    // Three real backups plus the new one is four; fourteen are kept.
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

  it('lists the backups it can see, oldest first', async () => {
    const handle = {
      async *keys() {
        yield 'backup-2026-11-03.zip';
        yield 'photo.jpg';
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
