import { randomUUID } from 'node:crypto';
import { reconcileBacklogForBlock } from './backlog.mjs';
import { dayOf, isDayKey, minutesSinceDayStart } from './day.mjs';
import { coverageOf, outcomeForBlock, plannedMinutesOf } from './coverage.mjs';
import { appendEvent, transact } from './events.mjs';
import { isDaySealed, sealedDayFailure } from './seal.mjs';
import { isDayMarkedOff, markedOffDayFailure } from './off-day-state.mjs';
import { sessionMinutes } from './sessions.mjs';

/**
 * Blocks are a projection of the event log (ADR 0001). Every mutation appends
 * one immutable event and updates the projection in the same transaction.
 * `blocks` may be emptied at any time and rebuilt from `events` alone.
 *
 * The projection is what the page reads; the event log is what happened.
 */

export const GRID_MINUTES = 15;
export const DAY_MINUTES = 1440;
export const MIN_DURATION_MINUTES = GRID_MINUTES;
export const MIN_TITLE_LENGTH = 1;
export const MAX_TITLE_LENGTH = 200;

/** @typedef {{ startMin: number, endMin: number }} MinuteRange */

/** @typedef {{ id: string, taskId: string | null, ideaId: string | null, day: string, startMin: number, endMin: number, title: string }} ProjectedBlock */

/** @typedef {ProjectedBlock & { conflict: boolean, plannedMinutes: number, workedMinutes: number, coverage: number, outcome: import('./coverage.mjs').Outcome | null, interrupted?: boolean, urgent?: boolean }} DayBlock */

/** @typedef {{ ok: true, value: T } | { ok: false, error: string, detail: string }} Result<T> */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {value is number}
 */
function isInteger(value) {
  return typeof value === 'number' && Number.isInteger(value);
}

/**
 * @param {string} error
 * @param {string} detail
 * @returns {{ ok: false, error: string, detail: string }}
 */
function invalid(error, detail) {
  return { ok: false, error, detail };
}

/**
 * Validate a start/end pair for one day.
 *
 * @param {unknown} startMin
 * @param {unknown} endMin
 * @returns {Result<MinuteRange>}
 */
export function validateRange(startMin, endMin) {
  if (!isInteger(startMin) || !isInteger(endMin)) {
    return invalid('invalid_range', 'startMin and endMin must be whole numbers.');
  }
  if (startMin % GRID_MINUTES !== 0 || endMin % GRID_MINUTES !== 0) {
    return invalid('invalid_range', 'startMin and endMin must be multiples of 15.');
  }
  if (startMin < 0 || endMin > DAY_MINUTES) {
    return invalid('invalid_range', 'The block must stay inside 0..1440 minutes.');
  }
  if (startMin >= endMin) {
    return invalid('invalid_range', 'startMin must be earlier than endMin.');
  }
  return { ok: true, value: { startMin, endMin } };
}

/**
 * @param {unknown} title
 * @returns {Result<string>}
 */
export function validateTitle(title) {
  if (typeof title !== 'string') {
    return invalid('invalid_title', 'title must be a string.');
  }
  const trimmed = title.trim();
  if (trimmed.length < MIN_TITLE_LENGTH || trimmed.length > MAX_TITLE_LENGTH) {
    return invalid('invalid_title', 'title must be 1..200 characters after trim.');
  }
  return { ok: true, value: trimmed };
}

/**
 * Validate a POST /api/blocks body.
 *
 * @param {unknown} input
 * @returns {Result<{ day: string, startMin: number, endMin: number, title: string }>}
 */
export function validateCreate(input) {
  if (!isRecord(input)) {
    return invalid('invalid_body', 'Expected a JSON object.');
  }

  if (!isDayKey(input.day)) {
    return invalid('invalid_day', 'day must be a day key such as 2026-12-04.');
  }

  const range = validateRange(input.startMin, input.endMin);
  if (!range.ok) return range;

  const title = validateTitle(input.title);
  if (!title.ok) return title;

  return {
    ok: true,
    value: {
      day: /** @type {string} */ (input.day),
      startMin: range.value.startMin,
      endMin: range.value.endMin,
      title: title.value,
    },
  };
}

/**
 * Apply a PATCH /api/blocks/:id body to the block's current values.
 *
 * @param {ProjectedBlock} current
 * @param {unknown} input
 * @returns {Result<{ startMin: number, endMin: number, title: string, timesChanged: boolean, titleChanged: boolean }>}
 */
export function validatePatch(current, input) {
  if (!isRecord(input)) {
    return invalid('invalid_body', 'Expected a JSON object.');
  }

  const hasStart = Object.prototype.hasOwnProperty.call(input, 'startMin');
  const hasEnd = Object.prototype.hasOwnProperty.call(input, 'endMin');
  const hasTitle = Object.prototype.hasOwnProperty.call(input, 'title');
  if (!hasStart && !hasEnd && !hasTitle) {
    return invalid('invalid_patch', 'Send startMin, endMin or title.');
  }

  if (hasStart && !isInteger(input.startMin)) {
    return invalid('invalid_range', 'startMin must be a whole number.');
  }
  if (hasEnd && !isInteger(input.endMin)) {
    return invalid('invalid_range', 'endMin must be a whole number.');
  }

  const startMin = hasStart ? /** @type {number} */ (input.startMin) : current.startMin;
  const endMin = hasEnd ? /** @type {number} */ (input.endMin) : current.endMin;

  const range = validateRange(startMin, endMin);
  if (!range.ok) return range;

  /** @type {string} */
  let title = current.title;
  let titleChanged = false;
  if (hasTitle) {
    const validated = validateTitle(input.title);
    if (!validated.ok) return validated;
    title = validated.value;
    titleChanged = title !== current.title;
  }

  const timesChanged = startMin !== current.startMin || endMin !== current.endMin;
  return {
    ok: true,
    value: { startMin, endMin, title, timesChanged, titleChanged },
  };
}

/**
 * @param {Record<string, unknown>} row
 * @returns {ProjectedBlock}
 */
function toProjectedBlock(row) {
  return {
    id: String(row.id),
    taskId: row.task_id === null || row.task_id === undefined ? null : String(row.task_id),
    ideaId: row.idea_id === null || row.idea_id === undefined ? null : String(row.idea_id),
    day: String(row.day),
    startMin: Number(row.start_min),
    endMin: Number(row.end_min),
    title: String(row.title),
  };
}

/**
 * Every block id on `dayKey` that was displaced by an interruption. Reads both
 * the live backlog table and the immutable `block_interrupted` event log so
 * multi-hop reschedules that update `backlog_items.block_id` never resurrect an
 * earlier interrupted block as a ghost overlap on its original day.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 * @returns {Set<string>}
 */
export function interruptedBlockIds(db, dayKey) {
  /** @type {Set<string>} */
  const ids = new Set();
  const rows = db
    .prepare("SELECT block_id FROM backlog_items WHERE day = ? AND cause = 'interrupted'")
    .all(dayKey);
  for (const row of rows) {
    ids.add(String(row.block_id));
  }
  const eventRows = db
    .prepare("SELECT payload FROM events WHERE day = ? AND type = 'block_interrupted'")
    .all(dayKey);
  for (const row of eventRows) {
    /** @type {unknown} */
    let payload;
    try {
      payload = JSON.parse(String(row.payload));
    } catch {
      continue;
    }
    if (isRecord(payload) && typeof payload.blockId === 'string' && payload.blockId.length > 0) {
      ids.add(payload.blockId);
    }
  }
  return ids;
}

/**
 * Read one day's projection and mark every block that overlaps another.
 *
 * Coverage and outcome are derived here from the day's closed sessions and
 * the block's planned minutes. They are a view, not a column: no write path
 * stores a number a person could author, so a resized block or a corrected
 * session moves its coverage with it.
 *
 * The outcome rule lives in `coverage.mjs`; this function supplies it with the
 * two facts only the day read knows: whether a block has the open session, and
 * where the present moment sits when the day on screen is today.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 * @param {Date} [now]
 * @returns {{ blocks: DayBlock[], plannedMinutes: number, workedMinutes: number, markedOff: boolean }}
 */
export function readDayProjection(db, dayKey, now = new Date()) {
  const rows = db
    .prepare(
      `SELECT id, task_id, idea_id, day, start_min, end_min, title
         FROM blocks
        WHERE day = ?
        ORDER BY start_min, id`,
    )
    .all(dayKey);

  /**
   * A block belongs to one day and one row. A value past 24:00 can only come
   * from an imported or older record, and the model has no second row to hold
   * the rest of it yet: the day view clips it at 24:00 and the remainder is not
   * projected onto the next day. The write path refuses such a range, so this
   * is the read path's guard, not a second rule.
   *
   * @type {ProjectedBlock[]}
   */
  const projected = rows.map((row) => {
    const block = toProjectedBlock(/** @type {Record<string, unknown>} */ (row));
    return block.endMin > DAY_MINUTES ? { ...block, endMin: DAY_MINUTES } : block;
  });

  // Worked minutes are the day's stopped sessions, floored like every other
  // session duration. A running session has not finished, so it counts nothing
  // yet; the open session's live number belongs to the strip's timer. The same
  // figure is grouped by block here, which is what coverage needs.
  const stopped = db
    .prepare(
      `SELECT block_id, started_at, stopped_at
         FROM sessions
        WHERE day = ? AND stopped_at IS NOT NULL`,
    )
    .all(dayKey);

  /** @type {Map<string, number>} */
  const workedByBlock = new Map();
  let workedMinutes = 0;
  for (const row of stopped) {
    const minutes = sessionMinutes(String(row.started_at), String(row.stopped_at));
    const blockId = String(row.block_id);
    workedMinutes += minutes;
    workedByBlock.set(blockId, (workedByBlock.get(blockId) ?? 0) + minutes);
  }

  // One open session exists at most (the database enforces it). It makes its
  // block in progress, whatever its stopped minutes so far.
  const open = db
    .prepare('SELECT block_id FROM sessions WHERE stopped_at IS NULL LIMIT 1')
    .get();
  const openBlockId = open ? String(open.block_id) : null;

  // Blocks displaced via interruption and sent to the backlog keep their row
  // and worked minutes on the day, but are no longer active planned slots.
  const interruptedIds = interruptedBlockIds(db, dayKey);

  // Blocks created through the Urgent / interruption flow carry `interruptId`
  // in their `block_created` payload. Derived here from the immutable log with
  // no schema change so moved urgent blocks keep their identity across days.
  /** @type {Set<string>} */
  const urgentIds = new Set();
  if (projected.length > 0) {
    const urgentRows = db
      .prepare(
        `SELECT payload
           FROM events
          WHERE type = 'block_created'
            AND payload LIKE '%"interruptId"%'`,
      )
      .all();
    for (const row of urgentRows) {
      /** @type {unknown} */
      let payload;
      try {
        payload = JSON.parse(String(row.payload));
      } catch {
        continue;
      }
      if (
        isRecord(payload) &&
        typeof payload.interruptId === 'string' &&
        payload.interruptId.length > 0 &&
        typeof payload.blockId === 'string'
      ) {
        urgentIds.add(payload.blockId);
      }
    }
  }

  const todayKey = dayOf(now);
  const isToday = dayKey === todayKey;
  const isFuture = dayKey > todayKey;
  const nowMinutes = minutesSinceDayStart(now);
  // A sealed day is over. Every block gets its band from the work it did; an
  // open session no longer makes its block unknowable.
  const sealed = isDaySealed(db, dayKey);

  /** @type {DayBlock[]} */
  const blocks = projected.map((block) => {
    const plannedMinutes = plannedMinutesOf(block);
    const blockWorkedMinutes = workedByBlock.get(block.id) ?? 0;
    const coverage = coverageOf(blockWorkedMinutes, plannedMinutes);
    const interrupted = interruptedIds.has(block.id);
    return {
      ...block,
      conflict:
        !interrupted &&
        projected.some(
          (other) =>
            other.id !== block.id &&
            !interruptedIds.has(other.id) &&
            other.startMin < block.endMin &&
            block.startMin < other.endMin,
        ),
      plannedMinutes,
      workedMinutes: blockWorkedMinutes,
      coverage,
      outcome: outcomeForBlock({
        coverage,
        endMin: block.endMin,
        hasOpenSession: openBlockId === block.id,
        isToday,
        isFuture,
        nowMinutes,
        sealed,
      }),
      ...(interrupted ? { interrupted: true } : {}),
      ...(urgentIds.has(block.id) ? { urgent: true } : {}),
    };
  });

  const plannedMinutes = blocks.reduce(
    (total, block) => total + (block.interrupted ? 0 : block.plannedMinutes),
    0,
  );

  return { blocks, plannedMinutes, workedMinutes, markedOff: isDayMarkedOff(db, dayKey) };
}

/**
 * One block with the same derivation the day read uses. The write paths answer
 * with this, so a just-created or just-moved block cannot lose its coverage or
 * fall back to an underived row.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 * @param {string} id
 * @param {Date} [now]
 * @returns {DayBlock | null}
 */
export function readDayBlock(db, dayKey, id, now = new Date()) {
  const { blocks } = readDayProjection(db, dayKey, now);
  return blocks.find((block) => block.id === id) ?? null;
}

/**
 * Read one block from the projection.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @returns {ProjectedBlock | null}
 */
export function findBlock(db, id) {
  const row = db
    .prepare('SELECT id, task_id, idea_id, day, start_min, end_min, title FROM blocks WHERE id = ?')
    .get(id);
  if (!row) return null;
  return toProjectedBlock(/** @type {Record<string, unknown>} */ (row));
}

/**
 * Append block_created and insert the projection row in one transaction.
 * The rules live here, not in the HTTP layer: a caller that skips the server
 * cannot write a block the read path would choke on.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {unknown} input
 * @param {Date} [now]
 * @returns {{ ok: true, block: ProjectedBlock } | { ok: false, error: string, detail: string }}
 */
export function createBlock(db, input, now = new Date()) {
  const validated = validateCreate(input);
  if (!validated.ok) return validated;

  const fields = validated.value;
  const id = randomUUID();
  const at = now.toISOString();
  const block = {
    id,
    taskId: null,
    ideaId: null,
    day: fields.day,
    startMin: fields.startMin,
    endMin: fields.endMin,
    title: fields.title,
  };

  return transact(db, () => {
    // A sealed day is immutable. The check sits beside the write, in the same
    // transaction, so the client cannot create a block the service would then
    // have to pretend it accepted.
    if (isDaySealed(db, block.day)) return sealedDayFailure(block.day);
    if (isDayMarkedOff(db, block.day)) return markedOffDayFailure(block.day);

    appendEvent(db, {
      at,
      day: block.day,
      type: 'block_created',
      payload: {
        blockId: id,
        day: block.day,
        startMin: block.startMin,
        endMin: block.endMin,
        title: block.title,
      },
    });
    db.prepare(
      `INSERT INTO blocks (id, task_id, idea_id, day, start_min, end_min, title)
       VALUES (?, NULL, NULL, ?, ?, ?, ?)`,
    ).run(id, block.day, block.startMin, block.endMin, block.title);

    return { ok: /** @type {true} */ (true), block };
  });
}

/**
 * Update one block. The event types say what kind of change happened:
 * a move keeps the duration and shifts both edges, a resize changes the
 * duration, a rename changes only the title. A patch that changes both the
 * title and the time appends both facts, in the same transaction.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @param {unknown} patch
 * @param {Date} [now]
 * @returns {{ ok: true, block: ProjectedBlock } | { ok: false, error: string, detail: string } | null}
 */
export function updateBlock(db, id, patch, now = new Date()) {
  const current = findBlock(db, id);
  if (!current) return null;

  const validated = validatePatch(current, patch);
  if (!validated.ok) return validated;

  const next = validated.value;
  if (!next.timesChanged && !next.titleChanged) {
    return { ok: true, block: current };
  }

  const at = now.toISOString();
  const startDelta = next.startMin - current.startMin;
  const endDelta = next.endMin - current.endMin;
  const isMove = startDelta !== 0 && endDelta === startDelta;

  return transact(db, () => {
    // No move, resize or rename on a sealed day, whatever the client asked.
    if (isDaySealed(db, current.day)) return sealedDayFailure(current.day);
    if (isDayMarkedOff(db, current.day)) return markedOffDayFailure(current.day);

    if (next.timesChanged) {
      appendEvent(db, {
        at,
        day: current.day,
        type: isMove ? 'block_moved' : 'block_resized',
        payload: {
          blockId: current.id,
          from: { startMin: current.startMin, endMin: current.endMin },
          to: { startMin: next.startMin, endMin: next.endMin },
        },
      });
    }
    if (next.titleChanged) {
      appendEvent(db, {
        at,
        day: current.day,
        type: 'block_renamed',
        payload: {
          blockId: current.id,
          from: current.title,
          to: next.title,
        },
      });
    }
    db.prepare(
      `UPDATE blocks
          SET start_min = ?, end_min = ?, title = ?
        WHERE id = ?`,
    ).run(next.startMin, next.endMin, next.title, current.id);

    const updatedBlock = {
      ...current,
      startMin: next.startMin,
      endMin: next.endMin,
      title: next.title,
    };
    reconcileBacklogForBlock(db, updatedBlock, now);

    return {
      ok: /** @type {true} */ (true),
      block: updatedBlock,
    };
  });
}

/**
 * The snapshot a removal carries: enough of the block to name it in the log
 * after the projection drops it, and to put the same row back on a restore.
 *
 * @param {ProjectedBlock} block
 * @returns {Record<string, unknown>}
 */
function removalSnapshot(block) {
  return {
    blockId: block.id,
    day: block.day,
    title: block.title,
    startMin: block.startMin,
    endMin: block.endMin,
    taskId: block.taskId,
    ideaId: block.ideaId,
  };
}

/**
 * Remove one block. Removal is an event, never a hard delete: `block_removed`
 * is appended (carrying the block's snapshot, so the log can still name it)
 * and the projection row goes in the same transaction. A block whose session
 * is running is refused: the work in progress is a fact the log keeps, and
 * stopping it is the person's separate act.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @param {Date} [now]
 * @returns {{ ok: true, block: ProjectedBlock } | { ok: false, error: string, detail: string, status?: number } | null}
 */
export function removeBlock(db, id, now = new Date()) {
  const current = findBlock(db, id);
  if (!current) return null;

  const at = now.toISOString();
  return transact(db, () => {
    if (isDaySealed(db, current.day)) return sealedDayFailure(current.day);

    const open = db
      .prepare('SELECT block_id FROM sessions WHERE block_id = ? AND stopped_at IS NULL LIMIT 1')
      .get(current.id);
    if (open) {
      return {
        ok: false,
        error: 'block_running',
        detail: 'This block is running. Stop its session before it can be removed.',
        status: 409,
      };
    }

    appendEvent(db, {
      at,
      day: current.day,
      type: 'block_removed',
      payload: removalSnapshot(current),
    });
    db.prepare('DELETE FROM blocks WHERE id = ?').run(current.id);

    return { ok: true, block: current };
  });
}

/**
 * Undo a removal by putting the removed block back. The restore reads the
 * latest `block_removed` for the id and appends `block_restored` with the
 * same snapshot, in one transaction with the projection row. One level is
 * the contract the page offers: a block with no removal waiting, or one
 * already restored, is refused rather than guessed at.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @param {Date} [now]
 * @returns {{ ok: true, block: ProjectedBlock } | { ok: false, error: string, detail: string, status?: number } | null}
 */
export function restoreBlock(db, id, now = new Date()) {
  const current = findBlock(db, id);
  // A restored block sits in the projection already: there is nothing waiting.
  if (current) {
    return {
      ok: false,
      error: 'block_not_removed',
      detail: 'This block is on the day. There is no removal to undo.',
      status: 409,
    };
  }

  const removedRows = db
    .prepare(
      `SELECT day, type, payload FROM events
        WHERE type IN ('block_removed', 'block_restored')
        ORDER BY COALESCE(hlc, at), id`,
    )
    .all();

  /** @type {{ day: string, payload: Record<string, unknown> } | null} */
  let waiting = null;
  for (const row of removedRows) {
    /** @type {Record<string, unknown>} */
    let payload;
    try {
      payload = JSON.parse(String(row.payload));
    } catch {
      continue;
    }
    if (!isRecord(payload) || payload.blockId !== id) continue;
    waiting =
      String(row.type) === 'block_removed'
        ? { day: String(row.day), payload }
        : null;
  }
  if (!waiting) {
    return {
      ok: false,
      error: 'block_not_removed',
      detail: 'No removed block with that id is waiting to be restored.',
      status: 404,
    };
  }

  const range = validateRange(waiting.payload.startMin, waiting.payload.endMin);
  if (!range.ok) return range;
  const title = validateTitle(waiting.payload.title);
  if (!title.ok) return title;
  if (!isDayKey(waiting.day)) {
    return invalid('invalid_day', 'day must be a day key such as 2026-12-04.');
  }
  const taskId =
    typeof waiting.payload.taskId === 'string' ? waiting.payload.taskId : null;
  const ideaId =
    typeof waiting.payload.ideaId === 'string' ? waiting.payload.ideaId : null;
  const block = {
    id,
    taskId,
    ideaId,
    day: waiting.day,
    startMin: range.value.startMin,
    endMin: range.value.endMin,
    title: title.value,
  };

  const at = now.toISOString();
  return transact(db, () => {
    if (isDaySealed(db, block.day)) return sealedDayFailure(block.day);
    if (isDayMarkedOff(db, block.day)) return markedOffDayFailure(block.day);
    appendEvent(db, {
      at,
      day: block.day,
      type: 'block_restored',
      payload: removalSnapshot(block),
    });
    db.prepare(
      `INSERT INTO blocks (id, task_id, idea_id, day, start_min, end_min, title)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(block.id, block.taskId, block.ideaId, block.day, block.startMin, block.endMin, block.title);
    return { ok: true, block };
  });
}

/**
 * Duplicate one block: a fresh `block_created` with a new id and the same
 * day, window and title. Sessions, coverage and outcomes stay behind, the
 * same rule copying a whole plan follows. The copy overlapping the original
 * is the day read's conflict mark to show, never a silent offset.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @param {Date} [now]
 * @returns {{ ok: true, block: ProjectedBlock } | { ok: false, error: string, detail: string, status?: number } | null}
 */
export function duplicateBlock(db, id, now = new Date()) {
  const current = findBlock(db, id);
  if (!current) return null;
  return createBlock(
    db,
    {
      day: current.day,
      startMin: current.startMin,
      endMin: current.endMin,
      title: current.title,
    },
    now,
  );
}

/**
 * Rebuild one day's projection from its events alone. The projection is a
 * cache: emptying it and calling this must produce the same blocks.
 *
 * Only block-level events are replayed and counted; a session event that
 * happens to share the day is kept in the log but is not this function's
 * business. `idea_picked` is counted here because it is the event that put a
 * candidate block on the day; the idea it came from is stored as `idea_id`.
 * The row's day comes from the event row, never from the payload.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {unknown} dayKey
 * @returns {{ ok: true, value: number } | { ok: false, error: string, detail: string }}
 */
export function rebuildDay(db, dayKey) {
  if (!isDayKey(dayKey)) {
    return invalid('invalid_day', 'day must be a day key such as 2026-12-04.');
  }
  const day = /** @type {string} */ (dayKey);

  return transact(db, () => {
    db.prepare('DELETE FROM blocks WHERE day = ?').run(day);

    const events = db
      .prepare(
        `SELECT day, type, payload
           FROM events
          WHERE day = ?
          ORDER BY COALESCE(hlc, at), id`,
      )
      .all(day);

    const insert = db.prepare(
      `INSERT OR REPLACE INTO blocks (id, task_id, idea_id, day, start_min, end_min, title)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const move = db.prepare('UPDATE blocks SET start_min = ?, end_min = ? WHERE id = ?');
    const remove = db.prepare('DELETE FROM blocks WHERE id = ? AND day = ?');
    const rename = db.prepare('UPDATE blocks SET title = ? WHERE id = ?');

    let replayed = 0;

    for (const event of events) {
      const type = String(event.type);
      const eventDay = String(event.day);
      /** @type {Record<string, unknown>} */
      let payload;
      try {
        payload = JSON.parse(String(event.payload));
      } catch {
        // A malformed event cannot be replayed; the rest of the log still can.
        continue;
      }
      if (!isRecord(payload)) continue;

      if (type === 'block_created') {
        const id = payload.blockId;
        const startMin = payload.startMin;
        const endMin = payload.endMin;
        if (typeof id !== 'string' || !isDayKey(eventDay)) continue;

        const range = validateRange(startMin, endMin);
        if (!range.ok) continue;
        const title = validateTitle(payload.title);
        if (!title.ok) continue;

        insert.run(id, null, null, eventDay, range.value.startMin, range.value.endMin, title.value);
        replayed += 1;
        continue;
      }

      // A block created by rescheduling a backlog item. The event row's day is
      // the new block's day, so this day's rebuild restores it. The old block
      // stays on its own day, where its own events still recreate it.
      if (type === 'block_rescheduled') {
        const id = payload.newBlockId;
        if (typeof id !== 'string' || !isDayKey(eventDay)) continue;

        const range = validateRange(payload.startMin, payload.endMin);
        if (!range.ok) continue;
        const title = validateTitle(payload.title);
        if (!title.ok) continue;

        insert.run(id, null, null, eventDay, range.value.startMin, range.value.endMin, title.value);
        replayed += 1;
        continue;
      }

      // A candidate block created by picking an idea. The event row's day is
      // the block's day and the payload's ideaId is the block's idea_id.
      if (type === 'idea_picked') {
        const id = payload.blockId;
        const ideaId = payload.ideaId;
        if (typeof id !== 'string' || typeof ideaId !== 'string') continue;
        if (!isDayKey(eventDay)) continue;

        const range = validateRange(payload.startMin, payload.endMin);
        if (!range.ok) continue;
        const title = validateTitle(payload.title);
        if (!title.ok) continue;

        insert.run(id, null, ideaId, eventDay, range.value.startMin, range.value.endMin, title.value);
        replayed += 1;
        continue;
      }

      const blockId = payload.blockId;
      if (typeof blockId !== 'string') continue;

      if (type === 'block_moved' || type === 'block_resized') {
        const to = payload.to;
        if (!isRecord(to)) continue;
        const range = validateRange(to.startMin, to.endMin);
        if (!range.ok) continue;

        // A cross-day move writes the same fact on each day's log. The event's
        // row day says which side this row is: the day the block left, or the
        // day it arrived on. A day-local move names neither day, so both fall
        // back to the event's own day.
        const fromDay =
          isRecord(payload.from) && isDayKey(payload.from.day)
            ? String(payload.from.day)
            : eventDay;
        const toDay = isDayKey(to.day) ? String(to.day) : eventDay;

        if (toDay !== eventDay) {
          // The block left this day. Remove it only if this day still holds it;
          // a replay after the target day rebuilt first must stay harmless.
          remove.run(blockId, eventDay);
          replayed += 1;
          continue;
        }

        if (fromDay !== eventDay) {
          // The block arrived from another day, and this day never saw its
          // `block_created`; the move carries the title for exactly this case.
          const title = validateTitle(payload.title);
          if (!title.ok) continue;
          insert.run(blockId, null, null, eventDay, range.value.startMin, range.value.endMin, title.value);
          replayed += 1;
          continue;
        }

        move.run(range.value.startMin, range.value.endMin, blockId);
        replayed += 1;
        continue;
      }

      if (type === 'block_removed') {
        remove.run(blockId, eventDay);
        replayed += 1;
        continue;
      }

      if (type === 'block_restored') {
        const range = validateRange(payload.startMin, payload.endMin);
        if (!range.ok) continue;
        const title = validateTitle(payload.title);
        if (!title.ok) continue;
        const taskId = typeof payload.taskId === 'string' ? payload.taskId : null;
        const ideaId = typeof payload.ideaId === 'string' ? payload.ideaId : null;
        insert.run(blockId, taskId, ideaId, eventDay, range.value.startMin, range.value.endMin, title.value);
        replayed += 1;
        continue;
      }

      if (type === 'block_renamed') {
        const title = validateTitle(payload.to);
        if (!title.ok) continue;
        rename.run(title.value, blockId);
        replayed += 1;
      }
    }

    return { ok: true, value: replayed };
  });
}
