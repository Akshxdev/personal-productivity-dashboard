import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { DEFAULT_DB_PATH, closeDb, openDb, readSchemaVersion } from './db.mjs';
import { dayBounds, dayOf, isDayKey } from './day.mjs';
import {
  createBlock,
  duplicateBlock,
  findBlock,
  readDayBlock,
  readDayProjection,
  rebuildDay,
  removeBlock,
  restoreBlock,
  updateBlock,
} from './blocks.mjs';
import { readDaySessions, rebuildSessions, startSession, stopSession } from './sessions.mjs';
import { isDaySealed, recordInstallDay, sealDay, sealDueDays } from './seal.mjs';
import {
  isDayMarkedOff,
  markDayOff,
  unmarkDayOff,
} from './off-days.mjs';
import {
  IDEA_STATUSES,
  createIdea,
  findIdea,
  pickIdea,
  readIdeas,
  rebuildIdeas,
  reorderIdeas,
  updateIdea,
} from './ideas.mjs';
import {
  createNote,
  deleteNote,
  listNotes,
  readNote,
  readNoteById,
  updateNote,
  writeCheck,
  writeCheckById,
  writeNote,
} from './notes.mjs';
import {
  completeBacklogItemLate,
  dropBacklogItem,
  enterInterruptedBlock,
  findBacklogItem,
  readBacklogPayload,
  rebuildBacklog,
  rescheduleBacklogItem,
  sweepMissedBacklog,
  writeBacklogNote,
} from './backlog.mjs';
import { annotateEvent, readDayLog } from './log.mjs';
import {
  createHabit,
  readHabitsSurface,
  rebuildHabits,
  updateHabit,
  writeHabitTick,
} from './habits.mjs';
import { startUrgent } from './interrupt.mjs';
import { rebuildUrgentQueue, readQueuedUrgent } from './urgent-queue.mjs';
import { copyDayPlan, moveBlockToDay, readWeekProjection } from './week.mjs';
import { monthKeyFrom, readMonthProjection } from './month.mjs';

export const SERVICE_VERSION = '0.1.0';
export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 4317;

const DEV_ORIGIN = 'http://localhost:5173';
const DAY_PATH = /^\/api\/day\/([^/]+)$/;
const WEEK_PATH = /^\/api\/week\/([^/]+)$/;
const MONTH_PATH = /^\/api\/month\/([^/]+)$/;
const COPY_DAY_PATH = /^\/api\/day\/([^/]+)\/copy$/;
const LOG_PATH = /^\/api\/day\/([^/]+)\/log$/;
const SEAL_PATH = /^\/api\/day\/([^/]+)\/seal$/;
const DAY_OFF_PATH = /^\/(?:api\/)?day\/([^/]+)\/off$/;
const EVENT_ANNOTATION_PATH = /^\/api\/events\/([^/]+)\/annotation$/;
const EVENT_PATH = /^\/api\/events\/([^/]+)$/;
const REBUILD_PATH = /^\/api\/day\/([^/]+)\/rebuild$/;
const BACKLOG_SWEEP_PATH = /^\/api\/day\/([^/]+)\/backlog$/;
const SESSIONS_REBUILD_PATH = '/api/sessions/rebuild';
const URGENT_PATH = '/api/urgent';
const URGENT_QUEUE_REBUILD_PATH = '/api/urgent/queue/rebuild';
const BLOCK_PATH = /^\/api\/blocks\/([^/]+)$/;
const BLOCK_MOVE_PATH = /^\/api\/blocks\/([^/]+)\/move$/;
const SESSION_PATH = /^\/api\/blocks\/([^/]+)\/(start|stop)$/;
const BLOCK_RESTORE_PATH = /^\/api\/blocks\/([^/]+)\/restore$/;
const BLOCK_DUPLICATE_PATH = /^\/api\/blocks\/([^/]+)\/duplicate$/;
const BLOCK_INTERRUPT_PATH = /^\/api\/blocks\/([^/]+)\/interrupt$/;
const IDEA_PATH = /^\/api\/ideas\/([^/]+)$/;
const IDEA_PICK_PATH = /^\/api\/ideas\/([^/]+)\/pick$/;
const IDEAS_REBUILD_PATH = '/api/ideas/rebuild';
const IDEAS_REORDER_PATH = '/api/ideas/reorder';
const NOTE_PATH = /^\/api\/notes\/([^/]+)$/;
const NOTE_CHECKS_PATH = /^\/api\/notes\/([^/]+)\/checks$/;
const NOTE_ITEM_CHECKS_PATH = /^\/api\/notes\/items?\/([^/]+)\/checks$/;
const NOTE_ITEM_PATH = /^\/api\/notes\/items?\/([^/]+)$/;
const BACKLOG_PATH = '/api/backlog';
const BACKLOG_REBUILD_PATH = '/api/backlog/rebuild';
const BACKLOG_ITEM_PATH = /^\/api\/backlog\/([^/]+)$/;
const HABITS_PATH = '/api/habits';
const HABITS_REBUILD_PATH = '/api/habits/rebuild';
const HABIT_TICKS_PATH = '/api/habits/ticks';
const HABIT_PATH = /^\/api\/habits\/([^/]+)$/;
const BACKLOG_VERB_PATH = /^\/api\/backlog\/([^/]+)\/(reschedule|done|drop)$/;
const MAX_BODY_BYTES = 64 * 1024;

/**
 * The page is served from the dev server, or opens from a built file. Nothing
 * else may call the service from a browser origin.
 *
 * @param {string | undefined} origin
 * @returns {boolean}
 */
function isAllowedOrigin(origin) {
  if (typeof origin !== 'string' || origin.length === 0) return false;
  return origin === DEV_ORIGIN;
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const ALLOWED_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/**
 * The hostname inside a Host header, with the port removed. A bracketed IPv6
 * literal keeps its brackets so `[::1]:4317` is one named case.
 *
 * @param {string | undefined} host
 * @returns {string | null}
 */
function hostnameOf(host) {
  if (typeof host !== 'string') return null;
  const value = host.trim().toLowerCase();
  if (value.length === 0) return null;
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end < 0) return null;
    return value.slice(0, end + 1);
  }
  const firstColon = value.indexOf(':');
  if (firstColon < 0) return value;
  // A bare IPv6 literal has more colons; a host:port has exactly one.
  if (value.indexOf(':', firstColon + 1) !== -1) return value;
  return value.slice(0, firstColon);
}

/**
 * A Host header that names anything but loopback is a DNS rebinding attempt,
 * or a traffic proxy that has no business reaching this service. An absent
 * Host is HTTP/1.0 and carries no rebinding risk by name.
 *
 * @param {string | undefined} host
 * @returns {boolean}
 */
function isAllowedHost(host) {
  if (host === undefined) return true;
  const hostname = hostnameOf(host);
  return hostname !== null && ALLOWED_HOSTNAMES.has(hostname);
}

/**
 * @param {string | string[] | undefined} value
 * @returns {boolean}
 */
function isJsonMediaType(value) {
  if (typeof value !== 'string') return false;
  return value.split(';', 1)[0].trim().toLowerCase() === 'application/json';
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
function hasRequestBody(req) {
  const lengthHeader = req.headers['content-length'];
  const length = typeof lengthHeader === 'string' ? Number(lengthHeader) : NaN;
  return (
    (Number.isFinite(length) && length > 0) ||
    req.headers['transfer-encoding'] !== undefined
  );
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {string | undefined} origin
 */
function corsHeaders(res, origin) {
  res.setHeader('Vary', 'Origin');
  if (isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', /** @type {string} */ (origin));
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '600');
  }
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 */
function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(text);
}

/**
 * A rejected write. A body over the limit gets its own status, written before
 * the socket is dropped: answering is the point, closing is only cleanup. A
 * data-layer failure may name its own status (409 for a slot that is taken or
 * an idea that is not open); everything else is a 400.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:http').IncomingMessage} req
 * @param {{ error: string, detail: string, status?: number }} failure
 */
function sendFailure(res, req, failure) {
  if (failure.error === 'body_too_large') {
    const text = JSON.stringify({ error: failure.error, detail: failure.detail });
    res.writeHead(413, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(text),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      Connection: 'close',
    });
    // Flush the answer first, then destroy. Destroying here instead would
    // leave the client with a reset connection and no status to read.
    res.end(text, () => req.destroy());
    return;
  }
  sendJson(res, typeof failure.status === 'number' ? failure.status : 400, {
    error: failure.error,
    detail: failure.detail,
  });
}

/**
 * Read a JSON request body with a hard size limit. An empty or malformed body
 * is a client error, never a 500.
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<{ ok: true, value: unknown } | { ok: false, error: string, detail: string }>}
 */
function readJsonBody(req) {
  return new Promise((resolveBody) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolveBody(result);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > MAX_BODY_BYTES) {
        // Stop buffering; the handler answers 413 and the response path closes
        // the socket once the status has been flushed.
        chunks.length = 0;
        finish({ ok: false, error: 'body_too_large', detail: 'The request body is too large.' });
        return;
      }
      chunks.push(buffer);
    });

    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (text.length === 0) {
        finish({ ok: false, error: 'invalid_json', detail: 'Expected a JSON body.' });
        return;
      }
      try {
        finish({ ok: true, value: JSON.parse(text) });
      } catch {
        finish({ ok: false, error: 'invalid_json', detail: 'The body is not valid JSON.' });
      }
    });

    req.on('error', () => {
      finish({ ok: false, error: 'invalid_json', detail: 'The body could not be read.' });
    });
  });
}

/**
 * The day a read answers with. One builder, so the day read and the urgent
 * start cannot describe the same day differently.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 * @param {Date} [now]
 */
function dayPayload(db, dayKey, now = new Date()) {
  const { start, end } = dayBounds(dayKey);
  const { blocks, plannedMinutes, workedMinutes } = readDayProjection(db, dayKey, now);
  const { sessions, openSession } = readDaySessions(db, dayKey);
  // What waits behind the open session, if anything. The strip says so, and a
  // cached read says the same thing after a reload.
  const queued = openSession ? readQueuedUrgent(db, openSession.id) : null;

  return {
    date: dayKey,
    dayStart: start.toISOString(),
    dayEnd: end.toISOString(),
    blocks,
    sessions,
    openSession,
    queuedUrgent: queued
      ? {
          queueId: queued.id,
          sessionId: queued.sessionId,
          blockId: queued.blockId,
          day: queued.day,
          title: queued.title,
        }
      : null,
    // A sealed day is read-only. The page needs the fact to disable its
    // controls; the service refuses writes either way.
    sealed: isDaySealed(db, dayKey),
    // An explicit Off day is neutral for the streak and refuses new blocks.
    markedOff: isDayMarkedOff(db, dayKey),
    stats: { plannedMinutes, workedMinutes },
    generatedAt: new Date().toISOString(),
  };
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 */
function sendDay(res, db, dayKey, now = new Date()) {
  if (!isDayKey(dayKey)) {
    sendJson(res, 400, { error: 'invalid_date', message: 'Expected a YYYY-MM-DD date.' });
    return;
  }

  sendJson(res, 200, dayPayload(db, dayKey, now));
}

/**
 * Answer POST /api/urgent: start a typed task now. If a session is running the
 * answer is 409 with the choice, and nothing is written; a request that names
 * one of the three answers records it and starts the urgent block in the same
 * transaction. The answer carries the whole day plus what the interruption
 * recorded, so the page re-renders from the service's state.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Date} now
 */
async function handleUrgent(req, res, db, now) {
  const body = await readJsonBody(req);
  if (!body.ok) {
    sendFailure(res, req, body);
    return;
  }

  const result = startUrgent(db, body.value, now);
  if (!result.ok) {
    // The question is not a failure of the write: it is the write asking.
    if (result.error === 'interruption_required' && result.prompt) {
      sendJson(res, 409, {
        error: result.error,
        detail: result.detail,
        prompt: result.prompt,
      });
      return;
    }
    sendFailure(res, req, result);
    return;
  }

  sendJson(res, result.repeated ? 200 : 201, {
    day: dayPayload(db, result.day, now),
    interruption: {
      resolution: result.resolution,
      repeated: result.repeated,
      backlogItem: result.item ?? null,
      queued: result.queued ?? null,
    },
  });
}

/**
 * Answer GET /api/week/:date. Any day in the week names it; the answer is
 * always Monday to Sunday, each column the same projection the day read uses.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 */
function sendWeek(res, db, dayKey, now = new Date()) {
  const week = readWeekProjection(db, dayKey, now);
  if (!week.ok) {
    sendJson(res, week.status ?? 400, {
      error: week.error,
      detail: week.detail,
    });
    return;
  }
  sendJson(res, 200, week.value);
}

/**
 * Answer GET /api/month/:month. The segment names a month (`2026-12`) or any
 * day in it; the answer is always the whole Monday-to-Sunday weeks around that
 * month, each cell the same projection the day read uses.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {unknown} requested
 * @param {Date} [now]
 */
function sendMonth(res, db, requested, now = new Date()) {
  const month = monthKeyFrom(requested);
  if (month === null) {
    sendJson(res, 400, {
      error: 'invalid_month',
      detail: 'month must be a month key such as 2026-12.',
    });
    return;
  }

  const projection = readMonthProjection(db, month, now);
  if (!projection.ok) {
    sendJson(res, projection.status ?? 400, {
      error: projection.error,
      detail: projection.detail,
    });
    return;
  }
  sendJson(res, 200, projection.value);
}

/**
 * Answer POST /api/day/:date/copy. The body names the target day. The source
 * plan is read, not changed; the target receives one `block_created` per copy.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} fromDay
 */
async function handleCopyDay(req, res, db, fromDay, now = new Date()) {
  if (!isDayKey(fromDay)) {
    sendJson(res, 400, {
      error: 'invalid_day',
      detail: 'day must be a day key such as 2026-12-04.',
    });
    return;
  }

  const body = await readJsonBody(req);
  if (!body.ok) {
    sendFailure(res, req, body);
    return;
  }
  const input = body.value;
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    sendFailure(res, req, {
      error: 'invalid_body',
      detail: 'Expected a JSON object.',
    });
    return;
  }

  const result = copyDayPlan(
    db,
    fromDay,
    /** @type {Record<string, unknown>} */ (input).to,
    now,
  );
  if (!result.ok) {
    sendFailure(res, req, result);
    return;
  }

  sendJson(res, 201, {
    from: result.from,
    day: result.day,
    blocks: result.blocks,
    copied: result.copied,
  });
}

/**
 * Answer POST /api/blocks/:id/move. The week board names the target day; the
 * block keeps its window and id unless `startMin` is sent. The event type is
 * `block_moved`, on each day the move touches.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 */
async function handleMoveBlock(req, res, db, id, now = new Date()) {
  const body = await readJsonBody(req);
  if (!body.ok) {
    sendFailure(res, req, body);
    return;
  }

  const moved = moveBlockToDay(db, id, body.value, now);
  if (moved === null) {
    sendJson(res, 404, { error: 'not_found', detail: 'No block with that id.' });
    return;
  }
  if (!moved.ok) {
    sendFailure(res, req, moved);
    return;
  }

  const written = readDayBlock(db, moved.block.day, moved.block.id, now);
  if (!written) {
    sendJson(res, 500, { error: 'internal_error' });
    return;
  }
  sendJson(res, 200, written);
}

/**
 * Answer POST /api/blocks: validate, append block_created and insert the
 * projection row, then return the created block with its conflict mark.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 */
async function handleCreateBlock(req, res, db, now = new Date()) {
  const body = await readJsonBody(req);
  if (!body.ok) {
    sendFailure(res, req, body);
    return;
  }

  // The rules live in service/blocks.mjs; the HTTP layer only moves bytes.
  const created = createBlock(db, body.value, now);
  if (!created.ok) {
    sendFailure(res, req, created);
    return;
  }

  // The derivation lives in service/blocks.mjs; the HTTP layer only moves
  // bytes. Answer with the same projected block a day read would return.
  const written = readDayBlock(db, created.block.day, created.block.id, now);
  if (!written) {
    sendJson(res, 500, { error: 'internal_error' });
    return;
  }

  sendJson(res, 201, written);
}

/**
 * Answer PATCH /api/blocks/:id. The event type follows the change: a move
 * keeps the duration, a resize changes it, a rename changes only the title.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 */
async function handleUpdateBlock(req, res, db, id, now = new Date()) {
  const current = findBlock(db, id);
  if (!current) {
    sendJson(res, 404, { error: 'not_found', detail: 'No block with that id.' });
    return;
  }

  const body = await readJsonBody(req);
  if (!body.ok) {
    sendFailure(res, req, body);
    return;
  }

  const updated = updateBlock(db, id, body.value, now);
  if (updated === null) {
    sendJson(res, 404, { error: 'not_found', detail: 'No block with that id.' });
    return;
  }
  if (!updated.ok) {
    sendFailure(res, req, updated);
    return;
  }

  const written = readDayBlock(db, updated.block.day, updated.block.id, now);
  if (!written) {
    sendJson(res, 500, { error: 'internal_error' });
    return;
  }

  sendJson(res, 200, written);
}


/**
 * Answer DELETE /api/blocks/:id. Removal appends `block_removed` and drops
 * the projection row; the answer is the removed block's snapshot, so the
 * page can name what went from the record's own facts. A running block is
 * refused with 409: stopping its session is a separate act.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @param {Date} now
 */
function handleRemoveBlock(res, db, id, now = new Date()) {
  const removed = removeBlock(db, id, now);
  if (removed === null) {
    sendJson(res, 404, { error: 'not_found', detail: 'No block with that id.' });
    return;
  }
  if (!removed.ok) {
    sendFailure(res, null, removed);
    return;
  }
  sendJson(res, 200, removed.block);
}

/**
 * Answer POST /api/blocks/:id/restore. Undoing a removal appends
 * `block_restored` and puts the projection row back; the answer is the
 * restored block with its derived facts, read like every other write.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @param {Date} now
 */
function handleRestoreBlock(res, db, id, now = new Date()) {
  const restored = restoreBlock(db, id, now);
  if (restored === null) {
    sendJson(res, 404, { error: 'not_found', detail: 'No block with that id.' });
    return;
  }
  if (!restored.ok) {
    sendFailure(res, null, restored);
    return;
  }
  const written = readDayBlock(db, restored.block.day, restored.block.id, now);
  if (!written) {
    sendJson(res, 500, { error: 'internal_error' });
    return;
  }
  sendJson(res, 200, written);
}

/**
 * Answer POST /api/blocks/:id/duplicate. The copy is a fresh `block_created`
 * with a new id; the answer is the new block with its derived facts.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @param {Date} now
 */
function handleDuplicateBlock(res, db, id, now = new Date()) {
  const duplicated = duplicateBlock(db, id, now);
  if (duplicated === null) {
    sendJson(res, 404, { error: 'not_found', detail: 'No block with that id.' });
    return;
  }
  if (!duplicated.ok) {
    sendFailure(res, null, duplicated);
    return;
  }
  const written = readDayBlock(db, duplicated.block.day, duplicated.block.id, now);
  if (!written) {
    sendJson(res, 500, { error: 'internal_error' });
    return;
  }
  sendJson(res, 201, written);
}

/**
 * Answer GET /api/day/:date/log. The log is a read of the events table: it
 * never changes a row, and a sealed day reads normally. The day's own clock
 * and the after-midnight mark are derived here, in one place, so the cached
 * and live reads cannot disagree.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 * @param {Date} now
 */
function sendDayLog(res, db, dayKey, now) {
  if (!isDayKey(dayKey)) {
    sendJson(res, 400, { error: 'invalid_date', message: 'Expected a YYYY-MM-DD date.' });
    return;
  }
  sendJson(res, 200, readDayLog(db, dayKey, now));
}

/**
 * Answer POST /api/events/:id/annotation. The annotation is a new event; the
 * target is read to find its day and is never updated. The answer is the whole
 * day log, so the page re-renders from the service's state rather than from its
 * own edit.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @param {Date} now
 */
async function handleAnnotateEvent(req, res, db, id, now) {
  const body = await readJsonBody(req);
  if (!body.ok) {
    sendFailure(res, req, body);
    return;
  }

  const written = annotateEvent(db, id, body.value, now);
  if (written === null) {
    sendJson(res, 404, { error: 'not_found', detail: 'No event with that id.' });
    return;
  }
  if (!written.ok) {
    sendFailure(res, req, written);
    return;
  }

  // A retried write answers 200 with the row it already has; a new one is a
  // 201. The body is the same whole day log either way.
  sendJson(res, written.repeated === true ? 200 : 201, readDayLog(db, written.day, now));
}

/**
 * Answer GET /api/notes. Every non-blank note in the projection, newest day
 * first and newest createdAt first within a day, optionally filtered to one
 * day. The Cadence archive reads this rather than replaying the log.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string | null} [day]
 */
function sendNotes(res, db, day = null) {
  if (day !== null && !isDayKey(day)) {
    sendJson(res, 400, { error: 'invalid_date', message: 'Expected a YYYY-MM-DD date.' });
    return;
  }
  sendJson(res, 200, { notes: day === null ? listNotes(db) : listNotes(db, { day }) });
}

/**
 * Answer POST /api/notes. A new independent note on a day; appends
 * note_created and returns 201 with `{ note }`.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Date} now
 */
async function handleCreateNote(req, res, db, now = new Date()) {
  const body = await readJsonBody(req);
  if (!body.ok) {
    sendFailure(res, req, body);
    return;
  }
  const input = body.value;
  const day =
    typeof input === 'object' && input !== null && !Array.isArray(input)
      ? /** @type {Record<string, unknown>} */ (input).day
      : undefined;
  if (typeof day !== 'string' || !isDayKey(day)) {
    sendJson(res, 400, { error: 'invalid_date', message: 'Expected a YYYY-MM-DD date.' });
    return;
  }
  const created = createNote(db, day, input, now);
  if (!created.ok) {
    sendFailure(res, req, created);
    return;
  }
  sendJson(res, 201, { note: created.note });
}

/**
 * Answer GET /api/notes/items/:id. One note by id with its tick state.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 */
function sendNoteById(res, db, id) {
  const note = readNoteById(db, id);
  if (!note) {
    sendJson(res, 404, { error: 'not_found', detail: 'No note with that id.' });
    return;
  }
  sendJson(res, 200, note);
}

/**
 * Answer PUT/PATCH /api/notes/items/:id. Edits one note with the optimistic
 * baseUpdatedAt guard; a stale version is refused with 409 note_conflict.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @param {Date} now
 */
async function handleUpdateNote(req, res, db, id, now = new Date()) {
  const body = await readJsonBody(req);
  if (!body.ok) {
    sendFailure(res, req, body);
    return;
  }
  const updated = updateNote(db, id, body.value, now);
  if (updated === null) {
    sendJson(res, 404, { error: 'not_found', detail: 'No note with that id.' });
    return;
  }
  if (!updated.ok) {
    sendFailure(res, req, updated);
    return;
  }
  sendJson(res, 200, updated.note);
}

/**
 * Answer DELETE /api/notes/items/:id. Removes one note and its ticks and
 * appends note_deleted; the append-only log keeps the fact.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @param {Date} now
 */
function handleDeleteNote(res, db, id, now = new Date()) {
  const deleted = deleteNote(db, id, now);
  if (deleted === null) {
    sendJson(res, 404, { error: 'not_found', detail: 'No note with that id.' });
    return;
  }
  if (!deleted.ok) {
    sendFailure(res, null, deleted);
    return;
  }
  sendJson(res, 200, { deleted: true, id });
}

/**
 * Answer POST /api/notes/items/:id/checks. Tick state for one checkbox line
 * on one note; the answer is the whole note item.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 */
async function handleWriteNoteCheck(req, res, db, id, now = new Date()) {
  const body = await readJsonBody(req);
  if (!body.ok) {
    sendFailure(res, req, body);
    return;
  }
  const written = writeCheckById(db, id, body.value, now);
  if (!written.ok) {
    if (written.error === 'not_found') {
      sendJson(res, 404, { error: written.error, detail: written.detail });
      return;
    }
    sendFailure(res, req, written);
    return;
  }
  sendJson(res, 200, written.note);
}

/**
 * Answer GET /api/notes/:date. A date with no note is a 200 and an empty note:
 * "never written" is a state the page renders, not an error.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 */
function sendNote(res, db, dayKey) {
  if (!isDayKey(dayKey)) {
    sendJson(res, 400, { error: 'invalid_date', message: 'Expected a YYYY-MM-DD date.' });
    return;
  }
  sendJson(res, 200, readNote(db, dayKey));
}

/**
 * Answer PUT /api/notes/:date. The note is one mutable row keyed by date, so a
 * second write is an edit; the event log gains a `note_written` fact each time.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 */
async function handleWriteNote(req, res, db, dayKey, now = new Date()) {
  if (!isDayKey(dayKey)) {
    sendJson(res, 400, { error: 'invalid_date', message: 'Expected a YYYY-MM-DD date.' });
    return;
  }

  const body = await readJsonBody(req);
  if (!body.ok) {
    sendFailure(res, req, body);
    return;
  }

  const written = writeNote(db, dayKey, body.value, now);
  if (!written.ok) {
    sendFailure(res, req, written);
    return;
  }
  sendJson(res, 200, written.note);
}

/**
 * Answer POST /api/notes/:date/checks. Tick state is stored beside the text
 * (ADR 0003); the answer is the whole note, so the page never re-derives.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 */
async function handleWriteCheck(req, res, db, dayKey, now = new Date()) {
  if (!isDayKey(dayKey)) {
    sendJson(res, 400, { error: 'invalid_date', message: 'Expected a YYYY-MM-DD date.' });
    return;
  }

  const body = await readJsonBody(req);
  if (!body.ok) {
    sendFailure(res, req, body);
    return;
  }

  const written = writeCheck(db, dayKey, body.value, now);
  if (!written.ok) {
    // A date with no note is a miss; a body the page would never send is a
    // client error. The two are not the same answer.
    if (written.error === 'not_found') {
      sendJson(res, 404, { error: written.error, detail: written.detail });
      return;
    }
    sendFailure(res, req, written);
    return;
  }
  sendJson(res, 200, written.note);
}

/**
 * Answer POST /api/day/:date/rebuild. The projection is a cache; this proves it.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 */
function handleRebuildDay(req, res, db, dayKey) {
  if (!isDayKey(dayKey)) {
    sendJson(res, 400, {
      error: 'invalid_day',
      detail: 'day must be a day key such as 2026-12-04.',
    });
    return;
  }

  const rebuilt = rebuildDay(db, dayKey);
  if (!rebuilt.ok) {
    sendFailure(res, req, rebuilt);
    return;
  }

  sendJson(res, 200, { rebuilt: rebuilt.value });
}

/**
 * Answer POST /api/day/:date/seal. Sealing is idempotent: the second call
 * answers with the same sealed day and writes nothing. The day must have
 * ended; there is no unsealing.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 * @param {Date} now
 */
function handleSealDay(res, db, dayKey, now) {
  const result = sealDay(db, dayKey, now);
  if (!result.ok) {
    sendJson(res, result.status ?? 400, {
      error: result.error,
      detail: result.detail,
    });
    return;
  }

  sendJson(res, 200, {
    day: result.day,
    sealed: true,
    alreadySealed: result.alreadySealed,
  });
}

/**
 * Answer POST /api/day/:date/off. The body names whether the day is Off and
 * whether blocks already on it should move to the backlog. A day with blocks
 * answers 409 `day_has_blocks` (with `blockCount`) until the caller confirms
 * with `movePlannedToBacklog: true`. The answer is the whole day payload plus
 * the day key and the number of blocks moved.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 * @param {Date} now
 */
async function handleDayOff(req, res, db, dayKey, now = new Date()) {
  if (!isDayKey(dayKey)) {
    sendJson(res, 400, {
      error: 'invalid_day',
      detail: 'day must be a day key such as 2026-12-04.',
    });
    return;
  }

  const body = await readJsonBody(req);
  if (!body.ok) {
    sendFailure(res, req, body);
    return;
  }
  const input = body.value;
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    sendFailure(res, req, { error: 'invalid_body', detail: 'Expected a JSON object.' });
    return;
  }
  const record = /** @type {Record<string, unknown>} */ (input);
  if (typeof record.off !== 'boolean') {
    sendFailure(res, req, { error: 'invalid_off', detail: 'off must be true or false.' });
    return;
  }
  if (
    record.movePlannedToBacklog !== undefined &&
    typeof record.movePlannedToBacklog !== 'boolean'
  ) {
    sendFailure(res, req, {
      error: 'invalid_body',
      detail: 'movePlannedToBacklog must be true or false.',
    });
    return;
  }

  const result = record.off
    ? markDayOff(
        db,
        dayKey,
        { movePlannedToBacklog: record.movePlannedToBacklog === true },
        now,
      )
    : unmarkDayOff(db, dayKey, now);

  if (!result.ok) {
    sendJson(res, typeof result.status === 'number' ? result.status : 400, {
      error: result.error,
      detail: result.detail,
      ...('blockCount' in result && typeof result.blockCount === 'number'
        ? { blockCount: result.blockCount }
        : {}),
    });
    return;
  }

  sendJson(res, 200, {
    ...dayPayload(db, dayKey, now),
    day: dayKey,
    markedOff: result.markedOff,
    movedToBacklog: result.movedToBacklog ?? 0,
  });
}

/**
 * Answer POST /api/sessions/rebuild. The sessions projection is a cache too:
 * emptying it and replaying the log must give the same rows back.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 */
function handleRebuildSessions(res, db) {
  const rebuilt = rebuildSessions(db);
  sendJson(res, 200, { rebuilt: rebuilt.value });
}

/**
 * Answer POST /api/blocks/:id/start and /stop. Both answer with the day the
 * session belongs to, so the page re-renders from the service's derived state
 * rather than from its own guess.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @param {'start' | 'stop'} action
 * @param {Date} now
 */
function handleSessionWrite(res, db, id, action, now = new Date()) {
  // Both writes use the service's clock. A start stamped with the wall clock
  // while its row keeps the block's day is two different claims about the same
  // moment; the injected clock exists so a test (and a catch-up run) can say
  // when "now" is.
  const result = action === 'start' ? startSession(db, id, now) : stopSession(db, id, now);

  if (result === null) {
    sendJson(res, 404, { error: 'not_found', detail: 'No block with that id.' });
    return;
  }
  if (!result.ok) {
    // A refusal is the service answering, not the service failing: one current
    // A refusal is the service answering, not the service failing: one current
    // item at a time, a stop needs something running, and a sealed day cannot
    // be started. All three are conflicts with the current state, not a bad
    // request.
    const refusals = ['session_running', 'not_running', 'day_sealed'];
    sendJson(res, refusals.includes(result.error) ? 409 : 400, {
      error: result.error,
      detail: result.detail,
    });
    return;
  }

  const payload = dayPayload(db, result.day, now);
  if (result.queuedStart) {
    // The answer says what happened to the work that was waiting: it started,
    // or it did not and why. The day payload alone cannot say that.
    sendJson(res, 200, {
      ...payload,
      queuedStart: {
        queueId: result.queuedStart.queueId,
        blockId: result.queuedStart.blockId,
        title: result.queuedStart.title,
        started: result.queuedStart.started,
        reason: result.queuedStart.reason,
      },
    });
    return;
  }

  sendJson(res, 200, payload);
}

/**
 * Answer GET /api/ideas. `status` is optional; `all` is the same as omitting
 * it. A status outside the allowed set is a client error, not an empty list.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string | null} requested
 */
function sendIdeas(res, db, requested) {
  /** @type {string | null} */
  let status = null;

  if (requested !== null && requested !== 'all') {
    if (!IDEA_STATUSES.includes(requested)) {
      sendJson(res, 400, {
        error: 'invalid_status',
        detail: 'status must be open, done, dropped or all.',
      });
      return;
    }
    status = requested;
  }

  sendJson(res, 200, {
    ideas: readIdeas(db, { status }),
    generatedAt: new Date().toISOString(),
  });
}

/**
 * Answer POST /api/ideas: validate, append idea_created and insert the
 * projection row, then return the created idea.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 */
async function handleCreateIdea(req, res, db, now = new Date()) {
  const body = await readJsonBody(req);
  if (!body.ok) {
    sendFailure(res, req, body);
    return;
  }

  // The rules live in service/ideas.mjs; the HTTP layer only moves bytes.
  const created = createIdea(db, body.value, now);
  if (!created.ok) {
    sendFailure(res, req, created);
    return;
  }

  sendJson(res, 201, created.idea);
}

/**
 * Answer POST /api/ideas/reorder: one `idea_reordered` event carries the whole
 * queue, so moving an idea is one write. The answer is the same shape as a
 * read, with the new order already applied.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 */
async function handleReorderIdeas(req, res, db, now = new Date()) {
  const body = await readJsonBody(req);
  if (!body.ok) {
    sendFailure(res, req, body);
    return;
  }

  const reordered = reorderIdeas(db, body.value, now);
  if (!reordered.ok) {
    sendFailure(res, req, reordered);
    return;
  }

  sendJson(res, 200, {
    ideas: reordered.ideas,
    generatedAt: new Date().toISOString(),
  });
}

/**
 * Answer PATCH /api/ideas/:id. Text, status, tags and the action line each write
 * their own event, in one transaction.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 */
async function handleUpdateIdea(req, res, db, id, now = new Date()) {
  const current = findIdea(db, id);
  if (!current) {
    sendJson(res, 404, { error: 'not_found', detail: 'No idea with that id.' });
    return;
  }

  const body = await readJsonBody(req);
  if (!body.ok) {
    sendFailure(res, req, body);
    return;
  }

  const updated = updateIdea(db, id, body.value, now);
  if (updated === null) {
    sendJson(res, 404, { error: 'not_found', detail: 'No idea with that id.' });
    return;
  }
  if (!updated.ok) {
    sendFailure(res, req, updated);
    return;
  }

  sendJson(res, 200, updated.idea);
}

/**
 * Answer POST /api/ideas/:id/pick: put an open idea on the day as a candidate
 * block and answer with the idea and the block it produced.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 */
async function handlePickIdea(req, res, db, id, now = new Date()) {
  const current = findIdea(db, id);
  if (!current) {
    sendJson(res, 404, { error: 'not_found', detail: 'No idea with that id.' });
    return;
  }

  const body = await readJsonBody(req);
  if (!body.ok) {
    sendFailure(res, req, body);
    return;
  }

  const picked = pickIdea(db, id, body.value, now);
  if (picked === null) {
    sendJson(res, 404, { error: 'not_found', detail: 'No idea with that id.' });
    return;
  }
  if (!picked.ok) {
    sendFailure(res, req, picked);
    return;
  }

  // Answer with the derived block, not the raw row: the page adopts it into
  // the grid, so it must carry the same coverage and outcome a day read gives.
  const block = readDayBlock(db, picked.block.day, picked.block.id, now);
  if (!block) {
    sendJson(res, 500, { error: 'internal_error' });
    return;
  }

  sendJson(res, 201, { idea: picked.idea, block });
}

/**
 * Answer GET /api/backlog: the queue with its causes, notes and resolved items.
 * `openCount` and `oldestOpenAgeDays` are derived here so the collapsed panel
 * never has to do arithmetic on a list it may not have read yet.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 */
function sendBacklog(res, db, now = new Date()) {
  sendJson(res, 200, readBacklogPayload(db, now));
}

/**
 * Answer POST /api/day/:date/backlog: enter every block on that day whose
 * window ended unstarted, with cause missed. Running it twice enters nothing
 * new, so a page load may sweep every time.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 */
function handleBacklogSweep(req, res, db, dayKey, now = new Date()) {
  if (!isDayKey(dayKey)) {
    sendJson(res, 400, { error: 'invalid_date', detail: 'Expected a YYYY-MM-DD date.' });
    return;
  }

  const swept = sweepMissedBacklog(db, dayKey, now);
  if (!swept.ok) {
    sendFailure(res, req, swept);
    return;
  }

  sendJson(res, 200, {
    ...readBacklogPayload(db, now),
    swept: { day: dayKey, entered: swept.entered, existing: swept.existing },
  });
}

/**
 * Answer PATCH /api/backlog/:id with a note: why the item is in the queue.
 * The note survives a reschedule because it belongs to the item, not the block.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 */
async function handleBacklogNote(req, res, db, id, now = new Date()) {
  if (!findBacklogItem(db, id)) {
    sendJson(res, 404, { error: 'not_found', detail: 'No backlog item with that id.' });
    return;
  }

  const body = await readJsonBody(req);
  if (!body.ok) {
    sendFailure(res, req, body);
    return;
  }

  const written = writeBacklogNote(db, id, body.value, now);
  if (written === null) {
    sendJson(res, 404, { error: 'not_found', detail: 'No backlog item with that id.' });
    return;
  }
  if (!written.ok) {
    sendFailure(res, req, written);
    return;
  }
  sendJson(res, 200, written.item);
}

/**
 * Answer POST /api/backlog/:id/reschedule. The answer carries the item and the
 * derived block, so the page can place the block without a second read.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 */
async function handleBacklogReschedule(req, res, db, id, now = new Date()) {
  if (!findBacklogItem(db, id)) {
    sendJson(res, 404, { error: 'not_found', detail: 'No backlog item with that id.' });
    return;
  }

  const body = await readJsonBody(req);
  if (!body.ok) {
    sendFailure(res, req, body);
    return;
  }

  const result = rescheduleBacklogItem(db, id, body.value, now);
  if (result === null) {
    sendJson(res, 404, { error: 'not_found', detail: 'No backlog item with that id.' });
    return;
  }
  if (!result.ok) {
    sendFailure(res, req, result);
    return;
  }

  const block = readDayBlock(db, result.block.day, result.block.id, now);
  if (!block) {
    sendJson(res, 500, { error: 'internal_error' });
    return;
  }

  sendJson(res, 200, { item: result.item, block });
}

/**
 * Answer POST /api/backlog/:id/done. For a backlog item, completing is always
 * late, and the item records that. Coverage is not rewritten.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 */
function handleBacklogDone(req, res, db, id, now = new Date()) {
  const result = completeBacklogItemLate(db, id, now);
  if (result === null) {
    sendJson(res, 404, { error: 'not_found', detail: 'No backlog item with that id.' });
    return;
  }
  if (!result.ok) {
    sendFailure(res, req, result);
    return;
  }
  sendJson(res, 200, result.item);
}

/**
 * Answer POST /api/backlog/:id/drop. A reason is required: dropping is a
 * decision with a record, never a deletion.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 */
async function handleBacklogDrop(req, res, db, id, now = new Date()) {
  if (!findBacklogItem(db, id)) {
    sendJson(res, 404, { error: 'not_found', detail: 'No backlog item with that id.' });
    return;
  }

  const body = await readJsonBody(req);
  if (!body.ok) {
    sendFailure(res, req, body);
    return;
  }

  const result = dropBacklogItem(db, id, body.value, now);
  if (result === null) {
    sendJson(res, 404, { error: 'not_found', detail: 'No backlog item with that id.' });
    return;
  }
  if (!result.ok) {
    sendFailure(res, req, result);
    return;
  }
  sendJson(res, 200, result.item);
}

/**
 * Answer POST /api/blocks/:id/interrupt: the block entered the backlog because
 * something took over. The cause is derived here, never sent by the page.
 * Ticket 08 composes this with stopping the displaced session.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 */
/**
 * Answer GET /api/habits: the standing surface — the habits, their seven-day
 * ticks, the clean-day verdict per day and the streak. Everything is derived
 * from the log and the schedule; the read writes nothing.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Date} now
 * @param {string | null} requested
 */
function sendHabits(res, db, now, requested) {
  const today = requested ?? dayOf(now);
  if (!isDayKey(today)) {
    sendJson(res, 400, { error: 'invalid_date', message: 'Expected a YYYY-MM-DD date.' });
    return;
  }
  sendJson(res, 200, readHabitsSurface(db, today, now));
}

/**
 * Answer POST /api/habits: add one habit. A habit is a standing record, not a
 * fact about one day, so no seal guards it.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Date} now
 */
async function handleCreateHabit(req, res, db, now) {
  const body = await readJsonBody(req);
  if (!body.ok) {
    sendFailure(res, req, body);
    return;
  }

  const created = createHabit(db, body.value, now);
  if (!created.ok) {
    sendFailure(res, req, created);
    return;
  }
  sendJson(res, 201, created.habit);
}

/**
 * Answer PATCH /api/habits/:id: rename, or retire. A retired habit keeps every
 * tick; retiring is the "delete" this system offers.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @param {Date} now
 */
async function handleUpdateHabit(req, res, db, id, now) {
  const body = await readJsonBody(req);
  if (!body.ok) {
    sendFailure(res, req, body);
    return;
  }

  const updated = updateHabit(db, id, body.value, now);
  if (updated === null) {
    sendJson(res, 404, { error: 'not_found', detail: 'No habit with that id.' });
    return;
  }
  if (!updated.ok) {
    sendFailure(res, req, updated);
    return;
  }
  sendJson(res, 200, updated.habit);
}

/**
 * Answer POST /api/habits/ticks: tick or untick one habit on one day. The
 * answer is the whole surface, so the page re-renders from the service's
 * derived streak instead of its own arithmetic.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Date} now
 */
async function handleHabitTick(req, res, db, now) {
  const body = await readJsonBody(req);
  if (!body.ok) {
    sendFailure(res, req, body);
    return;
  }

  const written = writeHabitTick(db, body.value, now);
  if (!written.ok) {
    sendFailure(res, req, written);
    return;
  }
  // A repeat tick and a first tick answer the same surface: neither is an
  // error, and the page draws what the service derived either way.
  sendJson(res, 200, written.surface);
}

function handleBlockInterrupt(req, res, db, id, now = new Date()) {
  const result = enterInterruptedBlock(db, id, now);
  if (!result.ok) {
    sendFailure(res, req, result);
    return;
  }
  sendJson(res, 201, { item: result.item });
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:sqlite').DatabaseSync} db
 */
async function handleRequest(req, res, db, context) {
  const origin = req.headers.origin;
  corsHeaders(res, origin);

  if (!isAllowedHost(req.headers.host)) {
    sendJson(res, 403, { error: 'forbidden_host' });
    return;
  }

  if (origin !== undefined && !isAllowedOrigin(origin)) {
    sendJson(res, 403, { error: 'forbidden_origin' });
    return;
  }

  const method = typeof req.method === 'string' ? req.method.toUpperCase() : '';
  if (
    MUTATING_METHODS.has(method) &&
    (origin !== undefined || hasRequestBody(req)) &&
    !isJsonMediaType(req.headers['content-type'])
  ) {
    sendJson(res, 415, {
      error: 'unsupported_media_type',
      detail: 'State-changing requests must use Content-Type: application/json.',
    });
    return;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // Sealing is a fact about the clock, not a client action. Sweep before the
  // request is read: a page opening at 00:01 seals the day that ended while
  // the service was down, and a write cannot slip into the sealed day.
  context.sweep();

  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const pathname = url.pathname;

  // A known path answers 405 for a wrong method; only an unknown path is 404.
  if (pathname === '/api/health') {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      version: SERVICE_VERSION,
      db: readSchemaVersion(db) !== null,
    });
    return;
  }

  if (pathname === URGENT_PATH) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    await handleUrgent(req, res, db, context.now());
    return;
  }

  if (pathname === URGENT_QUEUE_REBUILD_PATH) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    const rebuilt = rebuildUrgentQueue(db);
    sendJson(res, 200, { rebuilt: rebuilt.value });
    return;
  }

  if (pathname === SESSIONS_REBUILD_PATH) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    handleRebuildSessions(res, db);
    return;
  }

  const rebuildMatch = REBUILD_PATH.exec(pathname);
  if (rebuildMatch) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    handleRebuildDay(req, res, db, /** @type {string} */ (rebuildMatch[1]));
    return;
  }

  const sealMatch = SEAL_PATH.exec(pathname);
  if (sealMatch) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    handleSealDay(res, db, /** @type {string} */ (sealMatch[1]), context.now());
    return;
  }

  const dayOffMatch = DAY_OFF_PATH.exec(pathname);
  if (dayOffMatch) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    let offDay;
    try {
      offDay = decodeURIComponent(/** @type {string} */ (dayOffMatch[1]));
    } catch {
      sendJson(res, 400, {
        error: 'invalid_day',
        detail: 'day must be a day key such as 2026-12-04.',
      });
      return;
    }
    await handleDayOff(req, res, db, offDay, context.now());
    return;
  }

  const backlogSweepMatch = BACKLOG_SWEEP_PATH.exec(pathname);
  if (backlogSweepMatch) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    handleBacklogSweep(
      req,
      res,
      db,
      /** @type {string} */ (backlogSweepMatch[1]),
      context.now(),
    );
    return;
  }

  const copyDayMatch = COPY_DAY_PATH.exec(pathname);
  if (copyDayMatch) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    await handleCopyDay(req, res, db, /** @type {string} */ (copyDayMatch[1]), context.now());
    return;
  }

  const weekMatch = WEEK_PATH.exec(pathname);
  if (weekMatch) {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    sendWeek(res, db, /** @type {string} */ (weekMatch[1]), context.now());
    return;
  }

  const monthMatch = MONTH_PATH.exec(pathname);
  if (monthMatch) {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    let requested;
    try {
      requested = decodeURIComponent(/** @type {string} */ (monthMatch[1]));
    } catch {
      sendJson(res, 400, {
        error: 'invalid_month',
        detail: 'month must be a month key such as 2026-12.',
      });
      return;
    }
    sendMonth(res, db, requested, context.now());
    return;
  }

  const logMatch = LOG_PATH.exec(pathname);
  if (logMatch) {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    sendDayLog(res, db, /** @type {string} */ (logMatch[1]), context.now());
    return;
  }

  const dayMatch = DAY_PATH.exec(pathname);
  if (dayMatch) {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    const dayKey = /** @type {string} */ (dayMatch[1]);
    sendDay(res, db, dayKey);
    return;
  }

  const annotationMatch = EVENT_ANNOTATION_PATH.exec(pathname);
  if (annotationMatch) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }

    let id;
    try {
      id = decodeURIComponent(/** @type {string} */ (annotationMatch[1]));
    } catch {
      sendJson(res, 400, {
        error: 'bad_id',
        detail: 'The event id is not valid URL encoding.',
      });
      return;
    }
    await handleAnnotateEvent(req, res, db, id, context.now());
    return;
  }

  // An event is immutable (ADR 0001). There is no route that updates or
  // deletes one; annotating is the only write, and it appends a new event.
  if (EVENT_PATH.test(pathname)) {
    res.setHeader('Allow', 'OPTIONS');
    sendJson(res, 405, {
      error: 'method_not_allowed',
      detail: 'An event is immutable. Annotate it instead of editing or removing it.',
    });
    return;
  }

  const noteItemChecksMatch = NOTE_ITEM_CHECKS_PATH.exec(pathname);
  if (noteItemChecksMatch) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    let id;
    try {
      id = decodeURIComponent(/** @type {string} */ (noteItemChecksMatch[1]));
    } catch {
      sendJson(res, 400, { error: 'bad_id', detail: 'The note id is not valid URL encoding.' });
      return;
    }
    await handleWriteNoteCheck(req, res, db, id, context.now());
    return;
  }

  const noteItemMatch = NOTE_ITEM_PATH.exec(pathname);
  if (noteItemMatch) {
    let id;
    try {
      id = decodeURIComponent(/** @type {string} */ (noteItemMatch[1]));
    } catch {
      sendJson(res, 400, { error: 'bad_id', detail: 'The note id is not valid URL encoding.' });
      return;
    }
    if (req.method === 'GET') {
      sendNoteById(res, db, id);
      return;
    }
    if (req.method === 'PUT' || req.method === 'PATCH') {
      await handleUpdateNote(req, res, db, id, context.now());
      return;
    }
    if (req.method === 'DELETE') {
      handleDeleteNote(res, db, id, context.now());
      return;
    }
    res.setHeader('Allow', 'GET, PUT, PATCH, DELETE, OPTIONS');
    sendJson(res, 405, { error: 'method_not_allowed' });
    return;
  }

  const noteChecksMatch = NOTE_CHECKS_PATH.exec(pathname);
  if (noteChecksMatch) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    let dayKey;
    try {
      dayKey = decodeURIComponent(/** @type {string} */ (noteChecksMatch[1]));
    } catch {
      sendJson(res, 400, { error: 'bad_id', detail: 'The date is not valid URL encoding.' });
      return;
    }
    await handleWriteCheck(req, res, db, dayKey, context.now());
    return;
  }

  const notesMatch = pathname === '/api/notes';
  if (notesMatch) {
    if (req.method === 'GET') {
      sendNotes(res, db, url.searchParams.get('day'));
      return;
    }
    if (req.method === 'POST') {
      await handleCreateNote(req, res, db, context.now());
      return;
    }
    res.setHeader('Allow', 'GET, POST, OPTIONS');
    sendJson(res, 405, { error: 'method_not_allowed' });
    return;
  }

  const noteMatch = NOTE_PATH.exec(pathname);
  if (noteMatch) {
    let dayKey;
    try {
      dayKey = decodeURIComponent(/** @type {string} */ (noteMatch[1]));
    } catch {
      sendJson(res, 400, { error: 'bad_id', detail: 'The date is not valid URL encoding.' });
      return;
    }
    if (req.method === 'GET') {
      sendNote(res, db, dayKey);
      return;
    }
    if (req.method !== 'PUT') {
      res.setHeader('Allow', 'GET, PUT, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    await handleWriteNote(req, res, db, dayKey, context.now());
    return;
  }

  if (pathname === '/api/blocks') {
    if (req.method === 'GET') {
      // The collection read is the day read for the requested day, or today.
      const requested = url.searchParams.get('day');
      sendDay(res, db, requested ?? dayOf(context.now()), context.now());
      return;
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    await handleCreateBlock(req, res, db, context.now());
    return;
  }

  const interruptMatch = BLOCK_INTERRUPT_PATH.exec(pathname);
  if (interruptMatch) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    let id;
    try {
      id = decodeURIComponent(/** @type {string} */ (interruptMatch[1]));
    } catch {
      sendJson(res, 400, {
        error: 'bad_id',
        detail: 'The block id is not valid URL encoding.',
      });
      return;
    }
    handleBlockInterrupt(req, res, db, id, context.now());
    return;
  }

  const sessionMatch = SESSION_PATH.exec(pathname);
  if (sessionMatch) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    let sessionId;
    try {
      sessionId = decodeURIComponent(/** @type {string} */ (sessionMatch[1]));
    } catch {
      sendJson(res, 400, {
        error: 'bad_id',
        detail: 'The block id is not valid URL encoding.',
      });
      return;
    }
    handleSessionWrite(
      res,
      db,
      sessionId,
      /** @type {'start' | 'stop'} */ (sessionMatch[2]),
      context.now(),
    );
    return;
  }

  const blockRestoreMatch = BLOCK_RESTORE_PATH.exec(pathname);
  if (blockRestoreMatch) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    let restoreId;
    try {
      restoreId = decodeURIComponent(blockRestoreMatch[1]);
    } catch {
      sendJson(res, 400, { error: 'bad_id', detail: 'The block id is not valid URL encoding.' });
      return;
    }
    handleRestoreBlock(res, db, restoreId, context.now());
    return;
  }

  const blockDuplicateMatch = BLOCK_DUPLICATE_PATH.exec(pathname);
  if (blockDuplicateMatch) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    let duplicateId;
    try {
      duplicateId = decodeURIComponent(blockDuplicateMatch[1]);
    } catch {
      sendJson(res, 400, { error: 'bad_id', detail: 'The block id is not valid URL encoding.' });
      return;
    }
    handleDuplicateBlock(res, db, duplicateId, context.now());
    return;
  }

  const blockMoveMatch = BLOCK_MOVE_PATH.exec(pathname);
  if (blockMoveMatch) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }

    let id;
    try {
      id = decodeURIComponent(/** @type {string} */ (blockMoveMatch[1]));
    } catch {
      sendJson(res, 400, {
        error: 'bad_id',
        detail: 'The block id is not valid URL encoding.',
      });
      return;
    }
    await handleMoveBlock(req, res, db, id, context.now());
    return;
  }

  const blockMatch = BLOCK_PATH.exec(pathname);
  if (blockMatch) {
    if (req.method !== 'DELETE' && req.method !== 'PATCH') {
      res.setHeader('Allow', 'DELETE, PATCH, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }

    let id;
    try {
      id = decodeURIComponent(/** @type {string} */ (blockMatch[1]));
    } catch {
      // `%zz` is not a URL-encoded id; the client chose to send nonsense.
      sendJson(res, 400, {
        error: 'bad_id',
        detail: 'The block id is not valid URL encoding.',
      });
      return;
    }
    if (req.method === 'DELETE') {
      handleRemoveBlock(res, db, id, context.now());
      return;
    }
    await handleUpdateBlock(req, res, db, id, context.now());
    return;
  }

  // The ideas rebuild is an exact path, checked before the :id route so it is
  // never read as an id.
  // The backlog's rebuild is an exact path, checked before the :id routes.
  if (pathname === HABITS_REBUILD_PATH) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    const rebuilt = rebuildHabits(db);
    sendJson(res, 200, { rebuilt: rebuilt.value });
    return;
  }

  if (pathname === HABIT_TICKS_PATH) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    await handleHabitTick(req, res, db, context.now());
    return;
  }

  if (pathname === HABITS_PATH) {
    if (req.method === 'GET') {
      sendHabits(res, db, context.now(), url.searchParams.get('day'));
      return;
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    await handleCreateHabit(req, res, db, context.now());
    return;
  }

  const habitMatch = HABIT_PATH.exec(pathname);
  if (habitMatch) {
    // A habit is retired, never deleted: its ticks are the history.
    if (req.method === 'DELETE') {
      sendJson(res, 404, {
        error: 'not_found',
        detail: 'A habit is retired, never deleted.',
      });
      return;
    }
    if (req.method !== 'PATCH') {
      res.setHeader('Allow', 'PATCH, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }

    let id;
    try {
      id = decodeURIComponent(/** @type {string} */ (habitMatch[1]));
    } catch {
      sendJson(res, 400, {
        error: 'bad_id',
        detail: 'The habit id is not valid URL encoding.',
      });
      return;
    }
    await handleUpdateHabit(req, res, db, id, context.now());
    return;
  }

  if (pathname === BACKLOG_REBUILD_PATH) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    const rebuilt = rebuildBacklog(db);
    sendJson(res, 200, { rebuilt: rebuilt.value });
    return;
  }

  if (pathname === BACKLOG_PATH) {
    // There is deliberately no POST here. Entry is a fact the service records
    // (a missed sweep or an interruption), never a cause the page names.
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    sendBacklog(res, db, context.now());
    return;
  }

  const backlogVerbMatch = BACKLOG_VERB_PATH.exec(pathname);
  if (backlogVerbMatch) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }

    let id;
    try {
      id = decodeURIComponent(/** @type {string} */ (backlogVerbMatch[1]));
    } catch {
      sendJson(res, 400, {
        error: 'bad_id',
        detail: 'The backlog id is not valid URL encoding.',
      });
      return;
    }

    const verb = backlogVerbMatch[2];
    if (verb === 'reschedule') {
      await handleBacklogReschedule(req, res, db, id, context.now());
      return;
    }
    if (verb === 'done') {
      handleBacklogDone(req, res, db, id, context.now());
      return;
    }
    await handleBacklogDrop(req, res, db, id, context.now());
    return;
  }

  const backlogItemMatch = BACKLOG_ITEM_PATH.exec(pathname);
  if (backlogItemMatch) {
    // A backlog item is resolved, never deleted. A DELETE is a miss, not a
    // method the path knows.
    if (req.method === 'DELETE') {
      sendJson(res, 404, {
        error: 'not_found',
        detail: 'A backlog item is resolved, never deleted.',
      });
      return;
    }
    if (req.method !== 'PATCH') {
      res.setHeader('Allow', 'PATCH, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }

    let id;
    try {
      id = decodeURIComponent(/** @type {string} */ (backlogItemMatch[1]));
    } catch {
      sendJson(res, 400, {
        error: 'bad_id',
        detail: 'The backlog id is not valid URL encoding.',
      });
      return;
    }
    await handleBacklogNote(req, res, db, id, context.now());
    return;
  }

  if (pathname === IDEAS_REBUILD_PATH) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    const rebuilt = rebuildIdeas(db);
    sendJson(res, 200, { rebuilt: rebuilt.value });
    return;
  }

  // The reorder path is exact too, checked before the :id route so it is never
  // read as an idea id.
  if (pathname === IDEAS_REORDER_PATH) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    await handleReorderIdeas(req, res, db, context.now());
    return;
  }

  if (pathname === '/api/ideas') {
    if (req.method === 'GET') {
      sendIdeas(res, db, url.searchParams.get('status'));
      return;
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    await handleCreateIdea(req, res, db, context.now());
    return;
  }

  const ideaPickMatch = IDEA_PICK_PATH.exec(pathname);
  if (ideaPickMatch) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }

    let id;
    try {
      id = decodeURIComponent(/** @type {string} */ (ideaPickMatch[1]));
    } catch {
      sendJson(res, 400, {
        error: 'bad_id',
        detail: 'The idea id is not valid URL encoding.',
      });
      return;
    }
    await handlePickIdea(req, res, db, id, context.now());
    return;
  }

  const ideaMatch = IDEA_PATH.exec(pathname);
  if (ideaMatch) {
    // An idea is dropped, never deleted. A DELETE is a miss, not a method.
    if (req.method === 'DELETE') {
      sendJson(res, 404, {
        error: 'not_found',
        detail: 'An idea is dropped, never deleted.',
      });
      return;
    }
    if (req.method !== 'PATCH') {
      res.setHeader('Allow', 'PATCH, OPTIONS');
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }

    let id;
    try {
      id = decodeURIComponent(/** @type {string} */ (ideaMatch[1]));
    } catch {
      sendJson(res, 400, {
        error: 'bad_id',
        detail: 'The idea id is not valid URL encoding.',
      });
      return;
    }
    await handleUpdateIdea(req, res, db, id, context.now());
    return;
  }

  sendJson(res, 404, { error: 'not_found' });
}

/**
 * Boot the service on a loopback address. Tests pass port 0 and a temp db.
 *
 * @param {{ dbPath?: string, port?: number, host?: string, now?: () => Date }} [options]
 * @returns {Promise<{
 *   server: import('node:http').Server,
 *   db: import('node:sqlite').DatabaseSync,
 *   host: string,
 *   port: number,
 *   dbPath: string,
 *   url: string,
 *   close: () => Promise<void>,
 * }>}
 */
export function startServer(options = {}) {
  const dbPath = options.dbPath ?? process.env.PPD_DB ?? DEFAULT_DB_PATH;
  const port = options.port ?? DEFAULT_PORT;
  const host = options.host ?? DEFAULT_HOST;
  // Tests pass a fixed clock; the page always uses the machine's.
  const now = typeof options.now === 'function' ? options.now : () => new Date();

  const db = openDb(dbPath);
  recordInstallDay(db, now());

  // The service may have been down at midnight. Seal every day that ended while
  // it was away, then re-check on every request so a write cannot slip into a
  // day that has since sealed and a day that gains history still gets sealed.
  const sweep = () => {
    sealDueDays(db, now());
  };
  sweep();

  const server = createServer((req, res) => {
    handleRequest(req, res, db, { now, sweep }).catch((error) => {
      console.error('[ppd] request failed:', error);
      if (!res.headersSent) sendJson(res, 500, { error: 'internal_error' });
      else res.end();
    });
  });

  return new Promise((resolvePromise, rejectPromise) => {
    const onError = (error) => {
      closeDb(db);
      rejectPromise(error);
    };
    server.once('error', onError);

    server.listen(port, host, () => {
      server.off('error', onError);
      const address = server.address();
      const boundPort = typeof address === 'object' && address !== null ? address.port : port;

      resolvePromise({
        server,
        db,
        host,
        port: boundPort,
        dbPath,
        url: `http://${host}:${boundPort}`,
        close: () =>
          new Promise((done) => {
            server.close(() => {
              closeDb(db);
              done();
            });
            server.closeAllConnections();
          }),
      });
    });
  });
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  return resolve(entry) === fileURLToPath(import.meta.url);
}

if (isMainModule()) {
  startServer()
    .then((app) => {
      console.log(`[ppd] service listening on ${app.url} (db: ${app.dbPath})`);
      const shutdown = () => {
        app.close().finally(() => process.exit(0));
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    })
    .catch((error) => {
      console.error('[ppd] service failed to start:', error);
      process.exit(1);
    });
}
