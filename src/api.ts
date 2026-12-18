/**
 * The page's data: the data worker when the page has one, the local service
 * over HTTP otherwise. No hosting, no account, no telemetry.
 */

import { assertEventRow } from '../core/events';
import type { EventRow } from '../core/events';
import { buildArchive, readArchive } from './storage/archive';

export const SERVICE_BASE = 'http://127.0.0.1:4317';
export const REQUEST_TIMEOUT_MS = 800;
/**
 * Read deadline over a live data worker. A new tab's cold start (WASM + SQLite
 * init + IndexedDB replay) or a wait behind another tab's lock can exceed
 * `REQUEST_TIMEOUT_MS`; an 800 ms deadline would abort a healthy worker and
 * trip the offline banner. Dead workers still reject at once via `deadPorts`,
 * and HTTP fallbacks keep `REQUEST_TIMEOUT_MS`.
 */
export const LOG_WORKER_TIMEOUT_MS = 10_000;
/** Alias: every worker read, not only the day log, shares this deadline. */
export const WORKER_READ_TIMEOUT_MS = LOG_WORKER_TIMEOUT_MS;

/**
 * The data worker, when the page has one. `main.tsx` sets it before the first
 * render; a page without one (the dev harness, a test, `file://` without a
 * worker) falls back to the local service over HTTP.
 *
 * Only the two methods the transport uses are named: the worker is a
 * `Worker` in the browser and a plain pair of functions in a test.
 */
export interface EngineWorkerPort {
  postMessage(message: unknown): void;
  /** A reply, a notice, or a fatal notice about the worker itself. */
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  /**
   * The worker failing on its own: a load error, or a message this page cannot
   * decode. No request will be answered after either.
   */
  addEventListener(type: 'error' | 'messageerror', listener: (event: Event) => void): void;
}

declare global {
  interface Window {
    /** Set by `main.tsx`. Absent means "use the HTTP service". */
    __ppdWorker?: EngineWorkerPort;
  }
}

/** The shape both transports answer with: enough of a `Response` to read. */
interface ServiceAnswer {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
}

function workerPort(): EngineWorkerPort | null {
  if (typeof window === 'undefined') return null;
  const port = window.__ppdWorker;
  if (!port || typeof port.postMessage !== 'function') return null;
  return port;
}

/**
 * The deadline for a read. A live worker gets the cold-start headroom of
 * `LOG_WORKER_TIMEOUT_MS`; the HTTP fallback keeps `REQUEST_TIMEOUT_MS`. An
 * explicit caller timeout always wins (tests and custom deadlines).
 */
export function readTimeoutMs(explicit?: number): number {
  if (explicit !== undefined) return explicit;
  return workerPort() ? LOG_WORKER_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
}

interface PendingCall {
  readonly port: EngineWorkerPort;
  resolve(answer: ServiceAnswer): void;
  reject(error: unknown): void;
  cleanup(): void;
}

const pendingCalls = new Map<string, PendingCall>();
const listenedPorts = new WeakSet<EngineWorkerPort>();
/**
 * Why each port is dead, keyed by the port itself. A worker that failed to
 * load (or whose boot said `fatal`) will never answer again, and it will not
 * emit a second error to say so: without this record, every later call would
 * post into the void — reads paying their deadline, writes (which have none)
 * hanging forever. Keyed per port, so a replacement worker starts clean.
 */
const deadPorts = new WeakMap<EngineWorkerPort, string>();
let nextRequestId = 1;

/**
 * Mark one port dead and reject every call still waiting on it. A worker that
 * failed to load, crashed, or could not answer at all will not answer these:
 * leaving them to the deadline turns "the worker never started" into "the
 * page timed out", and a write the user then retries may have committed the
 * first time. Calls on any other port are another worker's business.
 */
function failPort(port: EngineWorkerPort, reason: string): void {
  if (!deadPorts.has(port)) deadPorts.set(port, reason);
  for (const [requestId, call] of [...pendingCalls]) {
    if (call.port !== port) continue;
    pendingCalls.delete(requestId);
    call.cleanup();
    call.reject(new DayRequestError(reason, null, reason));
  }
}

/**
 * One listener per worker, whatever the number of calls. A reply is matched by
 * `requestId`; a notice (`events-appended`, `warning`) is not a reply to
 * anything and is ignored here.
 */
function listenTo(port: EngineWorkerPort): void {
  if (listenedPorts.has(port)) return;
  if (typeof port.addEventListener !== 'function') return;
  listenedPorts.add(port);
  port.addEventListener('message', (event: MessageEvent) => {
    const message = event.data as {
      type?: unknown;
      requestId?: unknown;
      status?: unknown;
      body?: unknown;
      error?: unknown;
    };
    if (!message || typeof message !== 'object') return;

    // A worker that could not boot says so once, and it names no request: it
    // is about the worker, not about a call. Every waiting call is failed.
    if (message.type === 'fatal') {
      failPort(
        port,
        typeof message.error === 'string' ? message.error : 'the data worker could not start',
      );
      return;
    }
    if (typeof message.requestId !== 'string') return;
    const call = pendingCalls.get(message.requestId);
    if (!call) return;

    if (message.type === 'result' && typeof message.status === 'number') {
      call.cleanup();
      const status = message.status;
      const body = message.body;
      call.resolve({
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
      });
      return;
    }
    if (message.type === 'error') {
      call.cleanup();
      const error = typeof message.error === 'string' ? message.error : 'the data worker failed';
      call.reject(new DayRequestError(error, null, error));
    }
  });

  // A worker's load failure and a message the page cannot read both arrive as
  // events, not as messages. Without these listeners the failure is silent
  // until every call has paid its deadline.
  port.addEventListener('error', () => {
    failPort(port, 'The data worker could not be loaded.');
  });
  port.addEventListener('messageerror', () => {
    failPort(port, 'The data worker sent a message this page cannot read.');
  });
}

/**
 * Attach the failure listeners to a worker the moment it is created
 * (`worker-boot.ts`), before the first request exists. A worker that fails to
 * load usually does so before any call is made; listeners attached lazily on
 * the first `askWorker` would miss that event entirely and leave the page
 * believing a dead worker is merely slow. Attaching here records the death
 * per port, so every later call — read or write — rejects at once.
 */
export function attachWorkerFailureListeners(port: EngineWorkerPort): void {
  listenTo(port);
}

const WORKER_TIMEOUT_MESSAGE = 'The data worker did not answer in time.';

/**
 * Ask the worker for one request. The same `{method, body}` the HTTP service
 * takes, answered with the same status and JSON. Errors keep the shape the page
 * already handles: a `DayRequestError` for an answer, the abort reason for a
 * timeout.
 */
function askWorker(
  port: EngineWorkerPort,
  path: string,
  init: RequestInit,
): Promise<ServiceAnswer> {
  listenTo(port);
  // A port already known dead answers nothing, ever. Reject now, with the
  // reason it died, instead of posting into a worker that will not reply:
  // for a write that means the promise would never settle at all.
  const deadReason = deadPorts.get(port);
  if (deadReason !== undefined) {
    return Promise.reject(new DayRequestError(deadReason, null, deadReason));
  }
  const requestId = `r${nextRequestId++}`;
  const method = String(init.method ?? 'GET');
  const signal = init.signal ?? undefined;

  return new Promise<ServiceAnswer>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      if (settled) return;
      settled = true;
      pendingCalls.delete(requestId);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      cleanup();
      reject(signal?.reason ?? new DOMException(WORKER_TIMEOUT_MESSAGE, 'AbortError'));
    };

    pendingCalls.set(requestId, { port, resolve, reject, cleanup });
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    let body: unknown;
    if (typeof init.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        cleanup();
        reject(new DayRequestError('The request body is not valid JSON', 400));
        return;
      }
    } else if (init.body !== undefined && init.body !== null) {
      body = init.body;
    }

    try {
      port.postMessage({
        type: 'request',
        requestId,
        method,
        path,
        ...(body !== undefined ? { body } : {}),
      });
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

function isLoopbackHostname(hostname: string): boolean {
  const value = hostname.toLowerCase();
  return (
    value === 'localhost' ||
    value === '127.0.0.1' ||
    value === '[::1]' ||
    value === '::1'
  );
}

/**
 * A page served from a public HTTPS origin must not probe the local service:
 * the browser blocks it as mixed content or a local-network request, and the
 * service is not reachable from that origin anyway. Loopback, `file:` and
 * non-browser (test/Node) environments keep the HTTP fallback.
 */
function canUseHttpFallback(): boolean {
  if (typeof window === 'undefined') return true;
  const location = (
    window as {
      location?: { protocol?: string; hostname?: string };
    }
  ).location;
  if (!location) return true;
  if (location.protocol !== 'https:') return true;
  return isLoopbackHostname(location.hostname ?? '');
}

function httpsFallbackUnavailable(): DayRequestError {
  return new DayRequestError(
    'Offline: local data worker is unavailable on this HTTPS origin.',
    null,
    'Local data worker unavailable',
  );
}

function httpFallback(url: string, init: RequestInit): Promise<Response> {
  if (!canUseHttpFallback()) return Promise.reject(httpsFallbackUnavailable());
  return fetch(url, init);
}

/**
 * One call, whichever transport is wired. A page with a data worker never
 * touches the network for its own data.
 */
function call(url: string, init: RequestInit): Promise<ServiceAnswer> {
  const port = workerPort();
  if (!port) {
    if (!canUseHttpFallback()) return Promise.reject(httpsFallbackUnavailable());
    return fetch(url, init);
  }
  const path = url.startsWith(SERVICE_BASE) ? url.slice(SERVICE_BASE.length) : url;
  return askWorker(port, path, init);
}

/** The four coverage bands (GLOSSARY: Outcome). Causes sit beside them. */
export type Outcome = 'done' | 'partial' | 'slip' | 'missed';

const OUTCOMES: readonly Outcome[] = ['done', 'partial', 'slip', 'missed'];

export interface DayBlock {
  id: string;
  taskId: string | null;
  /** The idea this block was picked from, if any. Not a task. */
  ideaId: string | null;
  day: string;
  startMin: number;
  endMin: number;
  title: string;
  conflict: boolean;
  /** Minutes this block planned. Derived from its window by the service. */
  plannedMinutes: number;
  /** Minutes worked in this block's closed sessions. Never authored. */
  workedMinutes: number;
  /** Worked over planned, 0..1. Null only for a cached row from before coverage. */
  coverage: number | null;
  /** The band `coverage` falls in. Null only for a cached row from before bands. */
  outcome: Outcome | null;
  /** True when displaced via interruption and sent to the backlog. */
  interrupted?: boolean;
  /** True when created via the Urgent / interruption flow. */
  urgent?: boolean;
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
  /**
   * The urgent work waiting behind the open session, if any. Present only
   * while something is queued, so a payload read before the queue existed
   * still compares equal to itself.
   */
  queuedUrgent?: QueuedUrgent;
  /**
   * What happened to the queued urgent work when a session stopped. Present
   * only on the answer that stopped it: it started, or it did not and why.
   */
  queuedStart?: QueuedStart;
  /**
   * True when the day is sealed: it is over and its plan cannot change. The
   * service refuses writes; the page disables the controls. A snapshot read
   * from before sealing existed has no flag and is treated as unsealed.
   */
  sealed: boolean;
  /**
   * True when the day is explicitly marked Off: neutral for the streak and
   * refusing new blocks until resumed. An older snapshot has no flag and is
   * treated as not Off.
   */
  markedOff: boolean;
  stats: DayStats;
  generatedAt: string;
}

/**
 * One column of the week board. It is the same block shape the day grid draws,
 * because a week is seven day projections, never a second model.
 */
export interface WeekDay {
  day: string;
  sealed: boolean;
  markedOff: boolean;
  blocks: DayBlock[];
  stats: DayStats;
}

/**
 * Seven columns, Monday to Sunday, plus the week's totals. Planned and worked
 * minutes are derived by the service from the same blocks and sessions; the
 * twin bar only draws them.
 */
export interface WeekPayload {
  start: string;
  end: string;
  days: WeekDay[];
  stats: DayStats;
  generatedAt: string;
}

/**
 * One day on the month grid. It is the same planned and worked derivation the
 * week board draws, summed for one day that starts at midnight, plus the two facts a
 * month needs: whether the day is sealed, and whether it has a note.
 *
 * `known` is the page's own distinction: a day the read did not answer for is
 * not a day with nothing planned. The service never sends it; a parsed day is
 * known, and `unknownMonthDay` in `month.ts` marks the rest.
 */
export interface MonthDay {
  day: string;
  known: boolean;
  sealed: boolean;
  markedOff: boolean;
  hasNote: boolean;
  /** Blocks on the day whose outcome was `slip` or `missed`. */
  slips: number;
  stats: DayStats;
}

/**
 * One month, as the grid draws it: whole Monday-to-Sunday weeks around the
 * month, each cell a day projection. There is no months table and no stored
 * total: the twin bars are recomputed from the same blocks and sessions the
 * day view and the week board read.
 */
export interface MonthPayload {
  /** `YYYY-MM`. A payload for another month is never drawn under this header. */
  month: string;
  days: MonthDay[];
  stats: { plannedMinutes: number; workedMinutes: number; slips: number; plannedDays: number };
  /** The first day the system has any fact about, or null when it has none. */
  firstRecordedDay: string | null;
  generatedAt: string;
  /** False when no read has answered for this month yet. */
  known: boolean;
}

/** The answer to copying a plan: the copies are fresh blocks with new ids. */
export interface CopyDayResult {
  from: string;
  day: string;
  blocks: DayBlock[];
  copied: number;
}

/** One date's latest note, in the legacy day-keyed shape (ADR 0003): a single
 * markdown field plus the tick state that markdown cannot hold. `saved: false`
 * means nobody has written that date yet; it is not an error, and the drawer
 * says so.
 */
export interface DayNote {
  date: string;
  /** Optional plain title, present on id-keyed note items (ADR 0009). */
  title?: string;
  markdown: string;
  /** Only ticked keys appear; absent means unticked. */
  checks: Record<string, boolean>;
  /** When the note was last written, or null for a date never written. */
  updatedAt: string | null;
  saved: boolean;
}

/**
 * One independent note (ADR 0009): the id-keyed item shape returned by the
 * item routes. It carries the same tick state and version as the legacy day
 * shape plus its stable `id`, optional `title` and `createdAt`.
 */
export interface NoteItem extends DayNote {
  id: string;
  title: string;
  createdAt: string;
}

export interface NewNoteInput {
  day: string;
  title?: string;
  markdown: string;
}

export interface NoteItemInput {
  title?: string;
  markdown?: string;
  baseUpdatedAt?: string | null;
}

export interface SaveNoteByIdOptions extends FetchDayOptions {
  title?: string;
  baseUpdatedAt?: string | null;
}

export interface DeleteNoteResult {
  deleted: true;
  id: string;
}

export interface FetchDayOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /**
   * Let the request outlive the page (the `pagehide` flush). The worker
   * transport already survives navigation; this is for the fetch fallback,
   * where `keepalive` is what keeps a closing tab's write in flight.
   */
  keepalive?: boolean;
}

export const IDEA_STATUSES = ['open', 'done', 'dropped'] as const;
export type IdeaStatus = (typeof IDEA_STATUSES)[number];

/** A candidate block that an idea produced on a day. */
export interface IdeaPick {
  blockId: string;
  day: string;
  startMin: number;
  endMin: number;
}

/**
 * An idea is not scheduled: a title, a body, a status, an action-taken line
 * that stays blank until something is actually done, a queue position and
 * short tags. Dropped ideas stay in the list, with the time and the reason.
 */
export interface Idea {
  id: string;
  title: string;
  body: string;
  status: IdeaStatus;
  actionTaken: string;
  /** 0 is the first slot: Q1 on screen. */
  qOrder: number;
  tags: string[];
  dropReason: string | null;
  createdAt: string;
  updatedAt: string;
  droppedAt: string | null;
  picks: IdeaPick[];
}

export interface IdeasPayload {
  ideas: Idea[];
  generatedAt: string;
}

/**
 * One line a person attached to an event. It is itself an event, never an edit
 * of the event it describes (ADR 0001).
 */
export interface LogAnnotation {
  id: string;
  at: string;
  text: string;
  /** The day's own clock, or the calendar date when written outside the day. */
  timeLabel: string;
  /** True for a wall time after midnight that belongs to the previous day. */
  afterMidnight: boolean;
  /** True when the instant is outside the day the log is for. */
  outOfDay: boolean;
}

/** The event an annotation explains, as the log row that carries it. */
export interface LogTarget {
  id: string;
  timeLabel: string;
  sentence: string;
}

/**
 * The Block or the Habit an event belongs to. Null for a fact that belongs to
 * neither — a note, a seal, an idea — because the row says what it is about
 * rather than inventing a subject for it.
 */
export interface LogSubject {
  kind: 'block' | 'habit';
  label: string;
}

/**
 * One row of the Log. `kind` is the glyph's fact: `system` is what the service
 * recorded, `annotation` is a line a person wrote about another event.
 */
export interface LogEntry {
  id: string;
  at: string;
  day: string;
  type: string;
  kind: 'system' | 'annotation';
  /** Who recorded the fact: the person (default) or a connected agent. */
  readonly actor?: 'user' | 'agent';
  timeLabel: string;
  afterMidnight: boolean;
  outOfDay: boolean;
  /** A readable sentence. The payload is never rendered as raw JSON. */
  sentence: string;
  /** The Block or Habit the fact belongs to, when it belongs to one. */
  subject: LogSubject | null;
  /** The latest annotation on this event, or null. Earlier ones stay as rows. */
  annotation: LogAnnotation | null;
  /** Set on an annotation row: the event it explains, when it is on this day. */
  target: LogTarget | null;
}

/** One day's event stream, ordered by `at` then insertion order. */
export interface DayLogPayload {
  date: string;
  dayStart: string;
  dayEnd: string;
  /** A sealed day reads normally; reading is not a change. */
  sealed: boolean;
  entries: LogEntry[];
  generatedAt: string;
}

export interface NewIdeaInput {
  title: string;
  body?: string;
  /** Written with the idea itself, in the same request. */
  tags?: string[];
}

export interface IdeaPatch {
  title?: string;
  body?: string;
  status?: IdeaStatus;
  actionTaken?: string;
  tags?: string[];
  /** Required when the status becomes `dropped`; ignored otherwise. */
  reason?: string;
}

export interface ReorderIdeasInput {
  /** Every idea id, in the new queue order; Q1 is index 0. */
  order: string[];
}

export interface PickIdeaInput {
  day: string;
  startMin?: number;
}

export interface PickIdeaResult {
  idea: Idea;
  block: DayBlock;
}

export const BACKLOG_CAUSES = ['missed', 'interrupted'] as const;
export type BacklogCause = (typeof BACKLOG_CAUSES)[number];

export const BACKLOG_STATUSES = ['open', 'rescheduled', 'done', 'dropped'] as const;
export type BacklogStatus = (typeof BACKLOG_STATUSES)[number];

/**
 * A block that ended without reaching done, carrying the cause that put it in
 * the queue and the note that says why it slipped. The note and the cause
 * belong to the item, so they survive a reschedule.
 */
export interface BacklogItem {
  id: string;
  blockId: string;
  cause: BacklogCause;
  note: string;
  status: BacklogStatus;
  day: string;
  startMin: number;
  endMin: number;
  title: string;
  enteredAt: string;
  updatedAt: string;
  resolvedAt: string | null;
  rescheduledBlockId: string | null;
  rescheduledDay: string | null;
  /** True only for do-late. A missed block completed late is still late. */
  late: boolean;
  dropReason: string | null;
}

/**
 * The queue plus the two figures the collapsed panel shows. `openCount` counts
 * only open items; `oldestOpenAgeDays` is null when the queue is empty, which
 * is not the same fact as zero days.
 */
export interface BacklogPayload {
  items: BacklogItem[];
  openCount: number;
  oldestOpenAgeDays: number | null;
  generatedAt: string;
}

export interface RescheduleBacklogInput {
  day: string;
  /** Optional; the service chooses the first free slot when it is absent. */
  startMin?: number;
}

export interface RescheduleBacklogResult {
  item: BacklogItem;
  block: DayBlock;
}

/**
 * A habit is a standing commitment, ticked per day. A tick is its own event,
 * never a block: the habit grid and the day's own bars are different facts and
 * one never moves the other.
 */
export interface Habit {
  id: string;
  title: string;
  order: number;
  /** Set when the habit was retired. A retired habit keeps its ticks. */
  retiredAt: string | null;
  /** The days this habit is ticked on inside the surface's window. */
  ticks: string[];
}

/**
 * One day on the habit grid. `scheduled` is what the streak judges: a day with
 * no blocks is off, and an off day is neither clean nor a failure.
 */
export interface HabitDay {
  day: string;
  scheduled: boolean;
  markedOff: boolean;
  sealed: boolean;
  clean: boolean;
  /** False when the day has not ended and still has blocks ahead of it. */
  judged: boolean;
  misses: number;
  /** Only ticked habits appear; an absent id is unticked. */
  ticks: Record<string, boolean>;
}

/**
 * The standing habit surface. The streak is derived by the service, not by the
 * page, so a cached read and a live read state the same number.
 */
export interface HabitsPayload {
  today: string;
  window: { from: string; to: string };
  habits: Habit[];
  days: HabitDay[];
  streak: { current: number; best: number };
  /**
   * The newest scheduled day the server could judge. It explains a zero
   * streak: either that day broke the run, or no day has been judged yet.
   */
  lastJudgedDay: string | null;
  generatedAt: string;
}

export interface NewHabitInput {
  title: string;
}

export interface HabitPatch {
  title?: string;
  retire?: true;
}

export interface HabitTickInput {
  habitId: string;
  day: string;
  ticked: boolean;
}

/**
 * The four answers the interruption sheet offers:
 *
 * - `reschedule` moves the running block to another slot;
 * - `backlog` records the cause `interrupted` and lets the person say why;
 * - `end` marks it interrupted and ends it without carrying it forward;
 * - `keep` leaves the running session alone and queues the urgent block behind
 *   it, to start when that session ends.
 */
export const INTERRUPT_RESOLUTIONS = ['reschedule', 'backlog', 'end', 'keep'] as const;
export type InterruptResolution = (typeof INTERRUPT_RESOLUTIONS)[number];

/** An urgent block waiting behind the session that is running now. */
export interface QueuedUrgent {
  queueId: string;
  sessionId: string;
  blockId: string;
  day: string;
  title: string;
}

/** Why the queued work did not start, when it did not. */
export type QueuedStartReason = 'block_missing' | 'day_sealed' | 'behind';

/** What happened to the queued urgent work when its session stopped. */
export interface QueuedStart {
  queueId: string;
  blockId: string;
  title: string;
  started: boolean;
  reason: QueuedStartReason | null;
}

/** The block that is running and would be displaced. */
export interface InterruptionRunning {
  blockId: string;
  title: string;
  day: string;
  startMin: number;
  endMin: number;
}

/**
 * What the service asks before urgent work takes over. The suggestion is a
 * default the person may edit; it is never applied by itself.
 */
export interface InterruptionPrompt {
  running: InterruptionRunning;
  urgent: { title: string; day: string; startMin: number; endMin: number };
  choices: InterruptResolution[];
  suggested: { day: string; startMin: number; endMin: number } | null;
}

export interface UrgentStartInput {
  title: string;
  /** Deduplicates a double submit; the service answers the first result. */
  interruptId: string;
  /** Planned duration in minutes (15-min grid multiple, defaults to 60). */
  durationMinutes?: number;
  /** The person's answer to the interruption question, when there was one. */
  answer?: InterruptResolution;
  /** For `reschedule`; absent asks the service for the suggested slot. */
  startMin?: number;
}

/** The start, the answer it recorded, and the day it produced. */
export interface UrgentResult {
  day: DayPayload;
  interruption: {
    resolution: 'start' | InterruptResolution;
    repeated: boolean;
    /** The queue entry a `backlog` or `end` answer wrote, if any. */
    backlogItem: BacklogItem | null;
    /** The wait a `keep` answer wrote, or the wait a retry already had. */
    queued: QueuedUrgent | null;
  };
}

export class DayRequestError extends Error {
  readonly status: number | null;
  readonly detail: string | null;
  /** The interruption question, when the service asked instead of writing. */
  readonly prompt: InterruptionPrompt | null;
  /** The planned block count on a refused Off-day mark, when the service gave one. */
  readonly blockCount: number | null;
  /** The service's machine error code, when it gave one. */
  readonly code: string | null;

  constructor(
    message: string,
    status: number | null = null,
    detail: string | null = null,
    prompt: InterruptionPrompt | null = null,
    blockCount: number | null = null,
    code: string | null = null,
  ) {
    super(message);
    this.name = 'DayRequestError';
    this.status = status;
    this.detail = detail;
    this.prompt = prompt;
    this.blockCount = blockCount;
    this.code = code;
  }
}

/**
 * A 4xx is the record answering, not the record being unreachable. The two
 * facts are different and every surface says which one happened, so the test
 * lives here once instead of in each caller.
 */
export function isRefused(error: unknown): boolean {
  return (
    error instanceof DayRequestError &&
    error.status !== null &&
    error.status >= 400 &&
    error.status < 500
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isOutcome(value: unknown): value is Outcome {
  return typeof value === 'string' && (OUTCOMES as readonly string[]).includes(value);
}

function clampCoverage(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function parseBlock(value: unknown): DayBlock | null {
  if (!isRecord(value)) return null;

  const { id, taskId, ideaId, day, startMin, endMin, title, conflict } = value;
  if (typeof id !== 'string' || typeof day !== 'string' || typeof title !== 'string') {
    return null;
  }
  if (!isFiniteNumber(startMin) || !isFiniteNumber(endMin)) return null;
  if (taskId !== null && typeof taskId !== 'string') return null;
  if (ideaId !== null && ideaId !== undefined && typeof ideaId !== 'string') return null;

  // A snapshot written before conflict marks or idea ids existed is still
  // readable: no mark, no idea. Outcome null is a real answer too: the block is
  // in progress or not due yet. A cached row from before coverage has both
  // coverage and outcome null, so the page can leave it unmarked.
  const coverage = isFiniteNumber(value.coverage) ? clampCoverage(value.coverage) : null;
  const outcome = isOutcome(value.outcome) ? value.outcome : null;

  return {
    id,
    taskId,
    ideaId: typeof ideaId === 'string' ? ideaId : null,
    day,
    startMin,
    endMin,
    title,
    // A snapshot written before conflict marks existed is still readable.
    conflict: typeof conflict === 'boolean' ? conflict : false,
    plannedMinutes: isFiniteNumber(value.plannedMinutes)
      ? value.plannedMinutes
      : Math.max(0, endMin - startMin),
    workedMinutes: isFiniteNumber(value.workedMinutes) ? value.workedMinutes : 0,
    coverage,
    outcome,
    ...(value.interrupted === true ? { interrupted: true } : {}),
    ...(value.urgent === true ? { urgent: true } : {}),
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
 * Validate the urgent work waiting behind a session. A malformed entry is
 * dropped rather than drawn: the banner would otherwise promise a start the
 * page cannot identify.
 */
function parseQueuedUrgent(value: unknown): QueuedUrgent | null {
  if (!isRecord(value)) return null;

  const { queueId, sessionId, blockId, day, title } = value;
  if (
    typeof queueId !== 'string' ||
    typeof sessionId !== 'string' ||
    typeof blockId !== 'string' ||
    typeof day !== 'string' ||
    typeof title !== 'string'
  ) {
    return null;
  }
  return { queueId, sessionId, blockId, day, title };
}

const QUEUED_START_REASONS: readonly QueuedStartReason[] = [
  'block_missing',
  'day_sealed',
  'behind',
];

/** Validate what happened to the queued work when its session stopped. */
function parseQueuedStart(value: unknown): QueuedStart | null {
  if (!isRecord(value)) return null;

  const { queueId, blockId, title, started, reason } = value;
  if (
    typeof queueId !== 'string' ||
    typeof blockId !== 'string' ||
    typeof title !== 'string' ||
    typeof started !== 'boolean'
  ) {
    return null;
  }
  if (
    reason !== null &&
    (typeof reason !== 'string' ||
      !(QUEUED_START_REASONS as readonly string[]).includes(reason))
  ) {
    return null;
  }
  return {
    queueId,
    blockId,
    title,
    started,
    reason: reason as QueuedStartReason | null,
  };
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

  const queuedUrgent = parseQueuedUrgent(value.queuedUrgent);
  const queuedStart = parseQueuedStart(value.queuedStart);

  return {
    date,
    dayStart,
    dayEnd,
    blocks: parsedBlocks,
    sessions: parsedSessions,
    openSession,
    ...(openSessionInvalid ? { openSessionInvalid: /** @type {true} */ (true) } : {}),
    ...(queuedUrgent ? { queuedUrgent } : {}),
    ...(queuedStart ? { queuedStart } : {}),
    sealed: value.sealed === true,
    markedOff: value.markedOff === true,
    stats: {
      plannedMinutes: stats.plannedMinutes,
      workedMinutes: stats.workedMinutes,
    },
    generatedAt,
  };
}

/**
 * Validate a week read from the service or from the snapshot. A week is exactly
 * seven days, Monday first; a payload with a different count is not a week the
 * board can draw, so it is rejected rather than padded or truncated.
 */
export function parseWeekPayload(value: unknown): WeekPayload | null {
  if (!isRecord(value)) return null;

  const { start, end, days, stats, generatedAt } = value;
  if (
    typeof start !== 'string' ||
    typeof end !== 'string' ||
    typeof generatedAt !== 'string' ||
    !Array.isArray(days) ||
    days.length !== 7 ||
    !isRecord(stats)
  ) {
    return null;
  }
  if (!isFiniteNumber(stats.plannedMinutes) || !isFiniteNumber(stats.workedMinutes)) {
    return null;
  }

  const parsedDays: WeekDay[] = [];
  for (const entry of days) {
    if (!isRecord(entry)) return null;
    const { day, sealed, blocks, stats: dayStats } = entry;
    if (typeof day !== 'string' || typeof sealed !== 'boolean') return null;
    if (!Array.isArray(blocks) || !isRecord(dayStats)) return null;
    if (
      !isFiniteNumber(dayStats.plannedMinutes) ||
      !isFiniteNumber(dayStats.workedMinutes)
    ) {
      return null;
    }

    const parsedBlocks: DayBlock[] = [];
    for (const item of blocks) {
      const block = parseBlock(item);
      if (!block) return null;
      parsedBlocks.push(block);
    }

    parsedDays.push({
      day,
      sealed,
      markedOff: entry.markedOff === true,
      blocks: parsedBlocks,
      stats: {
        plannedMinutes: dayStats.plannedMinutes,
        workedMinutes: dayStats.workedMinutes,
      },
    });
  }

  return {
    start,
    end,
    days: parsedDays,
    stats: {
      plannedMinutes: stats.plannedMinutes,
      workedMinutes: stats.workedMinutes,
    },
    generatedAt,
  };
}

/**
 * Validate a note read from the service or from a cached draft. Tick state is
 * reduced to the keys that are true, so a malformed entry cannot tick a box.
 */
export function parseNotePayload(value: unknown): DayNote | null {
  if (!isRecord(value)) return null;

  const { date, markdown, checks, updatedAt, saved } = value;
  if (typeof date !== 'string' || typeof markdown !== 'string') return null;
  if (updatedAt !== null && typeof updatedAt !== 'string') return null;
  if (typeof saved !== 'boolean') return null;

  const parsedChecks: Record<string, boolean> = {};
  if (isRecord(checks)) {
    for (const [key, checked] of Object.entries(checks)) {
      if (checked === true) parsedChecks[key] = true;
    }
  }

  return { date, markdown, checks: parsedChecks, updatedAt, saved };
}

/**
 * Validate one id-keyed note item read from the service. It is the legacy note
 * shape plus the stable id, title and creation time ADR 0009 adds.
 */
export function parseNoteItemPayload(value: unknown): NoteItem | null {
  const base = parseNotePayload(value);
  if (!base || !isRecord(value)) return null;
  const { id, title, createdAt } = value;
  if (typeof id !== 'string' || typeof title !== 'string' || typeof createdAt !== 'string') {
    return null;
  }
  return { ...base, id, title, createdAt };
}

/** Validate one row of the notes list (`GET /api/notes`). */
export function parseListedNotePayload(value: unknown): ListedNote | null {
  if (!isRecord(value)) return null;
  const { id, date, title, markdown, createdAt, updatedAt } = value;
  if (
    typeof id !== 'string' ||
    typeof date !== 'string' ||
    typeof title !== 'string' ||
    typeof markdown !== 'string' ||
    typeof createdAt !== 'string' ||
    typeof updatedAt !== 'string'
  ) {
    return null;
  }
  return { id, date, title, markdown, createdAt, updatedAt };
}

export async function fetchDay(
  date: string,
  options: FetchDayOptions = {},
): Promise<DayPayload> {
  const timeoutMs = readTimeoutMs(options.timeoutMs);
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

  const response = await call(`${SERVICE_BASE}/api/day/${encodeURIComponent(date)}`, {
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
/**
 * Read a JSON body. A body that is not JSON is a bad answer, not a network
 * failure: the service did answer, the page just cannot read it.
 */
async function readServiceJson(response: ServiceAnswer, what: string): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new DayRequestError(`Service answered with a malformed ${what}`);
  }
}

async function readErrorDetail(response: ServiceAnswer): Promise<string | null> {
  try {
    const body: unknown = await response.json();
    if (isRecord(body) && typeof body.detail === 'string') return body.detail;
  } catch {
    // No usable detail; the status is still the fact that matters.
  }
  return null;
}

/**
 * Read a refused answer once, so the detail and the interruption question
 * come from the same body. A malformed body leaves both absent.
 */
async function readErrorBody(
  response: ServiceAnswer,
): Promise<{
  detail: string | null;
  prompt: InterruptionPrompt | null;
  blockCount: number | null;
  code: string | null;
}> {
  try {
    const body: unknown = await response.json();
    if (!isRecord(body)) {
      return { detail: null, prompt: null, blockCount: null, code: null };
    }
    return {
      detail: typeof body.detail === 'string' ? body.detail : null,
      prompt: parseInterruptionPrompt(body.prompt),
      blockCount: isFiniteNumber(body.blockCount) ? body.blockCount : null,
      code: typeof body.error === 'string' ? body.error : null,
    };
  } catch {
    return { detail: null, prompt: null, blockCount: null, code: null };
  }
}

/** The Off-day toggle body: mark/resume and whether planned blocks move. */
export interface SetDayOffInput {
  off: boolean;
  movePlannedToBacklog?: boolean;
}

/** The answer to toggling a day Off: the day payload plus how many blocks moved. */
export interface SetDayOffResult extends DayPayload {
  movedToBacklog: number;
}

export async function setDayOff(
  day: string,
  input: SetDayOffInput,
  options: FetchDayOptions = {},
): Promise<SetDayOffResult> {
  const response = await call(
    `${SERVICE_BASE}/api/day/${encodeURIComponent(day)}/off`,
    {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
      cache: 'no-store',
      signal: signalFor(options, 'write'),
    },
  );

  if (!response.ok) {
    const failure = await readErrorBody(response);
    throw new DayRequestError(
      `Service answered ${response.status}`,
      response.status,
      failure.detail,
      failure.prompt,
      failure.blockCount,
      failure.code,
    );
  }

  const body = await readServiceJson(response, 'off-day result');
  const payload = parseDayPayload(body);
  if (!payload) {
    throw new DayRequestError('Service answered with a malformed off-day result');
  }
  return {
    ...payload,
    movedToBacklog:
      isRecord(body) && isFiniteNumber(body.movedToBacklog) ? body.movedToBacklog : 0,
  };
}

/**
 * The deadline for one call.
 *
 * A read gives up after `readTimeoutMs`: worker cold-start headroom over the
 * worker, the shorter `REQUEST_TIMEOUT_MS` over HTTP. It changes nothing, and
 * asking again is free. A write does not, unless the caller names `timeoutMs`.
 * Abandoning the promise does not cancel the request in the worker, so a write
 * that "timed out" may still commit — and the page, believing it failed,
 * invites the retry that writes it twice. The caller's own signal still aborts
 * either way.
 */
function signalFor(
  options: FetchDayOptions,
  kind: 'read' | 'write' = 'read',
): AbortSignal | null {
  const timeoutMs =
    kind === 'write' ? (options.timeoutMs ?? null) : readTimeoutMs(options.timeoutMs);
  const timeout = timeoutMs === null ? null : AbortSignal.timeout(timeoutMs);
  if (timeout === null) return options.signal ?? null;
  return options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
}

async function requestBlock(
  url: string,
  method: 'POST' | 'PATCH',
  body: NewBlockInput | BlockPatch,
  options: FetchDayOptions,
): Promise<DayBlock> {
  const response = await call(url, {
    method,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    cache: 'no-store',
    signal: signalFor(options, 'write'),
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
 * Remove a block. The service appends `block_removed` and drops the
 * projection row; nothing is hard-deleted, so the log still shows the
 * removal and says what was removed. The answer is the removed block's
 * snapshot. A running block is refused (409) rather than removed under its
 * session.
 */
export async function removeBlock(
  id: string,
  options: FetchDayOptions = {},
): Promise<DayBlock> {
  const response = await call(
    `${SERVICE_BASE}/api/blocks/${encodeURIComponent(id)}`,
    {
      method: 'DELETE',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      cache: 'no-store',
      signal: signalFor(options, 'write'),
    },
  );

  if (!response.ok) {
    throw new DayRequestError(
      `Service answered ${response.status}`,
      response.status,
      await readErrorDetail(response),
    );
  }

  const block = parseBlock(await response.json());
  if (!block) {
    throw new DayRequestError('Service answered with a malformed removed block');
  }
  return block;
}

/**
 * Undo a removal. The service appends `block_restored` from the removal's own
 * snapshot and puts the projection row back; the answer is the restored
 * block with its derived facts.
 */
export async function restoreBlock(
  id: string,
  options: FetchDayOptions = {},
): Promise<DayBlock> {
  const response = await call(
    `${SERVICE_BASE}/api/blocks/${encodeURIComponent(id)}/restore`,
    {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      cache: 'no-store',
      signal: signalFor(options, 'write'),
    },
  );

  if (!response.ok) {
    throw new DayRequestError(
      `Service answered ${response.status}`,
      response.status,
      await readErrorDetail(response),
    );
  }

  const block = parseBlock(await response.json());
  if (!block) {
    throw new DayRequestError('Service answered with a malformed restored block');
  }
  return block;
}

/**
 * Duplicate a block. The service appends a fresh `block_created` with a new
 * id and the same day, window and title; the answer is the new block.
 */
export async function duplicateBlock(
  id: string,
  options: FetchDayOptions = {},
): Promise<DayBlock> {
  const response = await call(
    `${SERVICE_BASE}/api/blocks/${encodeURIComponent(id)}/duplicate`,
    {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      cache: 'no-store',
      signal: signalFor(options, 'write'),
    },
  );

  if (!response.ok) {
    throw new DayRequestError(
      `Service answered ${response.status}`,
      response.status,
      await readErrorDetail(response),
    );
  }

  const block = parseBlock(await response.json());
  if (!block) {
    throw new DayRequestError('Service answered with a malformed duplicated block');
  }
  return block;
}

/** Read the week that contains `date`; the answer is always Monday to Sunday. */
export async function fetchWeek(
  date: string,
  options: FetchDayOptions = {},
): Promise<WeekPayload> {
  const response = await call(`${SERVICE_BASE}/api/week/${encodeURIComponent(date)}`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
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

  const payload = parseWeekPayload(await readServiceJson(response, 'week payload'));
  if (!payload) {
    throw new DayRequestError('Service answered with a malformed week payload');
  }
  return payload;
}

/**
 * Validate a month read from the service or from the snapshot. A month whose
 * shape cannot be read is rejected whole rather than drawn half: a grid the page
 * cannot trust is a grid that would lie about a day.
 */
export function parseMonthPayload(value: unknown): MonthPayload | null {
  if (!isRecord(value)) return null;

  const { month, days, stats, generatedAt } = value;
  if (typeof month !== 'string' || typeof generatedAt !== 'string') return null;
  if (!Array.isArray(days) || days.length === 0 || days.length % 7 !== 0) return null;
  if (!isRecord(stats)) return null;
  if (
    !isFiniteNumber(stats.plannedMinutes) ||
    !isFiniteNumber(stats.workedMinutes) ||
    !isFiniteNumber(stats.slips) ||
    !isFiniteNumber(stats.plannedDays)
  ) {
    return null;
  }

  const firstRecordedDay =
    value.firstRecordedDay === null || value.firstRecordedDay === undefined
      ? null
      : typeof value.firstRecordedDay === 'string'
        ? value.firstRecordedDay
        : undefined;
  if (firstRecordedDay === undefined) return null;

  const parsedDays: MonthDay[] = [];
  for (const entry of days) {
    if (!isRecord(entry)) return null;
    const { sealed, hasNote, slips, stats: dayStats } = entry;
    if (typeof entry.day !== 'string') return null;
    if (typeof sealed !== 'boolean' || typeof hasNote !== 'boolean') return null;
    if (!isFiniteNumber(slips) || !isRecord(dayStats)) return null;
    if (!isFiniteNumber(dayStats.plannedMinutes) || !isFiniteNumber(dayStats.workedMinutes)) {
      return null;
    }

    parsedDays.push({
      day: entry.day,
      // A day the service answered for is known; the page marks the rest.
      known: true,
      sealed,
      markedOff: entry.markedOff === true,
      hasNote,
      slips,
      stats: {
        plannedMinutes: dayStats.plannedMinutes,
        workedMinutes: dayStats.workedMinutes,
      },
    });
  }

  return {
    month,
    days: parsedDays,
    stats: {
      plannedMinutes: stats.plannedMinutes,
      workedMinutes: stats.workedMinutes,
      slips: stats.slips,
      plannedDays: stats.plannedDays,
    },
    firstRecordedDay,
    generatedAt,
    known: true,
  };
}

/** Read the month that contains `dayKey`; the answer is whole weeks around it. */
export async function fetchMonth(
  dayKey: string,
  options: FetchDayOptions = {},
): Promise<MonthPayload> {
  const response = await call(`${SERVICE_BASE}/api/month/${encodeURIComponent(dayKey)}`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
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

  const payload = parseMonthPayload(await readServiceJson(response, 'month payload'));
  if (!payload) {
    throw new DayRequestError('Service answered with a malformed month payload');
  }
  return payload;
}

/**
 * Copy one day's plan onto another as fresh, editable blocks. The service
 * writes one `block_created` per copy and refuses a sealed or identical day.
 */
export async function copyDayPlan(
  from: string,
  to: string,
  options: FetchDayOptions = {},
): Promise<CopyDayResult> {
  const response = await call(
    `${SERVICE_BASE}/api/day/${encodeURIComponent(from)}/copy`,
    {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ to }),
      cache: 'no-store',
      signal: signalFor(options, 'write'),
    },
  );

  if (!response.ok) {
    throw new DayRequestError(
      `Service answered ${response.status}`,
      response.status,
      await readErrorDetail(response),
    );
  }

  const body = await readServiceJson(response, 'copy result');
  if (!isRecord(body) || !Array.isArray(body.blocks)) {
    throw new DayRequestError('Service answered with a malformed copy result');
  }
  if (
    typeof body.from !== 'string' ||
    typeof body.day !== 'string' ||
    !isFiniteNumber(body.copied)
  ) {
    throw new DayRequestError('Service answered with a malformed copy result');
  }

  const blocks: DayBlock[] = [];
  for (const entry of body.blocks) {
    const block = parseBlock(entry);
    if (!block) {
      throw new DayRequestError('Service answered with a malformed copy result');
    }
    blocks.push(block);
  }

  return { from: body.from, day: body.day, blocks, copied: body.copied };
}

/**
 * Move one block to another day, keeping its window. The service records the
 * move as `block_moved` on both days it touches.
 */
export async function moveBlockToDay(
  id: string,
  day: string,
  options: FetchDayOptions = {},
): Promise<DayBlock> {
  const response = await call(
    `${SERVICE_BASE}/api/blocks/${encodeURIComponent(id)}/move`,
    {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ day }),
      cache: 'no-store',
      signal: signalFor(options, 'write'),
    },
  );

  if (!response.ok) {
    throw new DayRequestError(
      `Service answered ${response.status}`,
      response.status,
      await readErrorDetail(response),
    );
  }

  const block = parseBlock(await readServiceJson(response, 'moved block'));
  if (!block) {
    throw new DayRequestError('Service answered with a malformed moved block');
  }
  return block;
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
  const response = await call(
    `${SERVICE_BASE}/api/blocks/${encodeURIComponent(id)}/${action}`,
    {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      cache: 'no-store',
      signal: signalFor(options, 'write'),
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

/**
 * Validate an idea read from the service or from the snapshot. A status
 * outside the allowed set makes the whole idea unusable; the page would
 * otherwise draw a fourth state it has no words for.
 */
export function parseIdea(value: unknown): Idea | null {
  if (!isRecord(value)) return null;

  const {
    id,
    title,
    body,
    status,
    actionTaken,
    qOrder,
    tags,
    dropReason,
    createdAt,
    updatedAt,
    droppedAt,
    picks,
  } = value;
  if (
    typeof id !== 'string' ||
    typeof title !== 'string' ||
    typeof body !== 'string' ||
    typeof actionTaken !== 'string' ||
    typeof createdAt !== 'string' ||
    typeof updatedAt !== 'string'
  ) {
    return null;
  }
  if (status !== 'open' && status !== 'done' && status !== 'dropped') return null;
  if (droppedAt !== null && typeof droppedAt !== 'string') return null;
  if (dropReason !== undefined && dropReason !== null && typeof dropReason !== 'string') {
    return null;
  }

  const parsedTags: string[] = [];
  if (tags !== undefined) {
    if (!Array.isArray(tags)) return null;
    for (const tag of tags) {
      if (typeof tag !== 'string') return null;
      parsedTags.push(tag);
    }
  }

  const parsedPicks: IdeaPick[] = [];
  if (picks !== undefined) {
    if (!Array.isArray(picks)) return null;
    for (const entry of picks) {
      if (!isRecord(entry)) return null;
      const { blockId, day, startMin, endMin } = entry;
      if (typeof blockId !== 'string' || typeof day !== 'string') return null;
      if (!isFiniteNumber(startMin) || !isFiniteNumber(endMin)) return null;
      parsedPicks.push({ blockId, day, startMin, endMin });
    }
  }

  return {
    id,
    title,
    body,
    status,
    actionTaken,
    // A snapshot written before the queue existed carries no qOrder; reading it
    // as 0 keeps the cached list readable until the next confirmed read.
    qOrder: isFiniteNumber(qOrder) ? qOrder : 0,
    tags: parsedTags,
    dropReason: typeof dropReason === 'string' ? dropReason : null,
    createdAt,
    updatedAt,
    droppedAt,
    picks: parsedPicks,
  };
}

export function parseIdeasPayload(value: unknown): IdeasPayload | null {
  if (!isRecord(value)) return null;

  const { ideas, generatedAt } = value;
  if (!Array.isArray(ideas) || typeof generatedAt !== 'string') return null;

  const parsed: Idea[] = [];
  for (const entry of ideas) {
    const idea = parseIdea(entry);
    if (!idea) return null;
    parsed.push(idea);
  }

  return { ideas: parsed, generatedAt };
}

function parseLogAnnotation(value: unknown): LogAnnotation | null {
  if (!isRecord(value)) return null;

  const { id, at, text, timeLabel, afterMidnight, outOfDay } = value;
  if (
    typeof id !== 'string' ||
    typeof at !== 'string' ||
    typeof text !== 'string' ||
    typeof timeLabel !== 'string'
  ) {
    return null;
  }
  if (typeof afterMidnight !== 'boolean' || typeof outOfDay !== 'boolean') return null;

  return { id, at, text, timeLabel, afterMidnight, outOfDay };
}

function parseLogTarget(value: unknown): LogTarget | null {
  if (!isRecord(value)) return null;

  const { id, timeLabel, sentence } = value;
  if (typeof id !== 'string' || typeof timeLabel !== 'string' || typeof sentence !== 'string') {
    return null;
  }
  return { id, timeLabel, sentence };
}

/**
 * A subject is decoration beside a sentence that already carries the fact, so
 * a malformed one reads as "belongs to nothing" rather than making the whole
 * row unreadable. A snapshot written before subjects existed has none.
 */
function parseLogSubject(value: unknown): LogSubject | null {
  if (!isRecord(value)) return null;

  const { kind, label } = value;
  if ((kind !== 'block' && kind !== 'habit') || typeof label !== 'string') return null;
  return { kind, label };
}

/**
 * Validate one log row read from the service or from the snapshot. A malformed
 * row makes the payload unreadable rather than rendering half a fact: a row
 * the page cannot read is not an event it can show.
 */
export function parseLogEntry(value: unknown): LogEntry | null {
  if (!isRecord(value)) return null;

  const { id, at, day, type, kind, timeLabel, afterMidnight, outOfDay, sentence } = value;
  if (
    typeof id !== 'string' ||
    typeof at !== 'string' ||
    typeof day !== 'string' ||
    typeof type !== 'string' ||
    typeof timeLabel !== 'string' ||
    typeof sentence !== 'string'
  ) {
    return null;
  }
  if (kind !== 'system' && kind !== 'annotation') return null;
  if (typeof afterMidnight !== 'boolean' || typeof outOfDay !== 'boolean') return null;

  const annotation =
    value.annotation === null || value.annotation === undefined
      ? null
      : parseLogAnnotation(value.annotation);
  if (value.annotation !== null && value.annotation !== undefined && !annotation) return null;

  const target =
    value.target === null || value.target === undefined ? null : parseLogTarget(value.target);
  if (value.target !== null && value.target !== undefined && !target) return null;

  const actor =
    value.actor === 'agent' || value.actor === 'user' ? value.actor : undefined;

  return {
    id,
    at,
    day,
    type,
    kind,
    ...(actor !== undefined ? { actor } : {}),
    timeLabel,
    afterMidnight,
    outOfDay,
    sentence,
    subject: parseLogSubject(value.subject),
    annotation,
    target,
  };
}

/**
 * Validate a day's log. A snapshot written before the log existed has no shape
 * this accepts; the drawer falls back to "reading" rather than inventing rows.
 */
export function parseDayLogPayload(value: unknown): DayLogPayload | null {
  if (!isRecord(value)) return null;

  const { date, dayStart, dayEnd, entries, generatedAt } = value;
  if (
    typeof date !== 'string' ||
    typeof dayStart !== 'string' ||
    typeof dayEnd !== 'string' ||
    typeof generatedAt !== 'string' ||
    !Array.isArray(entries)
  ) {
    return null;
  }

  const parsed: LogEntry[] = [];
  for (const entry of entries) {
    const row = parseLogEntry(entry);
    if (!row) return null;
    parsed.push(row);
  }

  return {
    date,
    dayStart,
    dayEnd,
    sealed: value.sealed === true,
    entries: parsed,
    generatedAt,
  };
}

function parsePickResult(value: unknown): PickIdeaResult | null {
  if (!isRecord(value)) return null;
  const idea = parseIdea(value.idea);
  const block = parseBlock(value.block);
  if (!idea || !block) return null;
  return { idea, block };
}

/** Read every idea, dropped ones included. The panel sorts them for display. */
export async function fetchIdeas(options: FetchDayOptions = {}): Promise<IdeasPayload> {
  const response = await call(`${SERVICE_BASE}/api/ideas`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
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

  const payload = parseIdeasPayload(await readServiceJson(response, 'ideas payload'));
  if (!payload) {
    throw new DayRequestError('Service answered with a malformed ideas payload');
  }
  return payload;
}

async function requestIdea(
  url: string,
  method: 'POST' | 'PATCH',
  body: NewIdeaInput | IdeaPatch,
  options: FetchDayOptions,
): Promise<Idea> {
  const response = await call(url, {
    method,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    cache: 'no-store',
    signal: signalFor(options, 'write'),
  });

  if (!response.ok) {
    throw new DayRequestError(
      `Service answered ${response.status}`,
      response.status,
      await readErrorDetail(response),
    );
  }

  const idea = parseIdea(await readServiceJson(response, 'idea'));
  if (!idea) throw new DayRequestError('Service answered with a malformed idea');
  return idea;
}

/** Create an idea. The service writes idea_created and returns the projection. */
export function createIdea(
  input: NewIdeaInput,
  options: FetchDayOptions = {},
): Promise<Idea> {
  return requestIdea(`${SERVICE_BASE}/api/ideas`, 'POST', input, options);
}

/** Edit the text, the status or the action-taken line of one idea. */
export function patchIdea(
  id: string,
  patch: IdeaPatch,
  options: FetchDayOptions = {},
): Promise<Idea> {
  return requestIdea(
    `${SERVICE_BASE}/api/ideas/${encodeURIComponent(id)}`,
    'PATCH',
    patch,
    options,
  );
}

/**
 * Move an idea in the queue. The body carries the whole queue in order, so a
 * move is one write; the answer is the re-read list in its new order.
 */
export async function reorderIdeas(
  input: ReorderIdeasInput,
  options: FetchDayOptions = {},
): Promise<IdeasPayload> {
  const response = await call(`${SERVICE_BASE}/api/ideas/reorder`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
    cache: 'no-store',
    signal: signalFor(options, 'write'),
  });

  if (!response.ok) {
    throw new DayRequestError(
      `Service answered ${response.status}`,
      response.status,
      await readErrorDetail(response),
    );
  }

  const payload = parseIdeasPayload(await readServiceJson(response, 'ideas payload'));
  if (!payload) {
    throw new DayRequestError('Service answered with a malformed ideas payload');
  }
  return payload;
}

/**
 * Pick an open idea into a day as a candidate block. Without `startMin` the
 * service chooses the first free 30-minute slot from 09:00.
 */
export async function pickIdea(
  id: string,
  input: PickIdeaInput,
  options: FetchDayOptions = {},
): Promise<PickIdeaResult> {
  const response = await call(
    `${SERVICE_BASE}/api/ideas/${encodeURIComponent(id)}/pick`,
    {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
      cache: 'no-store',
      signal: signalFor(options, 'write'),
    },
  );

  if (!response.ok) {
    throw new DayRequestError(
      `Service answered ${response.status}`,
      response.status,
      await readErrorDetail(response),
    );
  }

  const result = parsePickResult(await readServiceJson(response, 'pick result'));
  if (!result) {
    throw new DayRequestError('Service answered with a malformed pick result');
  }
  return result;
}

/**
 * Notes live behind the same service as everything else. Every write answers
 * with the whole note, so the drawer renders the service's state rather than
 * its own reconstruction.
 */
async function requestNote(
  date: string,
  suffix: '' | '/checks',
  init: { method: 'GET' | 'PUT' | 'POST'; body?: unknown },
  options: FetchDayOptions,
): Promise<DayNote> {
  const response = await call(
    `${SERVICE_BASE}/api/notes/${encodeURIComponent(date)}${suffix}`,
    {
      method: init.method,
      headers:
        init.body === undefined
          ? { Accept: 'application/json' }
          : { Accept: 'application/json', 'Content-Type': 'application/json' },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      cache: 'no-store',
      signal: signalFor(options, init.method === 'GET' ? 'read' : 'write'),
    },
  );

  if (!response.ok) {
    throw new DayRequestError(
      `Service answered ${response.status}`,
      response.status,
      await readErrorDetail(response),
    );
  }

  const note = parseNotePayload(await response.json());
  if (!note) {
    throw new DayRequestError('Service answered with a malformed note');
  }
  return note;
}

/** Read one date's note. A date never written answers an empty, unsaved note. */
export function fetchNote(date: string, options: FetchDayOptions = {}): Promise<DayNote> {
  return requestNote(date, '', { method: 'GET' }, options);
}

/** A note save, optionally based on the version it read. */
export interface SaveNoteOptions extends FetchDayOptions {
  /**
   * The note's `updatedAt` this edit was based on (`null` for a note that did
   * not exist). When set, the service refuses the write if the note has moved
   * on, instead of overwriting the newer text.
   */
  baseUpdatedAt?: string | null;
}

/**
 * Save the note text. This is an edit of the one note for that date; tick state
 * is untouched on the service, which is what keeps an edit from dropping boxes.
 * With `baseUpdatedAt`, the write is refused (409) when another tab or the
 * drawer committed in between.
 */
export function saveNote(
  date: string,
  markdown: string,
  options: SaveNoteOptions = {},
): Promise<DayNote> {
  const { baseUpdatedAt, ...fetchOptions } = options;
  return requestNote(
    date,
    '',
    {
      method: 'PUT',
      body: baseUpdatedAt === undefined ? { markdown } : { markdown, baseUpdatedAt },
    },
    fetchOptions,
  );
}

/** Store or clear one checkbox line's tick, separately from the text. */
export function setNoteCheck(
  date: string,
  key: string,
  checked: boolean,
  options: FetchDayOptions = {},
): Promise<DayNote> {
  return requestNote(date, '/checks', { method: 'POST', body: { key, checked } }, options);
}

/**
 * One id-keyed note request. Every item route answers the whole note item,
 * so the caller renders the service's state rather than reconstructing it.
 */
async function requestNoteItem(
  path: string,
  init: { method: 'GET' | 'PUT' | 'PATCH' | 'POST'; body?: unknown },
  options: FetchDayOptions,
): Promise<NoteItem> {
  const response = await call(`${SERVICE_BASE}${path}`, {
    method: init.method,
    headers:
      init.body === undefined
        ? { Accept: 'application/json' }
        : { Accept: 'application/json', 'Content-Type': 'application/json' },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    cache: 'no-store',
    signal: signalFor(options, init.method === 'GET' ? 'read' : 'write'),
  });

  if (!response.ok) {
    const failure = await readErrorBody(response);
    throw new DayRequestError(
      `Service answered ${response.status}`,
      response.status,
      failure.detail,
      failure.prompt,
      failure.blockCount,
      failure.code,
    );
  }

  const note = parseNoteItemPayload(await response.json());
  if (!note) {
    throw new DayRequestError('Service answered with a malformed note');
  }
  return note;
}

/** Read one note by its id. */
export function fetchNoteById(
  id: string,
  options: FetchDayOptions = {},
): Promise<NoteItem> {
  return requestNoteItem(`/api/notes/items/${encodeURIComponent(id)}`, { method: 'GET' }, options);
}

/** Create a new independent note on a day. */
export async function createNote(
  input: NewNoteInput,
  options: FetchDayOptions = {},
): Promise<NoteItem> {
  const body: Record<string, unknown> = { day: input.day, markdown: input.markdown };
  if (input.title !== undefined) body.title = input.title;
  const response = await call(`${SERVICE_BASE}/api/notes`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    cache: 'no-store',
    signal: signalFor(options, 'write'),
  });

  if (!response.ok) {
    const failure = await readErrorBody(response);
    throw new DayRequestError(
      `Service answered ${response.status}`,
      response.status,
      failure.detail,
      failure.prompt,
      failure.blockCount,
      failure.code,
    );
  }

  const raw = await readServiceJson(response, 'note');
  const candidate = isRecord(raw) && isRecord(raw.note) ? raw.note : raw;
  const note = parseNoteItemPayload(candidate);
  if (!note) {
    throw new DayRequestError('Service answered with a malformed note');
  }
  return note;
}

/**
 * Edit one note by id. Accepts either `(id, markdown, options)` matching the
 * legacy `saveNote`, or `(id, { title?, markdown?, baseUpdatedAt? }, options)`.
 */
export function saveNoteById(
  id: string,
  markdownOrInput: string | NoteItemInput,
  options: SaveNoteByIdOptions = {},
): Promise<NoteItem> {
  let body: Record<string, unknown>;
  let fetchOptions: FetchDayOptions;
  if (typeof markdownOrInput === 'string') {
    const { title, baseUpdatedAt, ...rest } = options;
    body = { markdown: markdownOrInput };
    if (title !== undefined) body.title = title;
    if (baseUpdatedAt !== undefined) body.baseUpdatedAt = baseUpdatedAt;
    fetchOptions = rest;
  } else {
    body = {};
    if (markdownOrInput.title !== undefined) body.title = markdownOrInput.title;
    if (markdownOrInput.markdown !== undefined) body.markdown = markdownOrInput.markdown;
    if (markdownOrInput.baseUpdatedAt !== undefined) {
      body.baseUpdatedAt = markdownOrInput.baseUpdatedAt;
    }
    fetchOptions = options;
  }
  return requestNoteItem(
    `/api/notes/items/${encodeURIComponent(id)}`,
    { method: 'PUT', body },
    fetchOptions,
  );
}

/** Delete one note and its checkbox state. The log keeps a note_deleted fact. */
export async function deleteNoteById(
  id: string,
  options: FetchDayOptions = {},
): Promise<DeleteNoteResult> {
  const response = await call(`${SERVICE_BASE}/api/notes/items/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    cache: 'no-store',
    signal: signalFor(options, 'write'),
  });

  if (!response.ok) {
    const failure = await readErrorBody(response);
    throw new DayRequestError(
      `Service answered ${response.status}`,
      response.status,
      failure.detail,
      failure.prompt,
      failure.blockCount,
      failure.code,
    );
  }

  const body = await readServiceJson(response, 'note deletion');
  if (!isRecord(body) || body.deleted !== true || typeof body.id !== 'string') {
    throw new DayRequestError('Service answered with a malformed note deletion');
  }
  return { deleted: true, id: body.id };
}

/** Store or clear one checkbox line's tick on one note, by note id. */
export function toggleNoteCheck(
  noteId: string,
  key: string,
  checked: boolean,
  options: FetchDayOptions = {},
): Promise<NoteItem> {
  return requestNoteItem(
    `/api/notes/items/${encodeURIComponent(noteId)}/checks`,
    { method: 'POST', body: { key, checked } },
    options,
  );
}

/**
 * A backlog item read from the service or from the snapshot. An unknown cause
 * or status makes the whole item unusable: the page would otherwise draw a
 * fourth state it has no words for.
 */
export function parseBacklogItem(value: unknown): BacklogItem | null {
  if (!isRecord(value)) return null;

  const {
    id,
    blockId,
    cause,
    note,
    status,
    day,
    startMin,
    endMin,
    title,
    enteredAt,
    updatedAt,
    resolvedAt,
    rescheduledBlockId,
    rescheduledDay,
    late,
    dropReason,
  } = value;

  if (
    typeof id !== 'string' ||
    typeof blockId !== 'string' ||
    typeof note !== 'string' ||
    typeof day !== 'string' ||
    typeof title !== 'string' ||
    typeof enteredAt !== 'string' ||
    typeof updatedAt !== 'string'
  ) {
    return null;
  }
  if (!isFiniteNumber(startMin) || !isFiniteNumber(endMin)) return null;
  if (typeof cause !== 'string' || !(BACKLOG_CAUSES as readonly string[]).includes(cause)) {
    return null;
  }
  if (
    typeof status !== 'string' ||
    !(BACKLOG_STATUSES as readonly string[]).includes(status)
  ) {
    return null;
  }

  const nullableString = (entry: unknown): string | null | undefined =>
    entry === null || entry === undefined ? null : typeof entry === 'string' ? entry : undefined;

  const resolved = nullableString(resolvedAt);
  const rescheduledBlock = nullableString(rescheduledBlockId);
  const rescheduledOn = nullableString(rescheduledDay);
  const drop = nullableString(dropReason);
  if (
    resolved === undefined ||
    rescheduledBlock === undefined ||
    rescheduledOn === undefined ||
    drop === undefined
  ) {
    return null;
  }

  return {
    id,
    blockId,
    cause: cause as BacklogCause,
    note,
    status: status as BacklogStatus,
    day,
    startMin,
    endMin,
    title,
    enteredAt,
    updatedAt,
    resolvedAt: resolved,
    rescheduledBlockId: rescheduledBlock,
    rescheduledDay: rescheduledOn,
    late: late === true,
    dropReason: drop,
  };
}

export function parseBacklogPayload(value: unknown): BacklogPayload | null {
  if (!isRecord(value)) return null;

  const { items, openCount, oldestOpenAgeDays, generatedAt } = value;
  if (!Array.isArray(items)) return null;
  if (typeof generatedAt !== 'string') return null;
  if (!isFiniteNumber(openCount)) return null;
  if (oldestOpenAgeDays !== null && !isFiniteNumber(oldestOpenAgeDays)) return null;

  const parsed: BacklogItem[] = [];
  for (const entry of items) {
    const item = parseBacklogItem(entry);
    if (!item) return null;
    parsed.push(item);
  }

  return { items: parsed, openCount, oldestOpenAgeDays, generatedAt };
}

async function readBacklogPayload(
  response: ServiceAnswer,
  what: string,
): Promise<BacklogPayload> {
  const payload = parseBacklogPayload(await readServiceJson(response, what));
  if (!payload) throw new DayRequestError(`Service answered with a malformed ${what}`);
  return payload;
}

/**
 * Read the queue. Resolved items are included: dropping and completing are
 * recorded decisions, and the item stays traceable afterwards.
 */
export async function fetchBacklog(
  options: FetchDayOptions = {},
): Promise<BacklogPayload> {
  const response = await call(`${SERVICE_BASE}/api/backlog`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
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

  return readBacklogPayload(response, 'backlog payload');
}

/**
 * Enter every block on the day whose window ended unstarted, with cause missed,
 * and answer the queue. Running it twice changes nothing, so a page load may
 * sweep the day it shows.
 */
export async function sweepBacklog(
  day: string,
  options: FetchDayOptions = {},
): Promise<BacklogPayload> {
  const response = await call(
    `${SERVICE_BASE}/api/day/${encodeURIComponent(day)}/backlog`,
    {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      cache: 'no-store',
      signal: signalFor(options, 'write'),
    },
  );

  if (!response.ok) {
    throw new DayRequestError(
      `Service answered ${response.status}`,
      response.status,
      await readErrorDetail(response),
    );
  }

  return readBacklogPayload(response, 'backlog payload');
}

async function requestBacklogItem(
  url: string,
  method: 'POST' | 'PATCH',
  body: unknown,
  options: FetchDayOptions,
): Promise<BacklogItem> {
  const response = await call(url, {
    method,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    cache: 'no-store',
    ...(options.keepalive ? { keepalive: true } : {}),
    signal: signalFor(options, 'write'),
  });

  if (!response.ok) {
    throw new DayRequestError(
      `Service answered ${response.status}`,
      response.status,
      await readErrorDetail(response),
    );
  }

  const item = parseBacklogItem(await readServiceJson(response, 'backlog item'));
  if (!item) throw new DayRequestError('Service answered with a malformed backlog item');
  return item;
}

/** Save the item's short note: why it is in the queue. */
export function saveBacklogNote(
  id: string,
  note: string,
  options: FetchDayOptions = {},
): Promise<BacklogItem> {
  return requestBacklogItem(
    `${SERVICE_BASE}/api/backlog/${encodeURIComponent(id)}`,
    'PATCH',
    { note },
    options,
  );
}

/**
 * Reschedule an open item onto a day. Without `startMin` the service picks the
 * first free slot of the item's length. The answer carries the new block.
 */
export async function rescheduleBacklogItem(
  id: string,
  input: RescheduleBacklogInput,
  options: FetchDayOptions = {},
): Promise<RescheduleBacklogResult> {
  const response = await call(
    `${SERVICE_BASE}/api/backlog/${encodeURIComponent(id)}/reschedule`,
    {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
      cache: 'no-store',
      signal: signalFor(options, 'write'),
    },
  );

  if (!response.ok) {
    throw new DayRequestError(
      `Service answered ${response.status}`,
      response.status,
      await readErrorDetail(response),
    );
  }

  const body = await readServiceJson(response, 'reschedule result');
  if (!isRecord(body)) {
    throw new DayRequestError('Service answered with a malformed reschedule result');
  }
  const item = parseBacklogItem(body.item);
  const block = parseBlock(body.block);
  if (!item || !block) {
    throw new DayRequestError('Service answered with a malformed reschedule result');
  }
  return { item, block };
}

/** Drop the item with a reason. The row stays; only its status changes. */
export function dropBacklogItem(
  id: string,
  reason: string,
  options: FetchDayOptions = {},
): Promise<BacklogItem> {
  return requestBacklogItem(
    `${SERVICE_BASE}/api/backlog/${encodeURIComponent(id)}/drop`,
    'POST',
    { reason },
    options,
  );
}

/**
 * Put a block in the backlog with the cause the service derives. A block an
 * item was rescheduled from reopens that same item, note and all, so dropping
 * it here is the round trip back. The answer is the item.
 */
export async function interruptBlock(
  id: string,
  options: FetchDayOptions = {},
): Promise<BacklogItem> {
  const response = await call(
    `${SERVICE_BASE}/api/blocks/${encodeURIComponent(id)}/interrupt`,
    {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      cache: 'no-store',
      signal: signalFor(options, 'write'),
    },
  );

  if (!response.ok) {
    throw new DayRequestError(
      `Service answered ${response.status}`,
      response.status,
      await readErrorDetail(response),
    );
  }

  const body = await readServiceJson(response, 'backlog item');
  const item = isRecord(body) ? parseBacklogItem(body.item) : null;
  if (!item) throw new DayRequestError('Service answered with a malformed backlog item');
  return item;
}

/**
 * Validate the interruption question. Anything unreadable is dropped whole:
 * the page would otherwise draw a choice it cannot submit.
 */
export function parseInterruptionPrompt(value: unknown): InterruptionPrompt | null {
  if (!isRecord(value)) return null;

  const running = value.running;
  if (!isRecord(running)) return null;
  const { blockId, title, day, startMin, endMin } = running;
  if (
    typeof blockId !== 'string' ||
    typeof title !== 'string' ||
    typeof day !== 'string' ||
    !isFiniteNumber(startMin) ||
    !isFiniteNumber(endMin)
  ) {
    return null;
  }

  const urgent = value.urgent;
  if (!isRecord(urgent)) return null;
  if (
    typeof urgent.title !== 'string' ||
    typeof urgent.day !== 'string' ||
    !isFiniteNumber(urgent.startMin) ||
    !isFiniteNumber(urgent.endMin)
  ) {
    return null;
  }

  const choices: InterruptResolution[] = [];
  if (Array.isArray(value.choices)) {
    for (const choice of value.choices) {
      if (
        typeof choice === 'string' &&
        (INTERRUPT_RESOLUTIONS as readonly string[]).includes(choice) &&
        !choices.includes(choice as InterruptResolution)
      ) {
        choices.push(choice as InterruptResolution);
      }
    }
  }
  if (choices.length === 0) return null;

  let suggested: InterruptionPrompt['suggested'] = null;
  if (isRecord(value.suggested)) {
    const slot = value.suggested;
    if (
      typeof slot.day === 'string' &&
      isFiniteNumber(slot.startMin) &&
      isFiniteNumber(slot.endMin)
    ) {
      suggested = { day: slot.day, startMin: slot.startMin, endMin: slot.endMin };
    }
  }

  return {
    running: { blockId, title, day, startMin, endMin },
    urgent: {
      title: urgent.title,
      day: urgent.day,
      startMin: urgent.startMin,
      endMin: urgent.endMin,
    },
    choices,
    suggested,
  };
}

/**
 * Validate the urgent answer. A result that cannot be read is a bad answer,
 * not a start: the page must not claim work began when it cannot show it.
 */
export function parseUrgentResult(value: unknown): UrgentResult | null {
  if (!isRecord(value)) return null;

  const day = parseDayPayload(value.day);
  if (!day) return null;

  const interruption = value.interruption;
  if (!isRecord(interruption)) return null;
  const { resolution, repeated } = interruption;
  if (typeof resolution !== 'string' || typeof repeated !== 'boolean') return null;
  if (
    resolution !== 'start' &&
    !(INTERRUPT_RESOLUTIONS as readonly string[]).includes(resolution)
  ) {
    return null;
  }

  let backlogItem: BacklogItem | null = null;
  if (interruption.backlogItem !== null && interruption.backlogItem !== undefined) {
    backlogItem = parseBacklogItem(interruption.backlogItem);
    if (!backlogItem) return null;
  }

  let queued: QueuedUrgent | null = null;
  if (interruption.queued !== null && interruption.queued !== undefined) {
    queued = parseQueuedUrgent(interruption.queued);
    if (!queued) return null;
  }

  return {
    day,
    interruption: {
      resolution: resolution as UrgentResult['interruption']['resolution'],
      repeated,
      backlogItem,
      queued,
    },
  };
}

/**
 * Start a typed task now. Without a running session the service starts it; with
 * one it answers 409 and the interruption question, and writes nothing. The
 * same `interruptId` sent twice is answered from the record the first one
 * wrote, so a double submit cannot start the work twice.
 */
export async function startUrgent(
  input: UrgentStartInput,
  options: FetchDayOptions = {},
): Promise<UrgentResult> {
  const response = await call(`${SERVICE_BASE}/api/urgent`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
    cache: 'no-store',
    signal: signalFor(options, 'write'),
  });

  if (!response.ok) {
    const failure = await readErrorBody(response);
    throw new DayRequestError(
      `Service answered ${response.status}`,
      response.status,
      failure.detail,
      failure.prompt,
    );
  }

  const result = parseUrgentResult(await readServiceJson(response, 'urgent result'));
  if (!result) throw new DayRequestError('Service answered with a malformed urgent result');
  return result;
}

/**
 * Read one day's log. The answer is the day's events in `at` then insertion
 * order, each already a sentence, with the latest annotation on each event.
 * Reading a sealed day is allowed: it is not a change.
 */
export async function fetchDayLog(
  date: string,
  options: FetchDayOptions = {},
): Promise<DayLogPayload> {
  const timeoutMs = readTimeoutMs(options.timeoutMs);
  const response = await call(
    `${SERVICE_BASE}/api/day/${encodeURIComponent(date)}/log`,
    {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal: signalFor({ ...options, timeoutMs }),
    },
  );

  if (!response.ok) {
    throw new DayRequestError(
      `Service answered ${response.status}`,
      response.status,
      await readErrorDetail(response),
    );
  }

  const payload = parseDayLogPayload(await readServiceJson(response, 'log payload'));
  if (!payload) {
    throw new DayRequestError('Service answered with a malformed log payload');
  }
  return payload;
}

/**
 * Attach one line to an event. The service appends an `event_annotated` event
 * and answers with the whole day log; it never edits the event named here.
 *
 * `annotationId` is the caller's own name for this write. A retry after a
 * timeout sends the same one, and the service answers with the row it already
 * wrote instead of appending the line twice.
 */
export interface AnnotateOptions extends FetchDayOptions {
  annotationId?: string;
}

export async function annotateEvent(
  eventId: string,
  text: string,
  options: AnnotateOptions = {},
): Promise<DayLogPayload> {
  const body = {
    text,
    ...(options.annotationId === undefined ? {} : { annotationId: options.annotationId }),
  };
  const response = await call(
    `${SERVICE_BASE}/api/events/${encodeURIComponent(eventId)}/annotation`,
    {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
      signal: signalFor(options, 'write'),
    },
  );

  if (!response.ok) {
    throw new DayRequestError(
      `Service answered ${response.status}`,
      response.status,
      await readErrorDetail(response),
    );
  }

  const payload = parseDayLogPayload(await readServiceJson(response, 'log payload'));
  if (!payload) {
    throw new DayRequestError('Service answered with a malformed log payload');
  }
  return payload;
}

/**
 * Validate a habit read from the service or from a cached snapshot. A habit
 * without a usable id or title is dropped rather than drawn as a nameless
 * square, and a tick list is reduced to well-formed day keys.
 */
function parseHabit(value: unknown): Habit | null {
  if (!isRecord(value)) return null;

  const { id, title, order, retiredAt } = value;
  if (typeof id !== 'string' || typeof title !== 'string') return null;
  if (retiredAt !== null && retiredAt !== undefined && typeof retiredAt !== 'string') {
    return null;
  }

  const ticks: string[] = [];
  if (Array.isArray(value.ticks)) {
    for (const day of value.ticks) {
      if (typeof day === 'string') ticks.push(day);
    }
  }

  return {
    id,
    title,
    order: isFiniteNumber(order) ? order : 0,
    retiredAt: typeof retiredAt === 'string' ? retiredAt : null,
    ticks,
  };
}

function parseHabitDay(value: unknown): HabitDay | null {
  if (!isRecord(value)) return null;

  const { day, scheduled, sealed, clean, judged, misses } = value;
  if (typeof day !== 'string') return null;
  if (typeof scheduled !== 'boolean' || typeof sealed !== 'boolean') return null;
  if (typeof clean !== 'boolean' || typeof judged !== 'boolean') return null;

  const ticks: Record<string, boolean> = {};
  if (isRecord(value.ticks)) {
    for (const [habitId, ticked] of Object.entries(value.ticks)) {
      if (ticked === true) ticks[habitId] = true;
    }
  }

  return {
    day,
    scheduled,
    markedOff: value.markedOff === true,
    sealed,
    clean,
    judged,
    misses: isFiniteNumber(misses) ? misses : 0,
    ticks,
  };
}

export function parseHabitPayload(value: unknown): Habit | null {
  return parseHabit(value);
}

export function parseHabitDayPayload(value: unknown): HabitDay | null {
  return parseHabitDay(value);
}

/**
 * Validate the whole habits surface before it is drawn. A payload missing its
 * days or its streak is not a surface: the page would show a grid that claims
 * a day it cannot name.
 */
export function parseHabitsPayload(value: unknown): HabitsPayload | null {
  if (!isRecord(value)) return null;

  const { today, window, generatedAt } = value;
  if (typeof today !== 'string' || typeof generatedAt !== 'string') return null;

  const habits: Habit[] = [];
  if (Array.isArray(value.habits)) {
    for (const item of value.habits) {
      const habit = parseHabit(item);
      if (habit) habits.push(habit);
    }
  }

  const days: HabitDay[] = [];
  if (Array.isArray(value.days)) {
    for (const item of value.days) {
      const day = parseHabitDay(item);
      if (day) days.push(day);
    }
  }

  if (!isRecord(window)) return null;
  const { from, to } = window;
  if (typeof from !== 'string' || typeof to !== 'string') return null;

  if (!isRecord(value.streak)) return null;
  const { current, best } = value.streak;
  if (!isFiniteNumber(current) || !isFiniteNumber(best)) return null;

  const lastJudgedDay = value.lastJudgedDay;
  if (
    lastJudgedDay !== undefined &&
    lastJudgedDay !== null &&
    typeof lastJudgedDay !== 'string'
  ) {
    return null;
  }

  return {
    today,
    window: { from, to },
    habits,
    days,
    streak: { current, best },
    // An older cached read has no date. `null` says "not known", not a date.
    lastJudgedDay: typeof lastJudgedDay === 'string' ? lastJudgedDay : null,
    generatedAt,
  };
}

/** Read the habit surface for the window ending on `today`. */
export async function fetchHabits(
  today: string,
  options: FetchDayOptions = {},
): Promise<HabitsPayload> {
  const response = await call(
    `${SERVICE_BASE}/api/habits?day=${encodeURIComponent(today)}`,
    {
      method: 'GET',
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

  const payload = parseHabitsPayload(await readServiceJson(response, 'habits payload'));
  if (!payload) {
    throw new DayRequestError('Service answered with a malformed habits payload');
  }
  return payload;
}

/**
 * Tick or untick one habit on one day. The answer is the whole surface, so the
 * page draws the service's derived streak rather than its own arithmetic.
 */
export async function tickHabit(
  input: HabitTickInput,
  options: FetchDayOptions = {},
): Promise<HabitsPayload> {
  const response = await call(`${SERVICE_BASE}/api/habits/ticks`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
    cache: 'no-store',
    signal: signalFor(options, 'write'),
  });

  if (!response.ok) {
    throw new DayRequestError(
      `Service answered ${response.status}`,
      response.status,
      await readErrorDetail(response),
    );
  }

  const payload = parseHabitsPayload(await readServiceJson(response, 'habits payload'));
  if (!payload) {
    throw new DayRequestError('Service answered with a malformed habits payload');
  }
  return payload;
}

async function requestHabit(
  url: string,
  method: 'POST' | 'PATCH',
  body: NewHabitInput | HabitPatch,
  options: FetchDayOptions,
): Promise<Habit> {
  const response = await call(url, {
    method,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    cache: 'no-store',
    signal: signalFor(options, 'write'),
  });

  if (!response.ok) {
    throw new DayRequestError(
      `Service answered ${response.status}`,
      response.status,
      await readErrorDetail(response),
    );
  }

  const habit = parseHabitPayload(await readServiceJson(response, 'habit'));
  if (!habit) throw new DayRequestError('Service answered with a malformed habit');
  return habit;
}

/** Add one habit. */
export function createHabit(
  input: NewHabitInput,
  options: FetchDayOptions = {},
): Promise<Habit> {
  return requestHabit(`${SERVICE_BASE}/api/habits`, 'POST', input, options);
}

/** Rename a habit, or retire it. Retiring keeps every tick. */
export function patchHabit(
  id: string,
  patch: HabitPatch,
  options: FetchDayOptions = {},
): Promise<Habit> {
  return requestHabit(
    `${SERVICE_BASE}/api/habits/${encodeURIComponent(id)}`,
    'PATCH',
    patch,
    options,
  );
}

/**
 * The whole record as bytes: the SQLite file the view replayed, which is every
 * Event plus every projection. Over the worker it is the checkpoint the engine
 * already holds; over HTTP it is the same file the service would serve.
 *
 * The Storage panel (#28) owns the download; this is only its transport.
 */
export async function exportState(options: FetchDayOptions = {}): Promise<Uint8Array> {
  const port = workerPort();
  if (port) {
    const answer = await askWorker(port, '/api/export', {
      method: 'GET',
      signal: signalFor(options),
    });
    if (!answer.ok) {
      throw new DayRequestError(
        `The data worker answered ${answer.status}`,
        answer.status,
        await readErrorDetail(answer),
      );
    }
    const body = await answer.json();
    if (body instanceof Uint8Array) return body;
    if (body instanceof ArrayBuffer) return new Uint8Array(body);
    throw new DayRequestError('The data worker answered with a malformed export');
  }

  const response = await httpFallback(`${SERVICE_BASE}/api/export`, {
    method: 'GET',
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
  return new Uint8Array(await response.arrayBuffer());
}

/** What an import committed: how many Events, and the log's new last seq. */
export interface ImportResult {
  imported: number;
  lastSeq: number;
}

/**
 * Replace the record with a checkpoint's Events, through the data worker
 * only. The router proves the bytes replay before the engine swaps the whole
 * generation in one committed step; a file that cannot be replayed is refused
 * before anything is replaced. There is no HTTP fallback: the local service
 * has no `/api/import` route, so fetching one could only ever 404.
 */
export async function importState(
  bytes: Uint8Array,
  options: FetchDayOptions = {},
): Promise<ImportResult> {
  const port = workerPort();
  if (!port) {
    throw new DayRequestError(
      'Import requires the data worker, which is not running in this page.',
    );
  }
  const response = await askWorker(port, '/api/import', {
    method: 'POST',
    body: bytes as unknown as BodyInit,
    signal: signalFor(options, 'write'),
  });

  if (!response.ok) {
    throw new DayRequestError(
      `Service answered ${response.status}`,
      response.status,
      await readErrorDetail(response),
    );
  }

  const body = await readServiceJson(response, 'import result');
  if (
    !isRecord(body) ||
    !isFiniteNumber(body.imported) ||
    !isFiniteNumber(body.lastSeq)
  ) {
    throw new DayRequestError('Service answered with a malformed import result');
  }
  return { imported: body.imported, lastSeq: body.lastSeq };
}


/** One row of the notes projection, as `GET /api/notes` answers it. */
export interface ListedNote {
  id: string;
  date: string;
  title: string;
  markdown: string;
  createdAt: string;
  updatedAt: string;
}

export interface FetchNotesOptions extends FetchDayOptions {
  /** Restrict the list to one local calendar day. */
  day?: string;
}

/**
 * Every non-blank note, from the projection the record maintains — the same
 * table `fetchNoteById` reads one note from — so the archive and the Notes list
 * can never disagree about which notes a day holds. A malformed row fails the
 * whole read rather than silently dropping a note.
 */
export async function fetchNotes(options: FetchNotesOptions = {}): Promise<ListedNote[]> {
  const { day, ...fetchOptions } = options;
  const path = day === undefined ? '/api/notes' : `/api/notes?day=${encodeURIComponent(day)}`;
  const port = workerPort();
  const response = port
    ? await askWorker(port, path, { method: 'GET', signal: signalFor(fetchOptions) })
    : await httpFallback(`${SERVICE_BASE}${path}`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        signal: signalFor(fetchOptions),
      });

  if (!response.ok) {
    throw new DayRequestError(
      `Service answered ${response.status}`,
      response.status,
      await readErrorDetail(response),
    );
  }

  const body = await readServiceJson(response, 'notes');
  if (!isRecord(body) || !Array.isArray(body.notes)) {
    throw new DayRequestError('Service answered with a malformed notes list');
  }

  const notes: ListedNote[] = [];
  for (const entry of body.notes) {
    const note = parseListedNotePayload(entry);
    if (!note) {
      throw new DayRequestError('Service answered with a malformed notes list');
    }
    notes.push(note);
  }
  return notes;
}

/** List one day's non-blank notes, newest createdAt first. */
export function fetchDayNotes(
  day: string,
  options: FetchDayOptions = {},
): Promise<ListedNote[]> {
  return fetchNotes({ ...options, day });
}

/**
 * Read an event log answer. Every row is proved with the journal's own rule:
 * a malformed row from either transport is a bad answer, never a row the page
 * half-believes.
 */
function parseEventLog(body: unknown): EventRow[] {
  if (!isRecord(body) || !Array.isArray(body.events)) {
    throw new DayRequestError('Service answered with a malformed event log');
  }
  const events: EventRow[] = [];
  for (const entry of body.events) {
    if (!isRecord(entry)) {
      throw new DayRequestError('Service answered with a malformed event log');
    }
    const { seq, id, ts, kind, payload, schema } = entry;
    if (
      typeof seq !== 'number' ||
      typeof id !== 'string' ||
      typeof ts !== 'string' ||
      typeof kind !== 'string' ||
      typeof payload !== 'string' ||
      typeof schema !== 'number'
    ) {
      throw new DayRequestError('Service answered with a malformed event log');
    }
    const row: EventRow = { seq, id, ts, kind, payload, schema };
    try {
      assertEventRow(row);
    } catch {
      throw new DayRequestError('Service answered with a malformed event log');
    }
    events.push(row);
  }
  return events;
}

/**
 * The log as rows. `events.jsonl` is written from this, and the Storage panel
 * reads it to say how much record exists and which dates it covers. It answers
 * from the worker's view; the HTTP service this build still falls back to has
 * no such route, so the panel says the log cannot be read rather than claiming
 * an empty record.
 */
export async function exportEvents(options: FetchDayOptions = {}): Promise<EventRow[]> {
  const port = workerPort();
  const response = port
    ? await askWorker(port, '/api/events', { method: 'GET', signal: signalFor(options) })
    : await httpFallback(`${SERVICE_BASE}/api/events`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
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

  return parseEventLog(await readServiceJson(response, 'event log'));
}

/**
 * Export is the record: one `.zip` holding `events.jsonl`, the checkpoint that
 * replayed it as `state.sqlite`, and a `manifest.json` with the counts and the
 * SHA-256 of both.
 *
 * Over the worker the two halves come from one `/api/snapshot` answer, taken
 * under the engine's write lock: another tab's committed rows are included and
 * the log cannot be spliced onto a checkpoint from a different instant. The
 * HTTP fallback keeps the service's two routes.
 */
export async function exportArchive(options: FetchDayOptions = {}): Promise<Blob> {
  const port = workerPort();
  if (port) {
    const answer = await askWorker(port, '/api/snapshot', {
      method: 'GET',
      signal: signalFor(options),
    });
    if (!answer.ok) {
      throw new DayRequestError(
        `The data worker answered ${answer.status}`,
        answer.status,
        await readErrorDetail(answer),
      );
    }
    const body = await readServiceJson(answer, 'snapshot');
    if (!isRecord(body) || !(body.bytes instanceof Uint8Array)) {
      throw new DayRequestError('The data worker answered with a malformed snapshot');
    }
    const events = parseEventLog(body);
    const bytes = await buildArchive({ events, stateBytes: body.bytes });
    return new Blob([bytes as unknown as BlobPart], { type: 'application/zip' });
  }

  const [events, stateBytes] = await Promise.all([
    exportEvents(options),
    exportState(options),
  ]);
  const bytes = await buildArchive({ events, stateBytes });
  return new Blob([bytes as unknown as BlobPart], { type: 'application/zip' });
}

/**
 * Replace everything with an archive. The archive is verified first — hashes,
 * counts, seq order, the SQLite magic — and only then are its own
 * `events.jsonl` and `state.sqlite` handed to the engine, which proves the two
 * agree and swaps the record in one committed step. A file that fails either
 * check changes nothing.
 */
export async function importArchive(
  bytes: Uint8Array | ArrayBuffer | Blob,
  options: FetchDayOptions = {},
): Promise<ImportResult> {
  const file =
    bytes instanceof Blob
      ? new Uint8Array(await bytes.arrayBuffer())
      : bytes instanceof ArrayBuffer
        ? new Uint8Array(bytes)
        : bytes;
  const archive = await readArchive(file);

  const port = workerPort();
  if (!port) {
    // No HTTP fallback: the local service has no `/api/import` route, so
    // posting the checkpoint there could only ever 404.
    throw new DayRequestError(
      'Import requires the data worker, which is not running in this page.',
    );
  }

  const response = await askWorker(port, '/api/import', {
    method: 'POST',
    body: {
      events: archive.eventsBytes,
      state: archive.stateBytes,
    } as unknown as BodyInit,
    // A write, like importState and wipeAll: no read deadline. Abandoning a
    // write at 800 ms does not cancel it in the worker, so a slow commit
    // would land while the caller was told it had aborted.
    signal: signalFor(options, 'write'),
  });
  if (!response.ok) {
    throw new DayRequestError(
      `Service answered ${response.status}`,
      response.status,
      await readErrorDetail(response),
    );
  }
  const body = await readServiceJson(response, 'import result');
  if (
    !isRecord(body) ||
    !isFiniteNumber(body.imported) ||
    !isFiniteNumber(body.lastSeq)
  ) {
    throw new DayRequestError('Service answered with a malformed import result');
  }
  return { imported: body.imported, lastSeq: body.lastSeq };
}

/**
 * Wipe all local data. The engine drops the journal, the checkpoint and the
 * view; the answer arrives only after the record is gone, so a page may reload
 * on it without meeting the data it deleted.
 */
export async function wipeAll(options: FetchDayOptions = {}): Promise<{ lastSeq: number }> {
  const port = workerPort();
  const response = port
    ? await askWorker(port, '/api/wipe', { method: 'POST', signal: signalFor(options, 'write') })
    : await httpFallback(`${SERVICE_BASE}/api/wipe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        signal: signalFor(options, 'write'),
      });

  if (!response.ok) {
    throw new DayRequestError(
      `Service answered ${response.status}`,
      response.status,
      await readErrorDetail(response),
    );
  }

  const body = await readServiceJson(response, 'wipe result');
  if (!isRecord(body) || body.wiped !== true || !isFiniteNumber(body.lastSeq)) {
    throw new DayRequestError('Service answered with a malformed wipe result');
  }
  return { lastSeq: body.lastSeq };
}
