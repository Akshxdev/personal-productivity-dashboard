import { randomUUID } from 'node:crypto';
import { reconcileBacklogForBlock } from './backlog.mjs';
import { isDayKey, weekDays } from './day.mjs';
import {
  findBlock,
  readDayBlock,
  readDayProjection,
  validateRange,
  validateTitle,
} from './blocks.mjs';
import { appendEvent, transact } from './events.mjs';
import { isDaySealed, sealedDayFailure } from './seal.mjs';
import { isDayMarkedOff, markedOffDayFailure } from './off-day-state.mjs';

/**
 * The week board is a read over seven day projections, never a second store.
 * A column is a day key from `day.mjs`, so the week inherits the midnight
 * boundary and the day read's derived coverage, outcome and minutes. There is
 * no `weeks` table and no stored total: the twin bar is recomputed from the
 * same blocks and sessions the day view draws.
 *
 * The two week writes are also day writes in disguise: a cross-day move shifts
 * one block's day and appends `block_moved`, and copying a plan appends one
 * `block_created` per copy. Neither copies sessions, coverage or outcomes, and
 * both obey the target day's seal.
 */

/**
 * @template T
 * @typedef {{ ok: true, value: T } | { ok: false, error: string, detail: string, status?: number }} Result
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
 * Read one week. `dayKey` may be any day in it; the answer is always Monday to
 * Sunday of the week that contains it. Each day is the same projection
 * `GET /api/day/:date` returns, so the board cannot disagree with the grid.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {unknown} dayKey
 * @param {Date} [now]
 * @returns {
 *   | { ok: true, value: {
 *       start: string,
 *       end: string,
 *       days: Array<{
 *         day: string,
 *         sealed: boolean,
 *         markedOff: boolean,
 *         blocks: import('./blocks.mjs').DayBlock[],
 *         stats: { plannedMinutes: number, workedMinutes: number },
 *       }>,
 *       stats: { plannedMinutes: number, workedMinutes: number },
 *       generatedAt: string,
 *     } }
 *   | { ok: false, error: string, detail: string, status?: number }
 * }
 */
export function readWeekProjection(db, dayKey, now = new Date()) {
  if (!isDayKey(dayKey)) {
    return invalid('invalid_day', 'day must be a day key such as 2026-12-04.');
  }

  const days = weekDays(/** @type {string} */ (dayKey)).map((day) => {
    const projection = readDayProjection(db, day, now);
    return {
      day,
      sealed: isDaySealed(db, day),
      markedOff: isDayMarkedOff(db, day),
      blocks: projection.blocks,
      stats: {
        plannedMinutes: projection.plannedMinutes,
        workedMinutes: projection.workedMinutes,
      },
    };
  });

  const stats = days.reduce(
    (total, day) => ({
      plannedMinutes: total.plannedMinutes + day.stats.plannedMinutes,
      workedMinutes: total.workedMinutes + day.stats.workedMinutes,
    }),
    { plannedMinutes: 0, workedMinutes: 0 },
  );

  return {
    ok: /** @type {true} */ (true),
    value: {
      start: days[0].day,
      end: days[days.length - 1].day,
      days,
      stats,
      generatedAt: now.toISOString(),
    },
  };
}

/**
 * Move one block to another day, keeping its window and its id. The same block
 * keeps any sessions it already ran; the sessions stay on the day they began,
 * because that is where the work happened. Moving the block is a geometry
 * change, so the event is `block_moved`, not a create and a drop.
 *
 * A day-local move writes one event. A cross-day move writes the same fact on
 * each day's log: the source day records that the block left it, and the target
 * day records that it arrived. Each day can then be rebuilt from its own events
 * alone, which is the property ADR 0001 promises.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @param {unknown} input
 * @param {Date} [now]
 * @returns {
 *   | { ok: true, block: import('./blocks.mjs').ProjectedBlock, moved: boolean }
 *   | { ok: false, error: string, detail: string, status?: number }
 *   | null
 * }
 */
export function moveBlockToDay(db, id, input, now = new Date()) {
  const block = findBlock(db, id);
  if (!block) return null;

  if (!isRecord(input)) {
    return invalid('invalid_body', 'Expected a JSON object.');
  }
  if (!isDayKey(input.day)) {
    return invalid('invalid_day', 'day must be a day key such as 2026-12-04.');
  }
  const target = /** @type {string} */ (input.day);

  if (target === block.day) {
    return { ok: /** @type {true} */ (true), block, moved: false };
  }

  if (!has(input, 'startMin')) {
    // The week board moves a block between days without changing its clock.
    return move(db, block, target, block.startMin, now);
  }

  if (typeof input.startMin !== 'number' || !Number.isInteger(input.startMin)) {
    return invalid('invalid_range', 'startMin must be a whole number.');
  }
  return move(db, block, target, input.startMin, now);
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {import('./blocks.mjs').ProjectedBlock} block
 * @param {string} target
 * @param {number} startMin
 * @param {Date} now
 */
function move(db, block, target, startMin, now) {
  const duration = block.endMin - block.startMin;
  const range = validateRange(startMin, startMin + duration);
  if (!range.ok) return range;

  const at = now.toISOString();
  const to = {
    day: target,
    startMin: range.value.startMin,
    endMin: range.value.endMin,
  };

  const result = transact(db, () => {
    // Both days change: the source plan loses a block and the target plan gains
    // one. Either seal refuses the move, with the one sentence every write path
    // uses for a sealed day. An Off target refuses new blocks until resumed.
    if (isDaySealed(db, block.day)) return sealedDayFailure(block.day);
    if (isDaySealed(db, target)) return sealedDayFailure(target);
    if (isDayMarkedOff(db, block.day)) return markedOffDayFailure(block.day);
    if (isDayMarkedOff(db, target)) return markedOffDayFailure(target);

    const payload = {
      blockId: block.id,
      from: { day: block.day, startMin: block.startMin, endMin: block.endMin },
      to,
      // A target-day rebuild has no earlier `block_created` for this block, so
      // the title travels with the move. Older payloads omit it and are still
      // read as day-local moves.
      title: block.title,
    };
    appendEvent(db, { at, day: block.day, type: 'block_moved', payload });
    appendEvent(db, { at, day: target, type: 'block_moved', payload });

    db.prepare(
      'UPDATE blocks SET day = ?, start_min = ?, end_min = ? WHERE id = ?',
    ).run(target, to.startMin, to.endMin, block.id);

    reconcileBacklogForBlock(
      db,
      { ...block, day: target, startMin: to.startMin, endMin: to.endMin },
      now,
    );

    return { ok: /** @type {true} */ (true) };
  });

  if (!result.ok) return result;

  return {
    ok: /** @type {true} */ (true),
    moved: true,
    block: {
      ...block,
      day: target,
      startMin: to.startMin,
      endMin: to.endMin,
    },
  };
}

/**
 * Copy one day's plan onto another day as a fresh set of blocks. The copy is a
 * set of `block_created` events: every copy gets a new id, so editing one never
 * edits the other, and no session, coverage figure or outcome follows it. An
 * empty source copies nothing and is a success; copying onto the source day
 * itself is refused, because that is a duplicate, not a copy.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {unknown} fromDayKey
 * @param {unknown} toDayKey
 * @param {Date} [now]
 * @returns {
 *   | { ok: true, from: string, day: string, blocks: import('./blocks.mjs').DayBlock[], copied: number }
 *   | { ok: false, error: string, detail: string, status?: number }
 * }
 */
export function copyDayPlan(db, fromDayKey, toDayKey, now = new Date()) {
  if (!isDayKey(fromDayKey) || !isDayKey(toDayKey)) {
    return invalid('invalid_day', 'Both days must be day keys such as 2026-12-04.');
  }
  const from = /** @type {string} */ (fromDayKey);
  const to = /** @type {string} */ (toDayKey);

  if (from === to) {
    return invalid(
      'same_day',
      `The plan is already on ${to}. Pick a different day to copy it to.`,
      409,
    );
  }

  // The target day's plan is what changes, so its seal is the one that decides.
  // Reading a sealed source is allowed: a copy is a read of it.
  if (isDaySealed(db, to)) return sealedDayFailure(to);
  if (isDayMarkedOff(db, to)) return markedOffDayFailure(to);

  const source = readDayProjection(db, from, now).blocks.filter(
    (block) => !block.interrupted,
  );
  const at = now.toISOString();

  const result = transact(db, () => {
    // Re-check inside the transaction: a seal or an Off mark could have landed
    // between the read above and this write.
    if (isDaySealed(db, to)) return sealedDayFailure(to);
    if (isDayMarkedOff(db, to)) return markedOffDayFailure(to);

    /** @type {string[]} */
    const ids = [];
    for (const block of source) {
      const id = randomUUID();
      const title = validateTitle(block.title);
      const range = validateRange(block.startMin, block.endMin);
      // A projected block was validated on the way in; a corrupt row is skipped
      // rather than copied into a second day.
      if (!title.ok || !range.ok) continue;

      appendEvent(db, {
        at,
        day: to,
        type: 'block_created',
        payload: {
          blockId: id,
          day: to,
          startMin: range.value.startMin,
          endMin: range.value.endMin,
          title: title.value,
        },
      });
      db.prepare(
        `INSERT INTO blocks (id, task_id, idea_id, day, start_min, end_min, title)
         VALUES (?, NULL, NULL, ?, ?, ?, ?)`,
      ).run(id, to, range.value.startMin, range.value.endMin, title.value);
      ids.push(id);
    }

    return { ok: /** @type {true} */ (true), ids };
  });

  if (!result.ok) return result;

  const blocks = result.ids
    .map((id) => readDayBlock(db, to, id, now))
    .filter((block) => block !== null);

  return {
    ok: /** @type {true} */ (true),
    from,
    day: to,
    blocks,
    copied: blocks.length,
  };
}
