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
}

export interface DayStats {
  plannedMinutes: number;
  workedMinutes: number;
}

export interface DayPayload {
  date: string;
  dayStart: string;
  dayEnd: string;
  blocks: DayBlock[];
  stats: DayStats;
  generatedAt: string;
}

export interface FetchDayOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export class DayRequestError extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = 'DayRequestError';
    this.status = status;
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

  const { id, taskId, day, startMin, endMin, title } = value;
  if (typeof id !== 'string' || typeof day !== 'string' || typeof title !== 'string') {
    return null;
  }
  if (!isFiniteNumber(startMin) || !isFiniteNumber(endMin)) return null;
  if (taskId !== null && typeof taskId !== 'string') return null;

  return { id, taskId, day, startMin, endMin, title };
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

  return {
    date,
    dayStart,
    dayEnd,
    blocks: parsedBlocks,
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
    throw new DayRequestError(`Service answered ${response.status}`, response.status);
  }

  const payload = parseDayPayload(await response.json());
  if (!payload) {
    throw new DayRequestError('Service answered with a malformed day payload');
  }

  return payload;
}
