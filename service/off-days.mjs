import { isDayKey } from './day.mjs';
import { appendEvent, transact } from './events.mjs';
import { isDaySealed, sealedDayFailure } from './seal.mjs';
import { enterBacklogInTransaction, findBacklogItemByBlock } from './backlog.mjs';
import { interruptedBlockIds } from './blocks.mjs';
import { findOpenSession } from './sessions.mjs';
import {
  DAY_MARKED_OFF,
  DAY_MARKED_OFF_DETAIL,
  DAY_OFF_EVENTS,
  DAY_UNMARKED_OFF,
  isDayMarkedOff,
  markedOffDayFailure,
  markedOffDays,
} from './off-day-state.mjs';

export {
  DAY_MARKED_OFF,
  DAY_MARKED_OFF_DETAIL,
  DAY_OFF_EVENTS,
  DAY_UNMARKED_OFF,
  isDayMarkedOff,
  markedOffDayFailure,
  markedOffDays,
};

/**
 * Off days are explicit, reversible facts in the event log. A day is Off
 * exactly when its newest `(hlc/at, id)` Off-day event is `day_marked_off`;
 * `day_unmarked_off` resumes it. There is no projection table to rebuild: the
 * events are the state, so a replay always restores the exact answer.
 *
 * Marking a day that already has planned blocks never deletes them. Without
 * `movePlannedToBacklog: true` it answers `day_has_blocks` with the count so
 * the page can ask; with the flag it moves every block on that day into the
 * backlog and removes it from the day's plan in ONE transaction, then writes
 * the Off-day event. An active session refuses the whole mark with
 * `session_running` so work in progress is never pulled out from under the
 * person.
 *
 * A sealed day is immutable, so marking or resuming it is refused with the
 * same `day_sealed` failure every other write uses.
 */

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
 * Read the day's projected blocks without importing the blocks writer, so
 * the event writer can stay free of a module cycle.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} day
 * @returns {Array<{ id: string, taskId: string | null, ideaId: string | null, day: string, startMin: number, endMin: number, title: string }>}
 */
function blocksOnDay(db, day) {
  return db
    .prepare(
      `SELECT id, task_id, idea_id, day, start_min, end_min, title
         FROM blocks
        WHERE day = ?
        ORDER BY start_min, id`,
    )
    .all(day)
    .map((row) => ({
      id: String(row.id),
      taskId:
        row.task_id === null || row.task_id === undefined
          ? null
          : String(row.task_id),
      ideaId:
        row.idea_id === null || row.idea_id === undefined
          ? null
          : String(row.idea_id),
      day: String(row.day),
      startMin: Number(row.start_min),
      endMin: Number(row.end_min),
      title: String(row.title),
    }));
}

/**
 * @param {{ id: string, taskId: string | null, ideaId: string | null, day: string, startMin: number, endMin: number, title: string }} block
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
 * Mark one day Off. Idempotent: a day already marked Off writes nothing.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 * @param {{ movePlannedToBacklog?: boolean } | Date} [options]
 * @param {Date} [now]
 * @returns {
 *   | { ok: true, day: string, markedOff: true, alreadyMarked: boolean, movedToBacklog: number }
 *   | { ok: false, error: string, detail: string, status?: number, blockCount?: number }
 * }
 */
export function markDayOff(db, dayKey, options = {}, now = new Date()) {
  if (options instanceof Date) {
    now = options;
    options = {};
  }
  const movePlannedToBacklog =
    typeof options === 'object' &&
    options !== null &&
    /** @type {{ movePlannedToBacklog?: unknown }} */ (options).movePlannedToBacklog === true;

  if (!isDayKey(dayKey)) {
    return invalid('invalid_day', 'day must be a day key such as 2026-12-04.');
  }
  const day = /** @type {string} */ (dayKey);

  return transact(db, () => {
    if (isDaySealed(db, day)) return sealedDayFailure(day);

    if (isDayMarkedOff(db, day)) {
      return {
        ok: /** @type {true} */ (true),
        day,
        markedOff: /** @type {true} */ (true),
        alreadyMarked: /** @type {true} */ (true),
        movedToBacklog: 0,
      };
    }

    const interrupted = interruptedBlockIds(db, day);
    const blocks = blocksOnDay(db, day).filter((block) => !interrupted.has(block.id));
    if (blocks.length > 0) {
      const running = findOpenSession(db);
      if (running) {
        return invalid(
          'session_running',
          'A session is running. Stop it before marking the day off.',
          409,
        );
      }
      if (!movePlannedToBacklog) {
        const blockCount = blocks.length;
        return {
          ok: /** @type {false} */ (false),
          error: 'day_has_blocks',
          detail: `${day} has ${blockCount} planned ${blockCount === 1 ? 'block' : 'blocks'}. Move ${blockCount === 1 ? 'it' : 'them'} to the backlog to mark the day off.`,
          status: 409,
          blockCount,
        };
      }
    }

    const at = now.toISOString();
    let movedToBacklog = 0;

    if (movePlannedToBacklog) {
      for (const block of blocks) {
        const existing = findBacklogItemByBlock(db, block.id);
        if (!existing) {
          const entered = enterBacklogInTransaction(db, {
            block,
            cause: 'interrupted',
            note: 'Day marked off',
            at,
          });
          if (!entered.ok) {
            // `already_in_backlog` is the only refusal this helper can give;
            // if a race somehow produces it, preserve the item and continue.
            if (entered.error !== 'already_in_backlog') {
              throw new Error(entered.detail);
            }
          }
        }

        appendEvent(db, {
          at,
          day,
          type: 'block_removed',
          payload: removalSnapshot(block),
        });
        db.prepare('DELETE FROM blocks WHERE id = ?').run(block.id);
        movedToBacklog += 1;
      }
    }

    appendEvent(db, {
      at,
      // The event belongs to the day it marks, so one reading of the log
      // answers both what happened to that day and whether it is Off.
      day,
      type: DAY_MARKED_OFF,
      payload: { day },
    });

    return {
      ok: /** @type {true} */ (true),
      day,
      markedOff: /** @type {true} */ (true),
      alreadyMarked: /** @type {false} */ (false),
      movedToBacklog,
    };
  });
}

/**
 * Resume a day that was marked Off. Idempotent: a day already resumed writes
 * nothing.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 * @param {Date} [now]
 * @returns {
 *   | { ok: true, day: string, markedOff: false, alreadyUnmarked: boolean }
 *   | { ok: false, error: string, detail: string, status?: number }
 * }
 */
export function unmarkDayOff(db, dayKey, now = new Date()) {
  if (!isDayKey(dayKey)) {
    return invalid('invalid_day', 'day must be a day key such as 2026-12-04.');
  }
  const day = /** @type {string} */ (dayKey);

  return transact(db, () => {
    if (isDaySealed(db, day)) return sealedDayFailure(day);

    if (!isDayMarkedOff(db, day)) {
      return {
        ok: /** @type {true} */ (true),
        day,
        markedOff: /** @type {false} */ (false),
        alreadyUnmarked: /** @type {true} */ (true),
      };
    }

    appendEvent(db, {
      at: now.toISOString(),
      day,
      type: DAY_UNMARKED_OFF,
      payload: { day },
    });

    return {
      ok: /** @type {true} */ (true),
      day,
      markedOff: /** @type {false} */ (false),
      alreadyUnmarked: /** @type {false} */ (false),
    };
  });
}
