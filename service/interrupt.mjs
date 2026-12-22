import { randomUUID } from 'node:crypto';
import {
  DAY_MINUTES,
  GRID_MINUTES,
  findBlock,
  interruptedBlockIds,
  validateRange,
  validateTitle,
} from './blocks.mjs';
import { firstFreeSlot, enterBacklogInTransaction, dropBacklogInTransaction, findBacklogItemByBlock } from './backlog.mjs';
import { dayBounds, dayOf, minutesSinceDayStart } from './day.mjs';
import { appendEvent, transact } from './events.mjs';
import { isDaySealed, sealedDayFailure } from './seal.mjs';
import { isDayMarkedOff, markedOffDayFailure } from './off-day-state.mjs';
import {
  closeSessionInTransaction,
  consumeQueueInTransaction,
  findOpenSession,
  openSessionInTransaction,
} from './sessions.mjs';
import {
  queueUrgentInTransaction,
  readPendingQueue,
  readQueueByBlock,
} from './urgent-queue.mjs';

/**
 * Urgent work takes over (ticket 08). Typing a title and pressing Enter starts
 * it now. When something is already running the page is never allowed to
 * decide silently what happens to the displaced work: the service answers with
 * the choice, and the person's answer is recorded.
 *
 * The four answers:
 *
 * - `reschedule` — move the running block to the chosen slot. The block stays
 *   on the plan; its session stops with the minutes it worked.
 * - `backlog` — the block enters the backlog with cause `interrupted` and its
 *   note field opens in the page. The cause is written here, never by the
 *   page.
 * - `end` — mark it interrupted and end it: the same `block_interrupted`
 *   entry, and the item is dropped in the same breath with a recorded reason,
 *   because the person chose not to carry it forward.
 * - `keep` — leave the running session alone. The urgent block is created and
 *   queued behind that session (`urgent_queued`); it starts when the session
 *   ends. Nothing about the running session changes, and the sheet is not
 *   shown again for it while something is queued.
 *
 * The first three end the running session, so the urgent block becomes the
 * one current item; their writes (stop, answer, create, start) happen in ONE
 * transaction. `keep` writes only the block and its queue row. A refused or
 * cancelled prompt writes nothing at all.
 *
 * A block whose window has already passed needs no question: it goes straight
 * to the backlog. A session with something already queued is not asked about
 * again; the new work joins the queue.
 */

/** How long a quick-started block plans for. The person can resize it later. */
export const URGENT_MINUTES = 60;

/** The four answers to the interruption sheet, in the order it offers them. */
export const INTERRUPT_RESOLUTIONS = /** @type {const} */ ([
  'reschedule',
  'backlog',
  'end',
  'keep',
]);

const RESOLUTION_SET = new Set(INTERRUPT_RESOLUTIONS);

/** Why an "interrupted and ended" item leaves the queue. A drop needs a reason. */
export const ENDED_REASON = 'ended when urgent work took over';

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
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The urgent block's window: the quarter hour the person is in, `durationMinutes`
 * long (defaulting to sixty minutes), kept inside the day. A quick start at
 * 23:45 still gets a full valid block at the end of the grid rather than an
 * invalid one.
 *
 * @param {Date} now
 * @param {number} [durationMinutes]
 * @returns {{ startMin: number, endMin: number }}
 */
export function urgentRange(now, durationMinutes = URGENT_MINUTES) {
  const raw = Math.floor(minutesSinceDayStart(now) / GRID_MINUTES) * GRID_MINUTES;
  const startMin = Math.min(Math.max(0, raw), DAY_MINUTES - durationMinutes);
  return { startMin, endMin: startMin + durationMinutes };
}

/**
 * The slot the sheet suggests for the displaced block: the first free stretch
 * of its own length at or after this moment, on its own day. The urgent block
 * is part of what is taken, because it is about to sit there, and the
 * displaced block's current window is not, because it is the one moving.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {import('./blocks.mjs').ProjectedBlock} displaced
 * @param {{ startMin: number, endMin: number }} urgent
 * @param {Date} now
 * @returns {{ day: string, startMin: number, endMin: number } | null}
 */
export function suggestedSlot(db, displaced, urgent, now) {
  const duration = displaced.endMin - displaced.startMin;
  if (duration < GRID_MINUTES) return null;

  const interruptedIds = interruptedBlockIds(db, displaced.day);
  const taken = db
    .prepare(
      'SELECT id, start_min, end_min FROM blocks WHERE day = ? AND id <> ?',
    )
    .all(displaced.day, displaced.id)
    .filter((row) => !interruptedIds.has(String(row.id)))
    .map((row) => ({
      startMin: Number(row.start_min),
      endMin: Number(row.end_min),
    }));

  const today = dayOf(now);
  if (displaced.day === today) taken.push(urgent);
  const fromMin = displaced.day === today ? minutesSinceDayStart(now) : 0;

  const startMin = firstFreeSlot(taken, duration, fromMin);
  if (startMin === null) return null;
  return { day: displaced.day, startMin, endMin: startMin + duration };
}

/**
 * True when the block's window ended at or before this moment. It is an
 * absolute comparison, not a minute-of-day one, so a block from yesterday that
 * ran past midnight is judged by its real end.
 *
 * @param {import('./blocks.mjs').ProjectedBlock} block
 * @param {Date} now
 * @returns {boolean}
 */
export function windowPassed(block, now) {
  const { start } = dayBounds(block.day);
  return now.getTime() >= start.getTime() + block.endMin * 60_000;
}

/**
 * @param {{ startMin: number, endMin: number }} a
 * @param {{ startMin: number, endMin: number }} b
 * @returns {boolean}
 */
function overlaps(a, b) {
  return a.startMin < b.endMin && b.startMin < a.endMin;
}

/**
 * The urgent start a repeated request already recorded, found by its
 * idempotency key in the event log. The log is the record, so a retry is a
 * read of what happened rather than a second start. A key may appear once; the
 * newest match wins if a corrupt log somehow repeats it.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} interruptId
 * @returns {{ day: string, blockId: string, resolution: string, interruptedBlockId: string | null } | null}
 */
function findUrgentByKey(db, interruptId) {
  const rows = db
    .prepare(
      `SELECT day, payload
         FROM events
        WHERE type = 'block_created'
          AND payload LIKE '%"interruptId"%'
        ORDER BY COALESCE(hlc, at) DESC, id DESC`,
    )
    .all();

  for (const row of rows) {
    /** @type {Record<string, unknown>} */
    let payload;
    try {
      payload = JSON.parse(String(row.payload));
    } catch {
      continue;
    }
    if (!isRecord(payload)) continue;
    if (payload.interruptId !== interruptId) continue;
    if (typeof payload.blockId !== 'string') continue;

    return {
      day: String(row.day),
      blockId: payload.blockId,
      resolution:
        typeof payload.resolution === 'string' ? payload.resolution : 'start',
      interruptedBlockId:
        typeof payload.interruptedBlockId === 'string'
          ? payload.interruptedBlockId
          : null,
    };
  }
  return null;
}

/**
 * Create the urgent block inside the caller's transaction. The event carries
 * the idempotency key and the answer, so a retry can be recognised and the log
 * can say which choice was made. A queued block is created but not started.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   day: string,
 *   title: string,
 *   urgent: { startMin: number, endMin: number },
 *   at: string,
 *   interruptId: string,
 *   resolution: string,
 *   interruptedBlockId?: string | null,
 * }} input
 * @returns {import('./blocks.mjs').ProjectedBlock}
 */
function createUrgentBlock(db, input) {
  const blockId = randomUUID();
  const block = {
    id: blockId,
    taskId: null,
    ideaId: null,
    day: input.day,
    startMin: input.urgent.startMin,
    endMin: input.urgent.endMin,
    title: input.title,
  };

  appendEvent(db, {
    at: input.at,
    day: input.day,
    type: 'block_created',
    payload: {
      blockId,
      day: input.day,
      startMin: block.startMin,
      endMin: block.endMin,
      title: block.title,
      // Additive fields: the day rebuild only needs the geometry, while the
      // interruption path reads these to answer a retry and to explain itself.
      interruptId: input.interruptId,
      resolution: input.resolution,
      ...(input.interruptedBlockId
        ? { interruptedBlockId: input.interruptedBlockId }
        : {}),
    },
  });
  db.prepare(
    `INSERT INTO blocks (id, task_id, idea_id, day, start_min, end_min, title)
     VALUES (?, NULL, NULL, ?, ?, ?, ?)`,
  ).run(blockId, block.day, block.startMin, block.endMin, block.title);

  return block;
}

/**
 * @param {{ id: string, sessionId: string, blockId: string, day: string, title: string }} row
 * @returns {{ queueId: string, sessionId: string, blockId: string, day: string, title: string }}
 */
function publicQueued(row) {
  return {
    queueId: row.id,
    sessionId: row.sessionId,
    blockId: row.blockId,
    day: row.day,
    title: row.title,
  };
}

/**
 * Create the urgent block and open its session, inside the caller's
 * transaction. This is a start, not a queue.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   day: string,
 *   title: string,
 *   urgent: { startMin: number, endMin: number },
 *   at: string,
 *   interruptId: string,
 *   resolution: string,
 *   interruptedBlockId?: string | null,
 * }} input
 * @returns {{ ok: true, repeated: false, day: string, resolution: string, block: import('./blocks.mjs').ProjectedBlock, session: import('./sessions.mjs').SessionRow }}
 */
function startUrgentBlock(db, input) {
  const block = createUrgentBlock(db, input);
  const session = openSessionInTransaction(db, {
    blockId: block.id,
    day: input.day,
    at: input.at,
  });

  return {
    ok: /** @type {true} */ (true),
    repeated: /** @type {false} */ (false),
    day: input.day,
    resolution: input.resolution,
    block,
    session,
  };
}

/**
 * Answer "keep running": create the urgent block and queue it behind the
 * session that is running. Nothing about that session changes — it stays open
 * and current — so this is one transaction that writes the block and the wait.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   day: string,
 *   title: string,
 *   urgent: { startMin: number, endMin: number },
 *   at: string,
 *   interruptId: string,
 *   sessionId: string,
 * }} input
 * @returns {{
 *   ok: true,
 *   repeated: false,
 *   day: string,
 *   resolution: 'keep',
 *   block: import('./blocks.mjs').ProjectedBlock,
 *   session: null,
 *   queued: { queueId: string, sessionId: string, blockId: string, day: string, title: string },
 * }}
 */
function queueBehind(db, input) {
  const block = createUrgentBlock(db, {
    day: input.day,
    title: input.title,
    urgent: input.urgent,
    at: input.at,
    interruptId: input.interruptId,
    resolution: 'keep',
  });
  const row = queueUrgentInTransaction(db, {
    sessionId: input.sessionId,
    block,
    at: input.at,
  });

  return {
    ok: /** @type {true} */ (true),
    repeated: /** @type {false} */ (false),
    day: input.day,
    resolution: /** @type {'keep'} */ ('keep'),
    block,
    session: /** @type {null} */ (null),
    queued: publicQueued(row),
  };
}

/**
 * The question the page must ask before urgent work takes over. It is a
 * refusal with the facts attached: nothing has been written, and cancelling
 * the sheet leaves the day exactly as it was.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} title
 * @param {import('./blocks.mjs').ProjectedBlock} displaced
 * @param {{ startMin: number, endMin: number }} urgent
 * @param {Date} now
 * @returns {{
 *   ok: false,
 *   error: string,
 *   detail: string,
 *   status: number,
 *   prompt: {
 *     running: { blockId: string, title: string, day: string, startMin: number, endMin: number },
 *     urgent: { title: string, day: string, startMin: number, endMin: number },
 *     choices: string[],
 *     suggested: { day: string, startMin: number, endMin: number } | null,
 *   },
 * }}
 */
function interruptionPrompt(db, title, displaced, urgent, now) {
  return {
    ok: false,
    error: 'interruption_required',
    detail: `"${displaced.title}" is still running. Decide what happens to it.`,
    status: 409,
    prompt: {
      running: {
        blockId: displaced.id,
        title: displaced.title,
        day: displaced.day,
        startMin: displaced.startMin,
        endMin: displaced.endMin,
      },
      urgent: {
        title,
        day: dayOf(now),
        startMin: urgent.startMin,
        endMin: urgent.endMin,
      },
      choices: [...INTERRUPT_RESOLUTIONS],
      suggested: suggestedSlot(db, displaced, urgent, now),
    },
  };
}

/**
 * Start the urgent block, taking over from the running session if there is
 * one. Without a running session this is a plain quick start. With one, the
 * caller must name one of the three answers — except when the running block's
 * window has already passed, which needs no question and enters the backlog.
 *
 * A request that arrives twice with the same `interruptId` is answered from the
 * record it already wrote; nothing is created a second time.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {unknown} input
 * @param {Date} [now]
 * @returns {
 *   | { ok: true, repeated: boolean, day: string, resolution: string, block: import('./blocks.mjs').ProjectedBlock, session: import('./sessions.mjs').SessionRow | null, item: import('./backlog.mjs').BacklogItem | null }
 *   | { ok: false, error: string, detail: string, status?: number, prompt?: unknown }
 * }
 */
export function startUrgent(db, input, now = new Date()) {
  if (!isRecord(input)) {
    return invalid('invalid_body', 'Expected a JSON object.');
  }

  const title = validateTitle(input.title);
  if (!title.ok) return title;

  // `answer` is the field the page sends; `resolution` is kept as an alias so
  // an older caller is not broken by the vocabulary change.
  const requested = input.answer !== undefined ? input.answer : input.resolution;
  if (
    requested !== undefined &&
    !(typeof requested === 'string' && RESOLUTION_SET.has(requested))
  ) {
    return invalid(
      'invalid_resolution',
      'answer must be reschedule, backlog, end or keep.',
    );
  }

  let durationMinutes = URGENT_MINUTES;
  if (input.durationMinutes !== undefined) {
    if (
      !Number.isInteger(input.durationMinutes) ||
      input.durationMinutes < GRID_MINUTES ||
      input.durationMinutes > DAY_MINUTES ||
      input.durationMinutes % GRID_MINUTES !== 0
    ) {
      return invalid(
        'invalid_duration',
        'durationMinutes must be a multiple of 15 between 15 and 1440.',
      );
    }
    durationMinutes = input.durationMinutes;
  }

  const day = dayOf(now);
  const at = now.toISOString();
  const interruptId =
    typeof input.interruptId === 'string' &&
    input.interruptId.length > 0 &&
    input.interruptId.length <= 200
      ? input.interruptId
      : randomUUID();

  return transact(db, () => {
    // A retry reads what the first request recorded. It is checked before the
    // seal: a fact already written is a read, not a new claim on a closed day.
    const repeated = findUrgentByKey(db, interruptId);
    if (repeated) {
      const block = findBlock(db, repeated.blockId);
      if (block) {
        const queued = readQueueByBlock(db, block.id);
        return {
          ok: /** @type {true} */ (true),
          repeated: /** @type {true} */ (true),
          day: block.day,
          resolution: repeated.resolution,
          block,
          session: null,
          queued: queued ? publicQueued(queued) : null,
          item: repeated.interruptedBlockId
            ? findBacklogItemByBlock(db, repeated.interruptedBlockId)
            : null,
        };
      }
    }

    // Urgent work starts now, and now belongs to this day. A sealed day is
    // over: nothing new starts on it. An Off day refuses new blocks too.
    if (isDaySealed(db, day)) return sealedDayFailure(day);
    if (isDayMarkedOff(db, day)) return markedOffDayFailure(day);

    const urgent = urgentRange(now, durationMinutes);
    const running = findOpenSession(db);

    if (!running) {
      return {
        ...startUrgentBlock(db, {
          day,
          title: title.value,
          urgent,
          at,
          interruptId,
          resolution: 'start',
        }),
        queued: null,
        item: null,
      };
    }

    // Something is already waiting behind this session. The sheet is not shown
    // again: the new work joins the queue, whatever answer a stale sheet sent.
    if (readPendingQueue(db, running.id).length > 0) {
      return {
        ...queueBehind(db, {
          day,
          title: title.value,
          urgent,
          at,
          interruptId,
          sessionId: running.id,
        }),
        item: null,
      };
    }

    const displaced = findBlock(db, running.blockId);

    // A block whose window has already passed cannot be rescheduled into a
    // future that fits it, and asking about it would be theatre: it belongs in
    // the backlog, and no prompt is shown. The same is true of a session whose
    // block is missing from the projection.
    const passed = displaced === null || windowPassed(displaced, now);
    /** @type {'reschedule' | 'backlog' | 'end' | 'keep'} */
    let resolution;
    if (passed) {
      resolution = 'backlog';
    } else if (requested === undefined) {
      return interruptionPrompt(db, title.value, displaced, urgent, now);
    } else {
      resolution = /** @type {'reschedule' | 'backlog' | 'end' | 'keep'} */ (requested);
    }

    // "Keep running": the displaced session is not touched at all.
    if (resolution === 'keep') {
      return {
        ...queueBehind(db, {
          day,
          title: title.value,
          urgent,
          at,
          interruptId,
          sessionId: running.id,
        }),
        item: null,
      };
    }

    if (displaced === null) {
      // Nothing to move or queue: the session is stopped and recorded, and the
      // urgent block takes over.
      closeSessionInTransaction(db, running.blockId, at, day);
      consumeQueueInTransaction(db, running.id, at, day);
      return {
        ...startUrgentBlock(db, {
          day,
          title: title.value,
          urgent,
          at,
          interruptId,
          resolution: 'start',
        }),
        queued: null,
        item: null,
      };
    }

    const existing = findBacklogItemByBlock(db, displaced.id);
    if (resolution !== 'reschedule' && existing && existing.status !== 'open') {
      return invalid(
        'already_in_backlog',
        'That block is already tracked by a backlog item that was resolved.',
        409,
      );
    }

    /** @type {{ startMin: number, endMin: number } | null} */
    let target = null;
    if (resolution === 'reschedule') {
      // The block changes geometry on its own day, so the seal applies to that
      // day, exactly as it does to a move in the grid.
      if (isDaySealed(db, displaced.day)) return sealedDayFailure(displaced.day);

      const duration = displaced.endMin - displaced.startMin;
      /** @type {number} */
      let startMin;
      if (input.startMin === undefined) {
        const slot = suggestedSlot(db, displaced, urgent, now);
        if (!slot) {
          return invalid(
            'no_slot',
            `No free ${duration}-minute slot is left on ${displaced.day}.`,
            409,
          );
        }
        startMin = slot.startMin;
      } else {
        if (!Number.isInteger(input.startMin)) {
          return invalid('invalid_range', 'startMin must be a whole number.');
        }
        startMin = /** @type {number} */ (input.startMin);
      }

      const range = validateRange(startMin, startMin + duration);
      if (!range.ok) return range;

      const interruptedIds = interruptedBlockIds(db, displaced.day);
      const taken = db
        .prepare('SELECT id, start_min, end_min FROM blocks WHERE day = ? AND id <> ?')
        .all(displaced.day, displaced.id)
        .filter((row) => !interruptedIds.has(String(row.id)))
        .map((row) => ({
          startMin: Number(row.start_min),
          endMin: Number(row.end_min),
        }));
      if (displaced.day === day && overlaps(range.value, urgent)) {
        return invalid(
          'slot_taken',
          'That slot is where the urgent work is starting.',
          409,
        );
      }
      if (taken.some((block) => overlaps(range.value, block))) {
        return invalid('slot_taken', 'Another block is already in that slot.', 409);
      }
      target = range.value;
    }

    // From here on, everything is a write inside the same transaction. The
    // checks above are the refusals; a failure below must roll all of it back,
    // so it throws rather than returning a refusal.

    closeSessionInTransaction(db, displaced.id, at, day);

    // The running session just ended, so anything queued behind it is consumed
    // in the same transaction. Normally nothing is queued: a pending queue
    // short-circuits this request to "queue behind" above. If one is, the
    // queued work takes the session slot and the work just asked for queues
    // behind it, rather than becoming a second current item.
    const queuedStart = consumeQueueInTransaction(db, running.id, at, day);
    if (queuedStart && queuedStart.started && queuedStart.session) {
      return {
        ...queueBehind(db, {
          day,
          title: title.value,
          urgent,
          at,
          interruptId,
          sessionId: queuedStart.session.id,
        }),
        item: null,
      };
    }

    let item = null;
    if (resolution === 'reschedule') {
      appendEvent(db, {
        at,
        day: displaced.day,
        type: 'block_moved',
        payload: {
          blockId: displaced.id,
          from: { startMin: displaced.startMin, endMin: displaced.endMin },
          to: /** @type {{ startMin: number, endMin: number }} */ (target),
        },
      });
      db.prepare('UPDATE blocks SET start_min = ?, end_min = ? WHERE id = ?').run(
        /** @type {{ startMin: number, endMin: number }} */ (target).startMin,
        /** @type {{ startMin: number, endMin: number }} */ (target).endMin,
        displaced.id,
      );
    } else {
      // An open item already tracks this block (it re-entered the queue when
      // it was rescheduled and missed). It already states why the block is
      // there; a second entry event would claim the same fact twice.
      item = existing;
      if (!item) {
        const entered = enterBacklogInTransaction(db, {
          block: displaced,
          cause: 'interrupted',
          at,
        });
        if (!entered.ok) {
          throw new Error(`The interruption could not be recorded: ${entered.error}`);
        }
        item = entered.item;
      }
      if (resolution === 'end') {
        item = dropBacklogInTransaction(db, item, ENDED_REASON, at, day);
      }
    }

    const started = startUrgentBlock(db, {
      day,
      title: title.value,
      urgent,
      at,
      interruptId,
      resolution,
      interruptedBlockId: displaced.id,
    });

    return { ...started, queued: null, item };
  });
}
