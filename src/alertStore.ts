import {
  FOCUS_CHOICES,
  emptyLedger,
  parseAlertLedger,
  parseAlertSettings,
  type AlertLedger,
  type AlertSettings,
  type SessionHead,
} from './alerts';

/**
 * Three small files on disk, each written only after the service has answered
 * or the person has chosen: the alert ledger (what already fired), the alert
 * settings (tone, which day is muted) and the focus length for one session.
 *
 * localStorage can be unavailable (file://, private mode, full disk). Every
 * read falls back to the default and every write reports false; that is a quiet
 * failure, never an error screen.
 */

export const ALERT_LEDGER_KEY = 'ppd.alerts';
export const ALERT_SETTINGS_KEY = 'ppd.alert-settings';
export const FOCUS_KEY = 'ppd.focus';

/** The slice of Storage this module uses, so a test can pass a plain object. */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStore(): StorageLike | null {
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

function readJson(store: StorageLike | null, key: string): unknown {
  if (!store) return null;
  try {
    const raw = store.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function writeJson(store: StorageLike | null, key: string, value: unknown): boolean {
  if (!store) return false;
  try {
    store.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function readAlertLedger(day: string, store: StorageLike | null = defaultStore()): AlertLedger {
  const raw = readJson(store, ALERT_LEDGER_KEY);
  if (raw === null) return emptyLedger(day);
  return parseAlertLedger(raw, day);
}

export function writeAlertLedger(
  ledger: AlertLedger,
  store: StorageLike | null = defaultStore(),
): boolean {
  return writeJson(store, ALERT_LEDGER_KEY, ledger);
}

export function readAlertSettings(
  store: StorageLike | null = defaultStore(),
): AlertSettings {
  return parseAlertSettings(readJson(store, ALERT_SETTINGS_KEY));
}

export function writeAlertSettings(
  settings: AlertSettings,
  store: StorageLike | null = defaultStore(),
): boolean {
  return writeJson(store, ALERT_SETTINGS_KEY, settings);
}

/**
 * The chosen length is stored against the session it belongs to, with the
 * session's own start. A different session, or the same id with a different
 * start, is a different stretch of work and gets no inherited target.
 */
interface StoredFocus {
  sessionId: string;
  startedAt: string;
  minutes: number;
}

function isFocusChoice(value: unknown): value is number {
  return typeof value === 'number' && (FOCUS_CHOICES as readonly number[]).includes(value);
}

function parseStoredFocus(value: unknown, session: SessionHead): number | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const stored = value as Record<string, unknown>;
  if (stored.sessionId !== session.id) return null;
  if (stored.startedAt !== session.startedAt) return null;
  return isFocusChoice(stored.minutes) ? stored.minutes : null;
}

export function readFocusMinutes(
  session: SessionHead | null,
  store: StorageLike | null = defaultStore(),
): number | null {
  if (!session) return null;
  return parseStoredFocus(readJson(store, FOCUS_KEY), session);
}

export function writeFocusMinutes(
  session: SessionHead,
  minutes: number,
  store: StorageLike | null = defaultStore(),
): boolean {
  const stored: StoredFocus = { sessionId: session.id, startedAt: session.startedAt, minutes };
  return writeJson(store, FOCUS_KEY, stored);
}

export function clearFocusMinutes(store: StorageLike | null = defaultStore()): boolean {
  if (!store) return false;
  try {
    // Writing an empty record is enough: it matches no session.
    store.setItem(FOCUS_KEY, JSON.stringify({}));
    return true;
  } catch {
    return false;
  }
}
