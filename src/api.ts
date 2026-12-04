/**
 * The only remote thing this page is allowed to talk to: the local service.
 * No hosting, no account, no telemetry.
 */

export const SERVICE_BASE = 'http://127.0.0.1:4317';
export const REQUEST_TIMEOUT_MS = 800;

export interface DayBlock {
  id: string;
  taskId: string | null;
  day: string;
  startMin: number;
  endMin: number;
  title: string;
  conflict: boolean;
}

export interface NewBlockInput {
  day: string;
  startMin: number;
  endMin: number;
  title: string;
}

export interface BlockPatch {
  startMin?: number;
  endMin?: number;
  title?: string;
}

export interface DayStats {
  plannedMinutes: number;
  workedMinutes: number;
}

/** One closed or open stretch of work on a block, derived by the service. */
export interface SessionRecord {
  id: string;
  blockId: string;
  day: string;
  startedAt: string;
  stoppedAt: string | null;
  minutes: number | null;
}

/** The one open session, wherever its block sits. At most one exists. */
export interface OpenSession {
  id: string;
  blockId: string;
  day: string;
  startedAt: string;
  title: string | null;
}

export interface DayPayload {
  date: string;
  dayStart: string;
  dayEnd: string;
  blocks: DayBlock[];
  /** The displayed day's sessions, open or closed. */
  sessions: SessionRecord[];
  /** The open session for the whole system, or null when nothing runs. */
  openSession: OpenSession | null;
  /**
   * Present and true when the service sent an open session that could not be
   * read and was dropped. Absent otherwise, so a payload read from a snapshot
   * written before this flag existed still compares equal to itself.
   */
  openSessionInvalid?: true;
  stats: DayStats;
  generatedAt: string;
}

export interface FetchDayOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export class DayRequestError extends Error {
  readonly status: number | null;
  readonly detail: string | null;

  constructor(message: string, status: number | null = null, detail: string | null = null) {
    super(message);
    this.name = 'DayRequestError';
    this.status = status;
    this.detail = detail;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function parseBlock(value: unknown): DayBlock | null {
  if (!isRecord(value)) return null;

  const { id, taskId, day, startMin, endMin, title, conflict } = value;
  if (typeof id !== 'string' || typeof day !== 'string' || typeof title !== 'string') {
    return null;
  }
  if (!isFiniteNumber(startMin) || !isFiniteNumber(endMin)) return null;
  if (taskId !== null && typeof taskId !== 'string') return null;

  // A snapshot written before conflict marks existed is still readable.
  return {
    id,
    taskId,
    day,
    startMin,
    endMin,
    title,
    conflict: typeof conflict === 'boolean' ? conflict : false,
  };
}

/**
 * A session row read from the service or from a cached snapshot. Anything that
 * does not describe a span is dropped rather than rendered.
 */
function parseSession(value: unknown): SessionRecord | null {
  if (!isRecord(value)) return null;

  const { id, blockId, day, startedAt, stoppedAt, minutes } = value;
  if (
    typeof id !== 'string' ||
    typeof blockId !== 'string' ||
    typeof day !== 'string' ||
    typeof startedAt !== 'string'
  ) {
    return null;
  }
  if (stoppedAt !== null && typeof stoppedAt !== 'string') return null;
  if (minutes !== null && !isFiniteNumber(minutes)) return null;

  return { id, blockId, day, startedAt, stoppedAt, minutes };
}

function parseOpenSession(value: unknown): OpenSession | null {
  if (!isRecord(value)) return null;

  const { id, blockId, day, startedAt, title } = value;
  if (
    typeof id !== 'string' ||
    typeof blockId !== 'string' ||
    typeof day !== 'string' ||
    typeof startedAt !== 'string'
  ) {
    return null;
  }
  if (title !== null && typeof title !== 'string') return null;

  return { id, blockId, day, startedAt, title };
}

/**
 * Validate before rendering. Anything read from the network or from
 * localStorage is untrusted and may be stale or malformed.
 */
export function parseDayPayload(value: unknown): DayPayload | null {
  if (!isRecord(value)) return null;

  const { date, dayStart, dayEnd, blocks, stats, generatedAt } = value;
  if (
    typeof date !== 'string' ||
    typeof dayStart !== 'string' ||
    typeof dayEnd !== 'string' ||
    typeof generatedAt !== 'string'
  ) {
    return null;
  }
  if (!Array.isArray(blocks) || !isRecord(stats)) return null;
  if (!isFiniteNumber(stats.plannedMinutes) || !isFiniteNumber(stats.workedMinutes)) {
    return null;
  }

  const parsedBlocks: DayBlock[] = [];
  for (const item of blocks) {
    const block = parseBlock(item);
    if (!block) return null;
    parsedBlocks.push(block);
  }

  // A snapshot written before sessions existed is still readable: no sessions,
  // nothing running.
  const parsedSessions: SessionRecord[] = [];
  if (Array.isArray(value.sessions)) {
    for (const item of value.sessions) {
      const session = parseSession(item);
      if (session) parsedSessions.push(session);
    }
  }

  const openSession = parseOpenSession(value.openSession);
  // A dropped open session is not the same fact as no open session: the page
  // must say its state is unknown rather than "nothing scheduled".
  const openSessionInvalid =
    openSession === null && value.openSession !== null && value.openSession !== undefined;

  return {
    date,
    dayStart,
    dayEnd,
    blocks: parsedBlocks,
    sessions: parsedSessions,
    openSession,
    ...(openSessionInvalid ? { openSessionInvalid: /** @type {true} */ (true) } : {}),
    stats: {
      plannedMinutes: stats.plannedMinutes,
      workedMinutes: stats.workedMinutes,
    },
    generatedAt,
  };
}

export async function fetchDay(
  date: string,
  options: FetchDayOptions = {},
): Promise<DayPayload> {
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

  const response = await fetch(`${SERVICE_BASE}/api/day/${encodeURIComponent(date)}`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    cache: 'no-store',
    signal,
  });

  if (!response.ok) {
    throw new DayRequestError(
      `Service answered ${response.status}`,
      response.status,
      await readErrorDetail(response),
    );
  }

  const payload = parseDayPayload(await response.json());
  if (!payload) {
    throw new DayRequestError('Service answered with a malformed day payload');
  }

  return payload;
}

/**
 * The service answers a rejected write with `{error, detail}`. Read the
 * detail without letting a malformed error body hide the status code.
 */
async function readErrorDetail(response: Response): Promise<string | null> {
  try {
    const body: unknown = await response.json();
    if (isRecord(body) && typeof body.detail === 'string') return body.detail;
  } catch {
    // No usable detail; the status is still the fact that matters.
  }
  return null;
}

function signalFor(options: FetchDayOptions): AbortSignal {
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const timeout = AbortSignal.timeout(timeoutMs);
  return options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
}

async function requestBlock(
  url: string,
  method: 'POST' | 'PATCH',
  body: NewBlockInput | BlockPatch,
  options: FetchDayOptions,
): Promise<DayBlock> {
  const response = await fetch(url, {
    method,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    cache: 'no-store',
    signal: signalFor(options),
  });

  if (!response.ok) {
    throw new DayRequestError(
      `Service answered ${response.status}`,
      response.status,
      await readErrorDetail(response),
    );
  }

  const block = parseBlock(await response.json());
  if (!block) {
    throw new DayRequestError('Service answered with a malformed block');
  }
  return block;
}

/** Create a block. The service writes block_created and returns the projection. */
export function createBlock(
  input: NewBlockInput,
  options: FetchDayOptions = {},
): Promise<DayBlock> {
  return requestBlock(`${SERVICE_BASE}/api/blocks`, 'POST', input, options);
}

/** Move, resize or rename a block. The service writes the matching event. */
export function patchBlock(
  id: string,
  patch: BlockPatch,
  options: FetchDayOptions = {},
): Promise<DayBlock> {
  return requestBlock(
    `${SERVICE_BASE}/api/blocks/${encodeURIComponent(id)}`,
    'PATCH',
    patch,
    options,
  );
}

/**
 * A session write answers with the day it belongs to, so the page re-renders
 * from the service's derived state instead of its own guess.
 */
async function requestSession(
  id: string,
  action: 'start' | 'stop',
  options: FetchDayOptions,
): Promise<DayPayload> {
  const response = await fetch(
    `${SERVICE_BASE}/api/blocks/${encodeURIComponent(id)}/${action}`,
    {
      method: 'POST',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal: signalFor(options),
    },
  );

  if (!response.ok) {
    throw new DayRequestError(
      `Service answered ${response.status}`,
      response.status,
      await readErrorDetail(response),
    );
  }

  const payload = parseDayPayload(await response.json());
  if (!payload) {
    throw new DayRequestError('Service answered with a malformed day payload');
  }
  return payload;
}

/** Start a block. The service writes session_started. */
export function startSession(
  id: string,
  options: FetchDayOptions = {},
): Promise<DayPayload> {
  return requestSession(id, 'start', options);
}

/** Stop a block's session. The service writes session_stopped with its length. */
export function stopSession(
  id: string,
  options: FetchDayOptions = {},
): Promise<DayPayload> {
  return requestSession(id, 'stop', options);
}
