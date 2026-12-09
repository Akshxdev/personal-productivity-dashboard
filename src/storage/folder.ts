/**
 * The backup folder, where the browser has one.
 *
 * `showDirectoryPicker` exists on Chromium desktop and nowhere else. The person
 * picks a folder once; the handle is kept in IndexedDB, because a
 * `FileSystemDirectoryHandle` is structured-cloneable and `localStorage` is
 * not. Permission is not inherited: a handle may come back with
 * `queryPermission` answering `prompt`, and the shell then shows one button
 * that asks again rather than failing silently every day.
 *
 * Nothing here throws at the caller for a cancelled picker. Cancelling is a
 * decision, not an error, and the panel says nothing about it.
 */

import { backupsToDelete } from './preferences';

export type Permission = 'granted' | 'denied' | 'prompt';

/** The picker's shape, which the DOM types do not carry. */
type DirectoryPicker = (options?: {
  readonly id?: string;
  readonly mode?: 'read' | 'readwrite';
}) => Promise<FileSystemDirectoryHandle>;

interface PermissionCapable {
  queryPermission?(descriptor: { readonly mode: 'read' | 'readwrite' }): Promise<Permission>;
  requestPermission?(descriptor: { readonly mode: 'read' | 'readwrite' }): Promise<Permission>;
}

export type BackupDirectoryHandle = FileSystemDirectoryHandle & PermissionCapable;

const DB_NAME = 'ppd-meta';
const DB_VERSION = 1;
const STORE = 'handles';
const FOLDER_KEY = 'backupFolder';

/** True when this browser can hand the page a folder at all. */
export function supportsBackupFolder(): boolean {
  return typeof picker() === 'function';
}

function picker(): DirectoryPicker | undefined {
  const scope = globalThis as { showDirectoryPicker?: DirectoryPicker };
  return scope.showDirectoryPicker;
}

/**
 * Ask for a folder. `null` means the person cancelled, or this browser has no
 * picker: both are answered by leaving the panel as it was.
 */
export async function chooseBackupFolder(): Promise<BackupDirectoryHandle | null> {
  const choose = picker();
  if (!choose) return null;
  try {
    const handle = (await choose({
      id: 'ppd-backup',
      mode: 'readwrite',
    })) as BackupDirectoryHandle;
    await saveFolderHandle(handle);
    return handle;
  } catch {
    // A cancelled picker throws AbortError, and that is not a failure to
    // report: the person chose not to pick a folder.
    return null;
  }
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB is unavailable'));
  });
}

function transact<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T | null> {
  return openDb().then(
    (db) =>
      new Promise<T | null>((resolve, reject) => {
        const transaction = db.transaction(STORE, mode);
        const request = run(transaction.objectStore(STORE));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('IndexedDB write failed'));
        transaction.oncomplete = () => db.close();
      }),
  ).catch(() => null);
}

/** The folder this browser remembers, or `null`. */
export async function loadFolderHandle(): Promise<BackupDirectoryHandle | null> {
  if (typeof indexedDB === 'undefined') return null;
  const value = await transact<unknown>('readonly', (store) => store.get(FOLDER_KEY));
  if (typeof value !== 'object' || value === null) return null;
  return value as BackupDirectoryHandle;
}

export async function saveFolderHandle(handle: BackupDirectoryHandle): Promise<boolean> {
  if (typeof indexedDB === 'undefined') return false;
  const written = await transact('readwrite', (store) => store.put(handle, FOLDER_KEY));
  return written !== null;
}

export async function forgetFolderHandle(): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  await transact('readwrite', (store) => store.delete(FOLDER_KEY));
}

/** What the browser currently allows without asking again. */
export async function folderPermission(
  handle: BackupDirectoryHandle,
): Promise<Permission> {
  if (typeof handle.queryPermission !== 'function') return 'granted';
  try {
    return await handle.queryPermission({ mode: 'readwrite' });
  } catch {
    return 'prompt';
  }
}

/**
 * Ask again, from a click. Browsers only allow this inside a user gesture,
 * which is why the shell has a button and not a timer.
 */
export async function requestFolderPermission(
  handle: BackupDirectoryHandle,
): Promise<Permission> {
  if (typeof handle.requestPermission !== 'function') return 'granted';
  try {
    return await handle.requestPermission({ mode: 'readwrite' });
  } catch {
    return 'denied';
  }
}

/**
 * The directory is async-iterable in Chromium, but the DOM types this build
 * compiles against do not say so, hence the narrow cast.
 */
interface IterableDirectory {
  keys?(): AsyncIterableIterator<string>;
  values?(): AsyncIterableIterator<FileSystemHandle>;
}

/** The backup files already in the folder, oldest first. */
export async function listBackups(
  handle: FileSystemDirectoryHandle,
): Promise<string[]> {
  const directory = handle as FileSystemDirectoryHandle & IterableDirectory;
  const names: string[] = [];
  if (typeof directory.keys === 'function') {
    for await (const name of directory.keys()) names.push(name);
  } else if (typeof directory.values === 'function') {
    for await (const entry of directory.values()) names.push(entry.name);
  }
  return names
    .filter((name) => name.startsWith('backup-') && name.endsWith('.zip'))
    .sort();
}

/**
 * Write one backup and keep the folder to fourteen of them. Only files matching
 * `backup-YYYY-MM-DD.zip` are ever removed: the folder belongs to the person,
 * and anything else in it is not this page's to delete.
 */
export async function writeBackup(
  handle: FileSystemDirectoryHandle,
  name: string,
  bytes: Uint8Array,
): Promise<void> {
  const file = await handle.getFileHandle(name, { create: true });
  const writable = await file.createWritable();
  try {
    await writable.write(bytes as unknown as BufferSource);
  } finally {
    await writable.close();
  }

  const stale = backupsToDelete(await listBackups(handle));
  for (const staleName of stale) {
    try {
      await handle.removeEntry(staleName);
    } catch {
      // A file that cannot be removed is a backup the person keeps one more
      // day; the next run tries again.
    }
  }
}
