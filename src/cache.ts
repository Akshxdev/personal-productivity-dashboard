import {
  parseBacklogPayload,
  parseDayLogPayload,
  parseDayPayload,
  parseHabitsPayload,
  parseIdeasPayload,
  type BacklogPayload,
  type DayLogPayload,
  type DayPayload,
  type HabitsPayload,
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

/** Habits are standing: their ticks and the streak outlive one day's read. */
export const HABITS_SNAPSHOT_KEY = 'ppd.habits';

/**
 * The log's snapshot is one day, not a history: the new tab opens on today, and
 * the drawer shows the last read for that day when the service is down. A
 * snapshot for another day is ignored rather than rendered against the wrong
 * date.
 */
export const LOG_SNAPSHOT_KEY = 'ppd.log';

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

export interface LogSnapshot {
  payload: DayLogPayload;
  fetchedAt: string;
}

/**
 * The habits are standing, like the ideas: the grid, the ticks and the streak
 * are the last confirmed read, so a cold start with the service down still
 * shows them. The window is part of the payload, so a stale window is drawn as
 * the last week it knew rather than pretending to be this week.
 */
export interface HabitsSnapshot {
  payload: HabitsPayload;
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

function parseLogSnapshot(value: unknown): LogSnapshot | null {
  if (!isRecord(value)) return null;

  const payload = parseDayLogPayload(value.payload);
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

export function readLogSnapshot(): LogSnapshot | null {
  try {
    const raw = window.localStorage.getItem(LOG_SNAPSHOT_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return parseLogSnapshot(parsed);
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

/**
 * @returns true when the log snapshot reached disk, false when storage refused
 * it. The log is still readable; the next open simply has nothing cached.
 */
function parseHabitsSnapshot(value: unknown): HabitsSnapshot | null {
  if (!isRecord(value)) return null;

  const payload = parseHabitsPayload(value.payload);
  if (!payload) return null;

  const fetchedAt = typeof value.fetchedAt === 'string' ? value.fetchedAt : payload.generatedAt;
  return { payload, fetchedAt };
}

export function readHabitsSnapshot(): HabitsSnapshot | null {
  try {
    const raw = window.localStorage.getItem(HABITS_SNAPSHOT_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return parseHabitsSnapshot(parsed);
  } catch {
    return null;
  }
}

/**
 * @returns true when the snapshot reached disk, false when storage refused it.
 */
export function writeHabitsSnapshot(payload: HabitsPayload): boolean {
  try {
    const snapshot: HabitsSnapshot = { payload, fetchedAt: new Date().toISOString() };
    window.localStorage.setItem(HABITS_SNAPSHOT_KEY, JSON.stringify(snapshot));
    return true;
  } catch {
    return false;
  }
}

export function writeLogSnapshot(payload: DayLogPayload): boolean {
  try {
    const snapshot: LogSnapshot = { payload, fetchedAt: new Date().toISOString() };
    window.localStorage.setItem(LOG_SNAPSHOT_KEY, JSON.stringify(snapshot));
    return true;
  } catch {
    return false;
  }
}
