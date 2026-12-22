import { randomUUID } from 'node:crypto';
import {
  DAY_MINUTES,
  GRID_MINUTES,
  findBlock,
  interruptedBlockIds,
  readDayProjection,
  validateRange,
  validateTitle,
} from './blocks.mjs';
import { dayOf, isDayKey, minutesSinceDayStart } from './day.mjs';
import { appendEvent, transact } from './events.mjs';
import { isDaySealed, sealedDayFailure } from './seal.mjs';
import { isDayMarkedOff, markedOffDayFailure } from './off-day-state.mjs';

/**
 * The backlog is the one queue for blocks that ended without reaching done.
 * An item carries the cause that put it there — `missed` when its window ended
 * unstarted, `interrupted` when something took over — and an optional note
 * saying why it slipped. The cause is written by the event that recorded the
 * fact; the page never supplies one.
 *
 * Like blocks, `backlog_items` is a projection of the event log (ADR 0001).
 * Every mutation appends exactly one event and updates the projection in the
 * same transaction. The three verbs — reschedule, do late, drop — each write
 * one event and leave the item in the table with the outcome recorded. Nothing
 * is deleted, so an item stays traceable after it leaves the open queue.
 *
 * An item is identified by its own id, not by a block: rescheduling creates a
 * new block and points the item at it, keeping the note. If that block is
 * missed later, the same item re-enters the queue rather than being duplicated.
 */

export const BACKLOG_CAUSES = /** @type {const} */ (['missed', 'interrupted']);
export const BACKLOG_STATUSES = /** @type {const} */ (
  ['open', 'rescheduled', 'done', 'dropped']
);

const CAUSE_SET = new Set(BACKLOG_CAUSES);
const STATUS_SET = new Set(BACKLOG_STATUSES);

/** A short note: why the item is in the queue. */
export const MAX_BACKLOG_NOTE_LENGTH = 200;
/** A drop is a decision, so it needs a reason, and the reason is short. */
export const MAX_DROP_REASON_LENGTH = 200;

/** The event that records an entry, per cause. The type states the fact. */
const EVENT_FOR_CAUSE = {
  missed: 'block_missed',
  interrupted: 'block_interrupted',
};

/** The cause an entry event must state, so a replay never invents a label. */
const CAUSE_FOR_EVENT = {
  block_missed: 'missed',
  block_interrupted: 'interrupted',
};

const ENTRY_EVENTS = new Set(Object.keys(CAUSE_FOR_EVENT));

const SELECT_ITEM = `SELECT id, block_id, cause, note, status, day, start_min, end_min,
                            title, entered_at, updated_at, resolved_at,
                            rescheduled_block_id, rescheduled_day, late, drop_reason
                       FROM backlog_items`;

/**
 * @template T
 * @typedef {{ ok: true, value: T } | { ok: false, error: string, detail: string, status?: number }} Result
 */

/**
 * @typedef {{
 *   id: string,
 *   blockId: string,
 *   cause: 'missed' | 'interrupted',
 *   note: string,
 *   status: 'open' | 'rescheduled' | 'done' | 'dropped',
 *   day: string,
 *   startMin: number,
 *   endMin: number,
 *   title: string,
 *   enteredAt: string,
 *   updatedAt: string,
 *   resolvedAt: string | null,
 *   rescheduledBlockId: string | null,
 *   rescheduledDay: string | null,
 *   late: boolean,
 *   dropReason: string | null,
 * }} BacklogItem
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @param {Record<string, unknown>} value
 * @param {string} key
 * @returns {boolean}
 */
function has(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

/**
 * @param {string} error
 * @param {string} detail
 * @param {number} [status]
 * @returns {{ ok: false, error: string, detail: string, status?: number }}
 */
function invalid(error, detail, status) {
  return status === undefined
    ? { ok: false, error, detail }
    : { ok: false, error, detail, status };
}

/**
 * The cause is a closed set. A caller that names none is refused; the entry
 * paths derive it from the fact, and replay validates it against the event.
 *
 * @param {unknown} value
 * @returns {Result<'missed' | 'interrupted'>}
 */
export function validateCause(value) {
  if (typeof value !== 'string' || !CAUSE_SET.has(value)) {
    return invalid('invalid_cause', 'cause must be missed or interrupted.');
  }
  return { ok: true, value: /** @type {'missed' | 'interrupted'} */ (value) };
}

/**
 * @param {unknown} value
 * @returns {Result<string>}
 */
export function validateNote(value) {
  if (typeof value !== 'string') {
    return invalid('invalid_note', 'note must be a string.');
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_BACKLOG_NOTE_LENGTH) {
    return invalid(
      'invalid_note',
      `A note must be at most ${MAX_BACKLOG_NOTE_LENGTH} characters.`,
    );
  }
  return { ok: true, value: trimmed };
}

/**
 * Dropping needs a reason. A blank reason is a deletion wearing a decision's
 * clothes, which this system does not allow.
 *
 * @param {unknown} value
 * @returns {Result<string>}
 */
export function validateDropReason(value) {
  if (typeof value !== 'string') {
    return invalid('invalid_reason', 'reason must be a string.');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return invalid('invalid_reason', 'Dropping an item needs a reason.');
  }
  if (trimmed.length > MAX_DROP_REASON_LENGTH) {
    return invalid(
      'invalid_reason',
      `A reason must be at most ${MAX_DROP_REASON_LENGTH} characters.`,
    );
  }
  return { ok: true, value: trimmed };
}

/**
 * @param {Record<string, unknown>} row
 * @returns {BacklogItem}
 */
function toItem(row) {
  const cause = String(row.cause);
  const status = String(row.status);
  if (!CAUSE_SET.has(cause)) {
    throw new Error(`Corrupt backlog item ${String(row.id)}: unknown cause "${cause}"`);
  }
  if (!STATUS_SET.has(status)) {
    throw new Error(`Corrupt backlog item ${String(row.id)}: unknown status "${status}"`);
  }

  return {
    id: String(row.id),
    blockId: String(row.block_id),
    cause: /** @type {'missed' | 'interrupted'} */ (cause),
    note: String(row.note),
    status: /** @type {'open' | 'rescheduled' | 'done' | 'dropped'} */ (status),
    day: String(row.day),
    startMin: Number(row.start_min),
    endMin: Number(row.end_min),
    title: String(row.title),
    enteredAt: String(row.entered_at),
    updatedAt: String(row.updated_at),
    resolvedAt:
      row.resolved_at === null || row.resolved_at === undefined
        ? null
        : String(row.resolved_at),
    rescheduledBlockId:
      row.rescheduled_block_id === null || row.rescheduled_block_id === undefined
        ? null
        : String(row.rescheduled_block_id),
    rescheduledDay:
      row.rescheduled_day === null || row.rescheduled_day === undefined
        ? null
        : String(row.rescheduled_day),
    late: Number(row.late) === 1,
    dropReason:
      row.drop_reason === null || row.drop_reason === undefined
        ? null
        : String(row.drop_reason),
  };
}

/**
 * Whole days an item has waited. A future timestamp reads 0 rather than a
 * negative age.
 *
 * @param {string} enteredAt
 * @param {Date} [now]
 * @returns {number}
 */
export function ageDays(enteredAt, now = new Date()) {
  const started = Date.parse(enteredAt);
  if (!Number.isFinite(started)) return 0;
  return Math.max(0, Math.floor((now.getTime() - started) / 86_400_000));
}

/**
 * Every item, open first and oldest first. Resolved items follow, oldest first
 * too, so the order is stable enough to compare a rebuilt projection against.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {BacklogItem[]}
 */
export function readBacklog(db) {
  const rows = db
    .prepare(
      `${SELECT_ITEM}
        ORDER BY (status = 'open') DESC, entered_at ASC, id ASC`,
    )
    .all();

  return rows.map((row) => toItem(/** @type {Record<string, unknown>} */ (row)));
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @returns {BacklogItem | null}
 */
export function findBacklogItem(db, id) {
  const row = db.prepare(`${SELECT_ITEM} WHERE id = ?`).get(id);
  if (!row) return null;
  return toItem(/** @type {Record<string, unknown>} */ (row));
}

/**
 * The item that tracks one block, if any. A block never enters the queue twice,
 * so this is at most one row.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} blockId
 * @returns {BacklogItem | null}
 */
export function findBacklogItemByBlock(db, blockId) {
  const row = db.prepare(`${SELECT_ITEM} WHERE block_id = ?`).get(blockId);
  if (!row) return null;
  return toItem(/** @type {Record<string, unknown>} */ (row));
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} blockId
 * @returns {BacklogItem | null}
 */
function findItemByRescheduledBlock(db, blockId) {
  const row = db
    .prepare(`${SELECT_ITEM} WHERE rescheduled_block_id = ?`)
    .get(blockId);
  if (!row) return null;
  return toItem(/** @type {Record<string, unknown>} */ (row));
}

/**
 * True when the log already records a backlog entry or a reschedule for this
 * block. An item originally entered for a missed block may later be rescheduled
 * and reopened against a newer block, which moves its `block_id` away from the
 * original one; the original block is still claimed by the same history and
 * must not produce a second item on a later sweep.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} blockId
 * @returns {boolean}
 */
function hasTrackedOrSupersededBlockEvent(db, blockId) {
  const rows = db
    .prepare(
      `SELECT type, payload
         FROM events
        WHERE type IN ('block_missed', 'block_interrupted', 'block_rescheduled')`,
    )
    .all();

  for (const row of rows) {
    const type = String(row.type);
    if (!ENTRY_EVENTS.has(type) && type !== 'block_rescheduled') continue;
    let payload;
    try {
      payload = JSON.parse(String(row.payload));
    } catch {
      // A malformed event cannot claim a block; the rest of the log still can.
      continue;
    }
    if (!isRecord(payload)) continue;
    if (payload.blockId === blockId) return true;
  }
  return false;
}

/**
 * What the panel reads: the items, the open count and the age of the oldest
 * open item. `null` age means the queue is empty, which is not zero days.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Date} [now]
 * @returns {{
 *   items: BacklogItem[],
 *   openCount: number,
 *   oldestOpenAgeDays: number | null,
 *   generatedAt: string,
 * }}
 */
export function readBacklogPayload(db, now = new Date()) {
  const items = readBacklog(db);
  const open = items.filter((item) => item.status === 'open');
  const oldest = open[0] ?? null;

  return {
    items,
    openCount: open.length,
    oldestOpenAgeDays: oldest ? ageDays(oldest.enteredAt, now) : null,
    generatedAt: now.toISOString(),
  };
}

/**
 * The first free slot of `durationMinutes` on the fifteen-minute grid, at or
 * after `fromMin`. A duration that does not fit returns null; the day is full.
 *
 * @param {ReadonlyArray<{ startMin: number, endMin: number }>} blocks
 * @param {number} durationMinutes
 * @param {number} [fromMin]
 * @returns {number | null}
 */
export function firstFreeSlot(blocks, durationMinutes, fromMin = 0) {
  if (!Number.isFinite(durationMinutes) || durationMinutes <= 0) return null;
  const ordered = [...blocks].sort((a, b) => a.startMin - b.startMin);
  const latest = DAY_MINUTES - durationMinutes;
  const first = Math.ceil(Math.max(0, fromMin) / GRID_MINUTES) * GRID_MINUTES;

  for (let start = first; start <= latest; start += GRID_MINUTES) {
    const end = start + durationMinutes;
    const overlaps = ordered.some(
      (block) => block.startMin < end && start < block.endMin,
    );
    if (!overlaps) return start;
  }
  return null;
}

/**
 * The database refusing a second item for one block. The unique index is the
 * last word on "nothing enters the backlog twice"; a violation answers like the
 * check does, not like a crash.
 *
 * @param {unknown} error
 * @returns {boolean}
 */
function isDuplicateItem(error) {
  if (!(error instanceof Error)) return false;
  return /UNIQUE constraint failed.*backlog_items/.test(error.message);
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   id: string,
 *   blockId: string,
 *   cause: 'missed' | 'interrupted',
 *   note: string,
 *   status: 'open' | 'rescheduled' | 'done' | 'dropped',
 *   day: string,
 *   startMin: number,
 *   endMin: number,
 *   title: string,
 *   enteredAt: string,
 *   updatedAt: string,
 *   resolvedAt?: string | null,
 *   rescheduledBlockId?: string | null,
 *   rescheduledDay?: string | null,
 *   late?: boolean,
 *   dropReason?: string | null,
 * }} item
 */
function insertItemRow(db, item) {
  db.prepare(
    `INSERT INTO backlog_items
       (id, block_id, cause, note, status, day, start_min, end_min, title,
        entered_at, updated_at, resolved_at, rescheduled_block_id,
        rescheduled_day, late, drop_reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    item.id,
    item.blockId,
    item.cause,
    item.note,
    item.status,
    item.day,
    item.startMin,
    item.endMin,
    item.title,
    item.enteredAt,
    item.updatedAt,
    item.resolvedAt ?? null,
    item.rescheduledBlockId ?? null,
    item.rescheduledDay ?? null,
    item.late ? 1 : 0,
    item.dropReason ?? null,
  );
}

/**
 * Record a block's entry into the queue inside the caller's transaction. This
 * is the write, not the rule: `addBacklogItem` validates the input, and the
 * interruption path calls it after deciding that the block must enter, so the
 * stop, the entry and the urgent start can land in one transaction.
 *
 * The event type follows the cause, so a replay never has to guess a label. A
 * block that is already tracked is refused; a block an item was rescheduled to
 * reopens that same item, keeping its note.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   block: import('./blocks.mjs').ProjectedBlock,
 *   cause: 'missed' | 'interrupted',
 *   note?: string,
 *   at: string,
 * }} entry
 * @returns {
 *   { ok: true, item: BacklogItem, reopened: boolean }
 *   | { ok: false, error: string, detail: string, status?: number }
 * }
 */
export function enterBacklogInTransaction(db, entry) {
  const { block, cause, at } = entry;
  const note = entry.note ?? '';
  const type = EVENT_FOR_CAUSE[cause];
  const blockId = block.id;

  const tracked = findBacklogItemByBlock(db, blockId);
  if (
    tracked &&
    !(tracked.status === 'rescheduled' && tracked.rescheduledBlockId === blockId)
  ) {
    return invalid(
      'already_in_backlog',
      'That block is already in the backlog.',
      409,
    );
  }

  // A block this item was rescheduled to: the item re-enters the queue
  // with its note intact, rather than becoming a second item for one task.
  const lineage = findItemByRescheduledBlock(db, blockId);
  if (lineage) {
    if (lineage.status !== 'rescheduled') {
      return invalid(
        'already_in_backlog',
        'That block is already tracked by a backlog item.',
        409,
      );
    }

    appendEvent(db, {
      at,
      day: block.day,
      type,
      payload: {
        backlogId: lineage.id,
        blockId,
        cause,
        day: block.day,
        startMin: block.startMin,
        endMin: block.endMin,
        title: block.title,
      },
    });
    db.prepare(
      `UPDATE backlog_items
          SET block_id = ?, cause = ?, day = ?, start_min = ?, end_min = ?,
              title = ?, status = 'open', entered_at = ?, updated_at = ?,
              resolved_at = NULL, rescheduled_block_id = NULL,
              rescheduled_day = NULL, late = 0, drop_reason = NULL
        WHERE id = ?`,
    ).run(
      blockId,
      cause,
      block.day,
      block.startMin,
      block.endMin,
      block.title,
      at,
      at,
      lineage.id,
    );

    const item = findBacklogItem(db, lineage.id);
    if (!item) {
      throw new Error('The backlog item was written but cannot be read.');
    }
    return { ok: /** @type {true} */ (true), item, reopened: true };
  }

  if (hasTrackedOrSupersededBlockEvent(db, blockId)) {
    return invalid(
      'already_in_backlog',
      'That block is already tracked by a backlog item.',
      409,
    );
  }

  const id = randomUUID();
  appendEvent(db, {
    at,
    day: block.day,
    type,
    payload: {
      backlogId: id,
      blockId,
      cause,
      day: block.day,
      startMin: block.startMin,
      endMin: block.endMin,
      title: block.title,
    },
  });
  insertItemRow(db, {
    id,
    blockId,
    cause,
    note,
    status: 'open',
    day: block.day,
    startMin: block.startMin,
    endMin: block.endMin,
    title: block.title,
    enteredAt: at,
    updatedAt: at,
  });

  const item = findBacklogItem(db, id);
  if (!item) {
    throw new Error('The backlog item was written but cannot be read.');
  }
  return { ok: /** @type {true} */ (true), item, reopened: false };
}

/**
 * True when a block's end is still ahead of `now`. Matches `outcomeForBlock` so
 * a missed block edited into the future leaves the open queue at once.
 *
 * @param {string} dayKey
 * @param {number} endMin
 * @param {Date} now
 * @returns {boolean}
 */
function isFutureWindow(dayKey, endMin, now) {
  const todayKey = dayOf(now);
  if (dayKey > todayKey) return true;
  if (dayKey < todayKey) return false;
  return endMin > minutesSinceDayStart(now);
}

/**
 * True when a backlog row still tracks live edits to `blockId`: either open,
 * or auto-resolved into `rescheduled` pointing at that same block.
 *
 * @param {unknown} status
 * @param {unknown} rescheduledBlockId
 * @param {string} blockId
 * @returns {boolean}
 */
function tracksSelfBlock(status, rescheduledBlockId, blockId) {
  return (
    status === 'open' ||
    (status === 'rescheduled' && rescheduledBlockId === blockId)
  );
}

/**
 * Reconcile a block's single backlog item when the block is edited (renamed,
 * resized or moved), inside the caller's transaction. Keeps the one-item-per-
 * block invariant intact: never creates a duplicate or leaves an old title
 * behind, and resolves a `missed` open item when its window moves into the
 * future (the same item reopens if that future window is later missed).
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {import('./blocks.mjs').ProjectedBlock} block
 * @param {Date} [now]
 */
export function reconcileBacklogForBlock(db, block, now = new Date()) {
  const tracked = findBacklogItemByBlock(db, block.id);
  if (!tracked) return;

  if (!tracksSelfBlock(tracked.status, tracked.rescheduledBlockId, block.id)) return;

  const at = now.toISOString();
  if (
    tracked.status === 'open' &&
    tracked.cause === 'missed' &&
    isFutureWindow(block.day, block.endMin, now)
  ) {
    db.prepare(
      `UPDATE backlog_items
          SET day = ?, start_min = ?, end_min = ?, title = ?,
              status = 'rescheduled', rescheduled_block_id = ?,
              rescheduled_day = ?, resolved_at = ?, updated_at = ?
        WHERE id = ?`,
    ).run(
      block.day,
      block.startMin,
      block.endMin,
      block.title,
      block.id,
      block.day,
      at,
      at,
      tracked.id,
    );
    return;
  }

  db.prepare(
    `UPDATE backlog_items
        SET day = ?, start_min = ?, end_min = ?, title = ?, updated_at = ?
      WHERE id = ?`,
  ).run(block.day, block.startMin, block.endMin, block.title, at, tracked.id);
}

/**
 * Drop an open item inside the caller's transaction. Dropping is a recorded
 * decision, never a delete: the row stays with its status and reason.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {BacklogItem} item
 * @param {string} reason
 * @param {string} at
 * @param {string} eventDay the day the drop instant maps to
 * @returns {BacklogItem}
 */
export function dropBacklogInTransaction(db, item, reason, at, eventDay) {
  appendEvent(db, {
    at,
    day: eventDay,
    type: 'block_dropped',
    payload: { backlogId: item.id, blockId: item.blockId, reason },
  });
  db.prepare(
    `UPDATE backlog_items
        SET status = 'dropped', drop_reason = ?, resolved_at = ?, updated_at = ?
      WHERE id = ?`,
  ).run(reason, at, at, item.id);

  const written = findBacklogItem(db, item.id);
  if (!written) {
    throw new Error('The backlog item was dropped but cannot be read.');
  }
  return written;
}

/**
 * Put a block in the backlog for a stated cause. The cause is validated here,
 * not by the page, and the event type follows it. A block already tracked by an
 * open item is refused; a block that an item was rescheduled to reopens that
 * same item, keeping its note.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {unknown} input
 * @param {Date} [now]
 * @returns {
 *   { ok: true, item: BacklogItem, reopened: boolean }
 *   | { ok: false, error: string, detail: string, status?: number }
 * }
 */
export function addBacklogItem(db, input, now = new Date()) {
  if (!isRecord(input)) {
    return invalid('invalid_body', 'Expected a JSON object.');
  }

  const cause = validateCause(input.cause);
  if (!cause.ok) return cause;

  const blockId = input.blockId;
  if (typeof blockId !== 'string' || blockId.length === 0) {
    return invalid('invalid_block', 'blockId must be a non-empty string.');
  }

  const note = has(input, 'note') ? validateNote(input.note) : { ok: true, value: '' };
  if (!note.ok) return note;

  const block = findBlock(db, blockId);
  if (!block) {
    return invalid('not_found', 'No block with that id.', 404);
  }

  const at = now.toISOString();

  try {
    return transact(db, () =>
      enterBacklogInTransaction(
        db,
        { block, cause: cause.value, note: note.value, at },
        now,
      ),
    );
  } catch (error) {
    if (isDuplicateItem(error)) {
      return invalid(
        'already_in_backlog',
        'That block is already in the backlog.',
        409,
      );
    }
    throw error;
  }
}

/**
 * The missed entry path: every block on `dayKey` whose window has ended, that
 * was never started, and that has not reached done enters the backlog with the
 * cause `missed`. Running the sweep twice enters nothing new.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {unknown} dayKey
 * @param {Date} [now]
 * @returns {
 *   { ok: true, entered: number, existing: number }
 *   | { ok: false, error: string, detail: string, status?: number }
 * }
 */
export function sweepMissedBacklog(db, dayKey, now = new Date()) {
  if (!isDayKey(dayKey)) {
    return invalid('invalid_day', 'day must be a day key such as 2026-12-04.');
  }

  // A day that has not begun has no ended window. The outcome rule cannot tell
  // a future day from a past one, so the sweep says it here.
  if (dayKey > dayOf(now)) {
    return { ok: true, entered: 0, existing: 0 };
  }

  const { blocks } = readDayProjection(db, dayKey, now);
  const sessionCount = db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE block_id = ?');

  let entered = 0;
  let existing = 0;

  for (const block of blocks) {
    // `missed` already means the window has ended with no coverage and no open
    // session. An unstarted block is the exact case this sweep owns; a block
    // that was started and produced nothing is not silently called missed here.
    if (block.outcome !== 'missed') continue;

    const row = sessionCount.get(block.id);
    const started = Number(row?.n ?? 0) > 0;
    if (started) continue;

    const result = addBacklogItem(db, { blockId: block.id, cause: 'missed' }, now);
    if (result.ok) {
      entered += 1;
      continue;
    }
    if (result.error === 'already_in_backlog') {
      existing += 1;
      continue;
    }
    return result;
  }

  return { ok: true, entered, existing };
}

/**
 * The interrupted entry path. Ticket 08 decides what happens to the displaced
 * session; this records that the block entered the backlog because something
 * took over, and refuses a second entry for the same block.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} blockId
 * @param {Date} [now]
 * @returns {
 *   { ok: true, item: BacklogItem, reopened: boolean }
 *   | { ok: false, error: string, detail: string, status?: number }
 * }
 */
export function enterInterruptedBlock(db, blockId, now = new Date()) {
  return addBacklogItem(db, { blockId, cause: 'interrupted' }, now);
}

/**
 * Write the item's short note. The note is why it is there, and it survives a
 * reschedule: the item row keeps it and a later re-entry reopens the same row.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @param {unknown} input
 * @param {Date} [now]
 * @returns {
 *   { ok: true, item: BacklogItem }
 *   | { ok: false, error: string, detail: string, status?: number }
 *   | null
 * }
 */
export function writeBacklogNote(db, id, input, now = new Date()) {
  const current = findBacklogItem(db, id);
  if (!current) return null;

  if (!isRecord(input) || !has(input, 'note')) {
    return invalid('invalid_patch', 'Send note.');
  }
  const note = validateNote(input.note);
  if (!note.ok) return note;

  // An unchanged value is not a mutation; rewriting it would put a fact in the
  // log that did not happen.
  if (note.value === current.note) {
    return { ok: true, item: current };
  }

  const at = now.toISOString();
  transact(db, () => {
    appendEvent(db, {
      at,
      day: dayOf(now),
      type: 'backlog_note_written',
      payload: {
        backlogId: current.id,
        blockId: current.blockId,
        from: current.note,
        to: note.value,
      },
    });
    db.prepare('UPDATE backlog_items SET note = ?, updated_at = ? WHERE id = ?').run(
      note.value,
      at,
      current.id,
    );
  });

  const item = findBacklogItem(db, id);
  if (!item) {
    return invalid('not_found', 'The item was written but cannot be read.', 404);
  }
  return { ok: true, item };
}

/**
 * Reschedule an open item onto a chosen day. The write is one transaction that
 * appends `block_created` (the block the day projection replays) and
 * `block_rescheduled` (the item leaving the open queue and the link from the
 * old block to the new one). One commit, so a schedule can never leave a block
 * whose item is still open. The item leaves the open queue but keeps its note
 * and its record.
 *
 * A sealed day refuses through the same `sealedDayFailure` the day's own write
 * paths use, so the page reads one sentence whichever door it knocked on.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @param {unknown} input
 * @param {Date} [now]
 * @returns {
 *   { ok: true, item: BacklogItem, block: import('./blocks.mjs').ProjectedBlock }
 *   | { ok: false, error: string, detail: string, status?: number }
 *   | null
 * }
 */
export function rescheduleBacklogItem(db, id, input, now = new Date()) {
  const item = findBacklogItem(db, id);
  if (!item) return null;

  if (item.status !== 'open') {
    return invalid(
      'item_resolved',
      `That item is already ${item.status}; only an open item can be rescheduled.`,
      409,
    );
  }

  if (!isRecord(input)) {
    return invalid('invalid_body', 'Expected a JSON object.');
  }
  if (!isDayKey(input.day)) {
    return invalid('invalid_day', 'day must be a day key such as 2026-12-04.');
  }
  const day = /** @type {string} */ (input.day);

  // A reschedule creates a block on the day, so it obeys the seal exactly as
  // `createBlock` does. Check before looking for a slot: the reason is the
  // seal, not "no room".
  if (isDaySealed(db, day)) return sealedDayFailure(day);
  if (isDayMarkedOff(db, day)) return markedOffDayFailure(day);

  const duration = Math.max(0, item.endMin - item.startMin);
  if (duration < GRID_MINUTES) {
    return invalid('invalid_range', 'That item has no usable block length.');
  }

  /** @type {number | null} */
  let startMin = null;
  if (has(input, 'startMin')) {
    const requested = input.startMin;
    if (typeof requested !== 'number' || !Number.isInteger(requested)) {
      return invalid('invalid_range', 'startMin must be a whole number.');
    }
    const range = validateRange(requested, requested + duration);
    if (!range.ok) return range;
    startMin = range.value.startMin;
  }

  const interruptedIds = interruptedBlockIds(db, day);
  const existing = db
    .prepare('SELECT id, start_min, end_min FROM blocks WHERE day = ?')
    .all(day)
    .filter((row) => !interruptedIds.has(String(row.id)))
    .map((row) => ({ startMin: Number(row.start_min), endMin: Number(row.end_min) }));

  if (startMin === null) {
    const fromMin = day === dayOf(now) ? minutesSinceDayStart(now) : 0;
    startMin = firstFreeSlot(existing, duration, fromMin);
    if (startMin === null) {
      return invalid(
        'no_slot',
        `No free ${duration}-minute slot is left on ${day}. Pick another day.`,
        409,
      );
    }
  }

  const range = validateRange(startMin, startMin + duration);
  if (!range.ok) return range;

  const newBlockId = randomUUID();
  const at = now.toISOString();

  transact(db, () => {
    // One action, one transaction, two facts: the block is created, and the
    // item leaves the open queue. `block_created` is what `rebuildDay` replays
    // into the day's plan — scheduling really creates a block — and
    // `block_rescheduled` is what resolves the item and keeps the link between
    // the old block and the new one. Both rows reach the journal in one
    // commit, so a page can never show a block whose item is still open.
    appendEvent(db, {
      at,
      day,
      type: 'block_created',
      payload: {
        blockId: newBlockId,
        day,
        startMin: range.value.startMin,
        endMin: range.value.endMin,
        title: item.title,
      },
    });
    appendEvent(db, {
      at,
      // The event row's day is the new block's day, which is what makes the
      // day projection able to rebuild it (ADR 0001).
      day,
      type: 'block_rescheduled',
      payload: {
        backlogId: item.id,
        blockId: item.blockId,
        newBlockId,
        cause: item.cause,
        day,
        startMin: range.value.startMin,
        endMin: range.value.endMin,
        title: item.title,
      },
    });
    db.prepare(
      `INSERT INTO blocks (id, task_id, idea_id, day, start_min, end_min, title)
       VALUES (?, NULL, NULL, ?, ?, ?, ?)`,
    ).run(
      newBlockId,
      day,
      range.value.startMin,
      range.value.endMin,
      item.title,
    );
    db.prepare(
      `UPDATE backlog_items
          SET status = 'rescheduled', rescheduled_block_id = ?,
              rescheduled_day = ?, resolved_at = ?, updated_at = ?
        WHERE id = ?`,
    ).run(newBlockId, day, at, at, item.id);
  });

  const written = findBacklogItem(db, id);
  const block = findBlock(db, newBlockId);
  if (!written || !block) {
    return invalid('not_found', 'The item was written but cannot be read.', 404);
  }
  return { ok: true, item: written, block };
}

/**
 * Do the item late: the work is complete even though its block was missed, and
 * the item records `late`. Coverage is not rewritten — it is derived from what
 * actually happened, and claiming minutes nobody worked would be a lie.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @param {Date} [now]
 * @returns {
 *   { ok: true, item: BacklogItem }
 *   | { ok: false, error: string, detail: string, status?: number }
 *   | null
 * }
 */
export function completeBacklogItemLate(db, id, now = new Date()) {
  const item = findBacklogItem(db, id);
  if (!item) return null;

  if (item.status !== 'open') {
    return invalid(
      'item_resolved',
      `That item is already ${item.status}; only an open item can be done.`,
      409,
    );
  }

  const at = now.toISOString();
  transact(db, () => {
    appendEvent(db, {
      at,
      day: dayOf(now),
      type: 'block_completed',
      payload: { backlogId: item.id, blockId: item.blockId, late: true },
    });
    db.prepare(
      `UPDATE backlog_items
          SET status = 'done', late = 1, resolved_at = ?, updated_at = ?
        WHERE id = ?`,
    ).run(at, at, item.id);
  });

  const written = findBacklogItem(db, id);
  if (!written) {
    return invalid('not_found', 'The item was written but cannot be read.', 404);
  }
  return { ok: true, item: written };
}

/**
 * Drop an item with a reason. Dropping is a recorded decision, never a delete:
 * the row stays with its status and reason, and the log keeps the fact.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @param {unknown} input
 * @param {Date} [now]
 * @returns {
 *   { ok: true, item: BacklogItem }
 *   | { ok: false, error: string, detail: string, status?: number }
 *   | null
 * }
 */
export function dropBacklogItem(db, id, input, now = new Date()) {
  const item = findBacklogItem(db, id);
  if (!item) return null;

  if (item.status !== 'open') {
    return invalid(
      'item_resolved',
      `That item is already ${item.status}; only an open item can be dropped.`,
      409,
    );
  }

  if (!isRecord(input)) {
    return invalid('invalid_body', 'Expected a JSON object.');
  }
  const reason = validateDropReason(input.reason);
  if (!reason.ok) return reason;

  const at = now.toISOString();
  transact(db, () => dropBacklogInTransaction(db, item, reason.value, at, dayOf(now)));

  const written = findBacklogItem(db, id);
  if (!written) {
    return invalid('not_found', 'The item was written but cannot be read.', 404);
  }
  return { ok: true, item: written };
}

/**
 * Rebuild the whole backlog projection from the log. The projection is a cache
 * (ADR 0001): emptying it and replaying must restore every item — open,
 * rescheduled, done late and dropped — including notes, reasons and links.
 *
 * An entry event must state its cause, and that cause must match the event
 * type. A `block_missed` without a cause cannot be replayed, because guessing
 * one would be the UI inventing a label the record never stated.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {{ ok: true, value: number }}
 */
export function rebuildBacklog(db) {
  return transact(db, () => {
    db.prepare('DELETE FROM backlog_items').run();

    const events = db
      .prepare(
        `SELECT at, day, type, payload
           FROM events
          WHERE type IN (
            'block_missed',
            'block_interrupted',
            'backlog_note_written',
            'block_rescheduled',
            'block_completed',
            'block_dropped',
            'block_moved',
            'block_resized',
            'block_renamed'
          )
          ORDER BY COALESCE(hlc, at), id`,
      )
      .all();

    const findById = db.prepare('SELECT id, status FROM backlog_items WHERE id = ?');
    const findByBlock = db.prepare(
      'SELECT id, status, cause, rescheduled_block_id FROM backlog_items WHERE block_id = ?',
    );
    const findByRescheduledBlock = db.prepare(
      'SELECT id FROM backlog_items WHERE rescheduled_block_id = ?',
    );
    const insert = db.prepare(
      `INSERT INTO backlog_items
         (id, block_id, cause, note, status, day, start_min, end_min, title,
          entered_at, updated_at, resolved_at, rescheduled_block_id,
          rescheduled_day, late, drop_reason)
       VALUES (?, ?, ?, '', 'open', ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 0, NULL)`,
    );
    const reopen = db.prepare(
      `UPDATE backlog_items
          SET block_id = ?, cause = ?, day = ?, start_min = ?, end_min = ?,
              title = ?, status = 'open', entered_at = ?, updated_at = ?,
              resolved_at = NULL, rescheduled_block_id = NULL,
              rescheduled_day = NULL, late = 0, drop_reason = NULL
        WHERE id = ?`,
    );
    const setNote = db.prepare(
      'UPDATE backlog_items SET note = ?, updated_at = ? WHERE id = ?',
    );
    const setRescheduled = db.prepare(
      `UPDATE backlog_items
          SET status = 'rescheduled', rescheduled_block_id = ?, rescheduled_day = ?,
              resolved_at = ?, updated_at = ?
        WHERE id = ?`,
    );
    const setDone = db.prepare(
      `UPDATE backlog_items
          SET status = 'done', late = 1, resolved_at = ?, updated_at = ?
        WHERE id = ?`,
    );
    const setDropped = db.prepare(
      `UPDATE backlog_items
          SET status = 'dropped', drop_reason = ?, resolved_at = ?, updated_at = ?
        WHERE id = ?`,
    );
    const updateBlockTitle = db.prepare(
      'UPDATE backlog_items SET title = ?, updated_at = ? WHERE id = ?',
    );
    const updateBlockWindow = db.prepare(
      'UPDATE backlog_items SET day = ?, start_min = ?, end_min = ?, updated_at = ? WHERE id = ?',
    );
    const resolveSelfRescheduled = db.prepare(
      `UPDATE backlog_items
          SET day = ?, start_min = ?, end_min = ?,
              status = 'rescheduled', rescheduled_block_id = ?,
              rescheduled_day = ?, resolved_at = ?, updated_at = ?
        WHERE id = ?`,
    );

    let replayed = 0;
    const claimedBlocks = new Set();
    /** @type {Map<string, string>} */
    const aliasBacklogId = new Map();
    const resolveBacklogId = (rawId) => aliasBacklogId.get(rawId) ?? rawId;

    for (const event of events) {
      const at = String(event.at);
      const type = String(event.type);

      /** @type {Record<string, unknown>} */
      let payload;
      try {
        payload = JSON.parse(String(event.payload));
      } catch {
        // A malformed event cannot be replayed; the rest of the log still can.
        continue;
      }
      if (!isRecord(payload)) continue;

      if (type === 'block_renamed') {
        const blockId = payload.blockId;
        if (typeof blockId !== 'string') continue;
        const title = validateTitle(payload.to);
        if (!title.ok) continue;
        const tracked = findByBlock.get(blockId);
        if (!tracked) continue;
        if (!tracksSelfBlock(String(tracked.status), tracked.rescheduled_block_id, blockId)) {
          continue;
        }
        const result = updateBlockTitle.run(title.value, at, String(tracked.id));
        if (Number(result.changes) > 0) replayed += 1;
        continue;
      }

      if (type === 'block_moved' || type === 'block_resized') {
        const blockId = payload.blockId;
        if (typeof blockId !== 'string') continue;
        const to = payload.to;
        if (!isRecord(to)) continue;
        const range = validateRange(to.startMin, to.endMin);
        if (!range.ok) continue;
        const toDay = isDayKey(to.day) ? String(to.day) : String(event.day);
        if (!isDayKey(toDay)) continue;
        const tracked = findByBlock.get(blockId);
        if (!tracked) continue;
        if (!tracksSelfBlock(String(tracked.status), tracked.rescheduled_block_id, blockId)) {
          continue;
        }

        const eventMs = Date.parse(at);
        const resolveForward =
          String(tracked.status) === 'open' &&
          String(tracked.cause) === 'missed' &&
          Number.isFinite(eventMs) &&
          isFutureWindow(toDay, range.value.endMin, new Date(eventMs));
        const result = resolveForward
          ? resolveSelfRescheduled.run(
              toDay,
              range.value.startMin,
              range.value.endMin,
              blockId,
              toDay,
              at,
              at,
              String(tracked.id),
            )
          : updateBlockWindow.run(
              toDay,
              range.value.startMin,
              range.value.endMin,
              at,
              String(tracked.id),
            );
        if (Number(result.changes) > 0) replayed += 1;
        continue;
      }

      const rawBacklogId = payload.backlogId;
      if (typeof rawBacklogId !== 'string') continue;
      const backlogId = resolveBacklogId(rawBacklogId);

      if (ENTRY_EVENTS.has(type)) {
        const expectedCause = CAUSE_FOR_EVENT[type];
        if (payload.cause !== expectedCause) continue;

        const blockId = payload.blockId;
        if (typeof blockId !== 'string') continue;

        if (!isDayKey(payload.day)) continue;
        const range = validateRange(payload.startMin, payload.endMin);
        if (!range.ok) continue;
        const title = validateTitle(payload.title);
        if (!title.ok) continue;

        const existing = findById.get(rawBacklogId);
        if (existing) {
          // One block belongs to one item. A log that would break that rule is
          // not replayed into a broken projection; the event is skipped.
          const clash = findByBlock.get(blockId);
          if (clash && String(clash.id) !== rawBacklogId) {
            aliasBacklogId.set(rawBacklogId, String(clash.id));
            continue;
          }

          reopen.run(
            blockId,
            expectedCause,
            /** @type {string} */ (payload.day),
            range.value.startMin,
            range.value.endMin,
            title.value,
            at,
            at,
            rawBacklogId,
          );
          claimedBlocks.add(blockId);
          replayed += 1;
          continue;
        }

        // Two items claiming one block would break the one-row rule; the first
        // writer by (hlc/at, id) wins and later references alias to it so
        // concurrent offline resolutions are never orphaned or rejected.
        const existingByBlock = findByBlock.get(blockId);
        if (existingByBlock) {
          aliasBacklogId.set(rawBacklogId, String(existingByBlock.id));
          continue;
        }
        if (claimedBlocks.has(blockId)) continue;

        insert.run(
          rawBacklogId,
          blockId,
          expectedCause,
          /** @type {string} */ (payload.day),
          range.value.startMin,
          range.value.endMin,
          title.value,
          at,
          at,
        );
        claimedBlocks.add(blockId);
        replayed += 1;
        continue;
      }

      if (type === 'backlog_note_written') {
        const note = validateNote(payload.to);
        if (!note.ok) continue;
        const result = setNote.run(note.value, at, backlogId);
        if (Number(result.changes) > 0) replayed += 1;
        continue;
      }

      if (type === 'block_rescheduled') {
        const newBlockId = payload.newBlockId;
        if (typeof newBlockId !== 'string') continue;
        if (!isDayKey(payload.day)) continue;
        const range = validateRange(payload.startMin, payload.endMin);
        if (!range.ok) continue;
        if (typeof payload.blockId === 'string') claimedBlocks.add(payload.blockId);

        const claim = findByRescheduledBlock.get(newBlockId);
        if (claim && String(claim.id) !== backlogId) continue;

        const result = setRescheduled.run(
          newBlockId,
          /** @type {string} */ (payload.day),
          at,
          at,
          backlogId,
        );
        if (Number(result.changes) > 0) replayed += 1;
        continue;
      }

      if (type === 'block_completed') {
        // Do-late is the only completion this system records for an item.
        if (payload.late !== true) continue;
        const result = setDone.run(at, at, backlogId);
        if (Number(result.changes) > 0) replayed += 1;
        continue;
      }

      if (type === 'block_dropped') {
        const reason = validateDropReason(payload.reason);
        if (!reason.ok) continue;
        const result = setDropped.run(reason.value, at, at, backlogId);
        if (Number(result.changes) > 0) replayed += 1;
      }
    }

    return { ok: /** @type {true} */ (true), value: replayed };
  });
}
