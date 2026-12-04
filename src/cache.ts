import {
  parseBacklogPayload,
  parseDayPayload,
  parseIdeasPayload,
  type BacklogPayload,
  type DayPayload,
  type IdeasPayload,
} from './api';

/**
 * The snapshot is the page's memory. It is read synchronously on load so the
 * grid paints before the service has answered, and it is rewritten only after
 * the service confirms the day. localStorage can be unavailable (file://,
 * private mode, full disk); that is a quiet failure, never an error screen.
 */

export const SNAPSHOT_KEY = 'ppd.snapshot';

/** The ideas read has its own key: it is a standing list, not one day. */
export const IDEAS_SNAPSHOT_KEY = 'ppd.ideas';

/** The backlog is standing too: it crosses days, so it gets its own key. */
export const BACKLOG_SNAPSHOT_KEY = 'ppd.backlog';

export interface Snapshot {
  payload: DayPayload;
  fetchedAt: string;
}

export interface IdeasSnapshot {
  payload: IdeasPayload;
  fetchedAt: string;
}

export interface BacklogSnapshot {
  payload: BacklogPayload;
  fetchedAt: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseSnapshot(value: unknown): Snapshot | null {
  if (!isRecord(value)) return null;

  const payload = parseDayPayload(value.payload);
  if (!payload) return null;

  const fetchedAt = typeof value.fetchedAt === 'string' ? value.fetchedAt : payload.generatedAt;
  return { payload, fetchedAt };
}

export function readSnapshot(): Snapshot | null {
  try {
    const raw = window.localStorage.getItem(SNAPSHOT_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return parseSnapshot(parsed);
  } catch {
    return null;
  }
}

/**
 * @returns true when the ideas snapshot reached disk, false when storage
 * refused it. The failure is quiet, never an error screen.
 */
export function writeIdeasSnapshot(payload: IdeasPayload): boolean {
  try {
    const snapshot: IdeasSnapshot = { payload, fetchedAt: new Date().toISOString() };
    window.localStorage.setItem(IDEAS_SNAPSHOT_KEY, JSON.stringify(snapshot));
    return true;
  } catch {
    return false;
  }
}

function parseIdeasSnapshot(value: unknown): IdeasSnapshot | null {
  if (!isRecord(value)) return null;

  const payload = parseIdeasPayload(value.payload);
  if (!payload) return null;

  const fetchedAt = typeof value.fetchedAt === 'string' ? value.fetchedAt : payload.generatedAt;
  return { payload, fetchedAt };
}

export function readIdeasSnapshot(): IdeasSnapshot | null {
  try {
    const raw = window.localStorage.getItem(IDEAS_SNAPSHOT_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return parseIdeasSnapshot(parsed);
  } catch {
    return null;
  }
}

/**
 * @returns true when the snapshot reached disk, false when storage refused it.
 */
export function writeSnapshot(payload: DayPayload): boolean {
  try {
    const snapshot: Snapshot = { payload, fetchedAt: new Date().toISOString() };
    window.localStorage.setItem(SNAPSHOT_KEY, JSON.stringify(snapshot));
    return true;
  } catch {
    return false;
  }
}

function parseBacklogSnapshot(value: unknown): BacklogSnapshot | null {
  if (!isRecord(value)) return null;

  const payload = parseBacklogPayload(value.payload);
  if (!payload) return null;

  const fetchedAt = typeof value.fetchedAt === 'string' ? value.fetchedAt : payload.generatedAt;
  return { payload, fetchedAt };
}

/** The queue is standing, so a cold start can draw it with the service down. */
export function readBacklogSnapshot(): BacklogSnapshot | null {
  try {
    const raw = window.localStorage.getItem(BACKLOG_SNAPSHOT_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return parseBacklogSnapshot(parsed);
  } catch {
    return null;
  }
}

/**
 * @returns true when the backlog snapshot reached disk, false when storage
 * refused it. The failure is quiet, never an error screen.
 */
export function writeBacklogSnapshot(payload: BacklogPayload): boolean {
  try {
    const snapshot: BacklogSnapshot = { payload, fetchedAt: new Date().toISOString() };
    window.localStorage.setItem(BACKLOG_SNAPSHOT_KEY, JSON.stringify(snapshot));
    return true;
  } catch {
    return false;
  }
}
