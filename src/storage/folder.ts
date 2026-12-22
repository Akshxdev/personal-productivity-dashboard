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

import { BACKUP_NAME, backupsToDelete, type BackupMode } from './preferences';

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
 * picker: both are answered by leaving the panel as it was. A picker that
 * fails for any other reason is a failure to report, not a cancel.
 *
 * `remembered` says whether the handle was committed to IndexedDB. A browser
 * with no IndexedDB can still use the folder for this session, but it cannot
 * promise to find it again, and the panel must not claim otherwise.
 */
export interface ChosenFolder {
  readonly handle: BackupDirectoryHandle;
  readonly remembered: boolean;
}

export async function chooseBackupFolder(): Promise<ChosenFolder | null> {
  const choose = picker();
  if (!choose) return null;
  let handle: BackupDirectoryHandle;
  try {
    handle = (await choose({
      id: 'ppd-backup',
      mode: 'readwrite',
    })) as BackupDirectoryHandle;
  } catch (error) {
    // A cancelled picker throws AbortError, and that is not a failure to
    // report: the person chose not to pick a folder. Everything else is.
    if (isAbort(error)) return null;
    throw error;
  }
  const remembered = await saveFolderHandle(handle);
  return { handle, remembered };
}

function isAbort(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'AbortError'
  );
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

/**
 * One IndexedDB transaction, resolved only when the transaction commits. A
 * request's `onsuccess` says the request ran; it does not say the transaction
 * landed, and a page that reports a folder as remembered on it would be
 * claiming a write that can still abort.
 */
function transact<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        let transaction: IDBTransaction;
        try {
          transaction = db.transaction(STORE, mode);
        } catch (error) {
          db.close();
          reject(error);
          return;
        }

        let result: T;
        let requestError: unknown = null;
        transaction.oncomplete = () => {
          db.close();
          resolve(result);
        };
        transaction.onabort = () => {
          db.close();
          reject(
            transaction.error ??
              requestError ??
              new Error('IndexedDB transaction aborted'),
          );
        };
        // The error event is followed by an abort; `onabort` is the one that
        // rejects, so a failure is reported once and after the transaction died.
        transaction.onerror = () => undefined;

        try {
          const request = run(transaction.objectStore(STORE));
          request.onsuccess = () => {
            result = request.result;
          };
          request.onerror = () => {
            requestError = request.error ?? new Error('IndexedDB request failed');
          };
        } catch (error) {
          requestError = error;
          try {
            transaction.abort();
          } catch {
            // Already finished; the thrown error is the useful one.
          }
        }
      }),
  );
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
  await transact('readwrite', (store) => store.put(handle, FOLDER_KEY));
  return true;
}

async function checkPermission(
  handle: BackupDirectoryHandle,
  method: 'queryPermission' | 'requestPermission',
  fallback: Permission,
): Promise<Permission> {
  const fn = handle[method];
  if (typeof fn !== 'function') return 'granted';
  try {
    return await fn.call(handle, { mode: 'readwrite' });
  } catch {
    return fallback;
  }
}

/** What the browser currently allows without asking again. */
export const folderPermission = (handle: BackupDirectoryHandle): Promise<Permission> =>
  checkPermission(handle, 'queryPermission', 'prompt');

/**
 * Ask again, from a click. Browsers only allow this inside a user gesture,
 * which is why the shell has a button and not a timer.
 */
export const requestFolderPermission = (handle: BackupDirectoryHandle): Promise<Permission> =>
  checkPermission(handle, 'requestPermission', 'denied');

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
    .filter((name) => BACKUP_NAME.test(name))
    .sort();
}

/**
 * Write one backup. Stack mode keeps the folder to fourteen dated files;
 * overwrite mode leaves every existing file alone. Only files matching
 * `backup-YYYY-MM-DD.zip` are ever removed: the folder belongs to the person,
 * and anything else in it is not this page's to delete.
 */
export async function writeBackup(
  handle: FileSystemDirectoryHandle,
  name: string,
  bytes: Uint8Array,
  mode: BackupMode = 'stack',
): Promise<void> {
  const file = await handle.getFileHandle(name, { create: true });
  const writable = await file.createWritable();
  try {
    await writable.write(bytes as unknown as BufferSource);
  } finally {
    await writable.close();
  }
  if (mode !== 'stack') return;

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
