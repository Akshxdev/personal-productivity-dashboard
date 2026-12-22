import { randomUUID } from 'node:crypto';
import { DAY_MINUTES, GRID_MINUTES, validateRange, validateTitle } from './blocks.mjs';
import { dayOf, isDayKey } from './day.mjs';
import { appendEvent, transact } from './events.mjs';
import { isDaySealed, sealedDayFailure } from './seal.mjs';
import { isDayMarkedOff, markedOffDayFailure } from './off-day-state.mjs';

/**
 * Ideas are a standing surface: a title, a body, a status and an action-taken
 * line that stays blank until something is actually done. They are not
 * scheduled, so they carry no day of their own.
 *
 * Like blocks, `ideas` is a projection of the event log (ADR 0001). Every
 * mutation appends its event and updates the projection in one transaction.
 * Dropping an idea writes `idea_status_changed` with `to: 'dropped'` and the
 * reason the person gave; nothing is ever deleted, and the drop time is the
 * event's timestamp. An idea also carries a queue position (`qOrder`, 0 is the
 * first slot: Q1 on screen) and short tags. Reordering writes one
 * `idea_reordered` event holding the whole queue, so a move is one fact rather
 * than one event per shifted idea.
 */

export const IDEA_STATUSES = /** @type {const} */ (['open', 'done', 'dropped']);
const STATUS_SET = new Set(IDEA_STATUSES);

export const MAX_IDEA_BODY_LENGTH = 4000;
export const MAX_ACTION_LENGTH = 200;
export const MAX_DROP_REASON_LENGTH = 200;
/** Tags are short by definition: a chip, not a second title. */
export const MAX_TAGS = 8;
export const MAX_TAG_LENGTH = 24;
/** The length of a candidate block picked into the day. */
export const CANDIDATE_DURATION_MINUTES = 30;
/** 09:00 local, in minutes since the midnight day start. */
export const CANDIDATE_FIRST_START_MIN = 9 * 60;

/**
 * @template T
 * @typedef {{ ok: true, value: T } | { ok: false, error: string, detail: string, status?: number }} Result
 */

/** @typedef {'open' | 'done' | 'dropped'} IdeaStatus */

/** @typedef {{ blockId: string, day: string, startMin: number, endMin: number }} IdeaPick */

/**
 * @typedef {{
 *   id: string,
 *   title: string,
 *   body: string,
 *   status: IdeaStatus,
 *   actionTaken: string,
 *   qOrder: number,
 *   tags: string[],
 *   dropReason: string | null,
 *   createdAt: string,
 *   updatedAt: string,
 *   droppedAt: string | null,
 *   picks: IdeaPick[],
 * }} Idea
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
 * Body text is free markdown, so empty is a valid value. It is trimmed at the
 * edges to keep a list tidy; the inside is untouched.
 *
 * @param {unknown} value
 * @returns {Result<string>}
 */
export function validateBody(value) {
  if (typeof value !== 'string') {
    return invalid('invalid_body', 'body must be a string.');
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_IDEA_BODY_LENGTH) {
    return invalid('invalid_body', `body must be at most ${MAX_IDEA_BODY_LENGTH} characters.`);
  }
  return { ok: true, value: trimmed };
}

/**
 * The action-taken line is one line, blank until it is written.
 *
 * @param {unknown} value
 * @returns {Result<string>}
 */
export function validateActionTaken(value) {
  if (typeof value !== 'string') {
    return invalid('invalid_action', 'actionTaken must be a string.');
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_ACTION_LENGTH) {
    return invalid(
      'invalid_action',
      `actionTaken must be at most ${MAX_ACTION_LENGTH} characters.`,
    );
  }
  return { ok: true, value: trimmed };
}

/**
 * Tags are short, trimmed and compared without case. The projection stores
 * them as a JSON array, so a tag may contain commas and spaces; the panel is
 * the only place that has to split anything, and it never does.
 *
 * @param {unknown} value
 * @returns {Result<string[]>}
 */
export function validateTags(value) {
  if (!Array.isArray(value)) {
    return invalid('invalid_tags', 'tags must be an array of short strings.');
  }
  if (value.length > MAX_TAGS) {
    return invalid('invalid_tags', `An idea may carry at most ${MAX_TAGS} tags.`);
  }

  /** @type {string[]} */
  const tags = [];
  const seen = new Set();
  for (const entry of value) {
    if (typeof entry !== 'string') {
      return invalid('invalid_tags', 'each tag must be a string.');
    }
    const tag = entry.trim();
    if (tag.length === 0) {
      return invalid('invalid_tags', 'A tag cannot be empty.');
    }
    if (tag.length > MAX_TAG_LENGTH) {
      return invalid(
        'invalid_tags',
        `A tag must be at most ${MAX_TAG_LENGTH} characters.`,
      );
    }
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
  }

  return { ok: true, value: tags };
}

/**
 * The reason is required when an idea moves to `dropped`: the log should say
 * why, not only that. It stays optional on every other transition, and it is
 * cleared from the projection when the idea is reopened.
 *
 * @param {unknown} value
 * @returns {Result<string>}
 */
export function validateDropReason(value) {
  if (value === undefined || value === null) return { ok: true, value: '' };
  if (typeof value !== 'string') {
    return invalid('invalid_reason', 'reason must be a string.');
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_DROP_REASON_LENGTH) {
    return invalid(
      'invalid_reason',
      `A drop reason must be at most ${MAX_DROP_REASON_LENGTH} characters.`,
    );
  }
  return { ok: true, value: trimmed };
}

/**
 * Validate a POST /api/ideas/reorder body. It carries the whole queue, in
 * order, so a move is one event and no client has to reason about shifting
 * rows. Membership is checked against the projection by `reorderIdeas`.
 *
 * @param {unknown} input
 * @returns {Result<string[]>}
 */
export function validateReorder(input) {
  if (!isRecord(input)) {
    return invalid('invalid_body', 'Expected a JSON object.');
  }
  const order = input.order;
  if (!Array.isArray(order)) {
    return invalid('invalid_order', 'order must be an array of idea ids.');
  }

  /** @type {string[]} */
  const ids = [];
  const seen = new Set();
  for (const entry of order) {
    if (typeof entry !== 'string' || entry.length === 0) {
      return invalid('invalid_order', 'every entry in order must be an idea id.');
    }
    if (seen.has(entry)) {
      return invalid('invalid_order', 'order cannot name an idea twice.');
    }
    seen.add(entry);
    ids.push(entry);
  }

  return { ok: true, value: ids };
}

/**
 * @param {unknown} value
 * @returns {Result<IdeaStatus>}
 */
export function validateStatus(value) {
  if (typeof value !== 'string' || !STATUS_SET.has(value)) {
    return invalid('invalid_status', 'status must be open, done or dropped.');
  }
  return { ok: true, value: /** @type {IdeaStatus} */ (value) };
}

/**
 * Validate a POST /api/ideas body. Tags are optional and are written with the
 * idea itself, so a capture with a tag is one write, never a create and then a
 * patch that a reload could come between.
 *
 * @param {unknown} input
 * @returns {Result<{ title: string, body: string, tags: string[] }>}
 */
export function validateCreate(input) {
  if (!isRecord(input)) {
    return invalid('invalid_body', 'Expected a JSON object.');
  }

  const title = validateTitle(input.title);
  if (!title.ok) return title;

  let body = '';
  if (Object.prototype.hasOwnProperty.call(input, 'body')) {
    const validated = validateBody(input.body);
    if (!validated.ok) return validated;
    body = validated.value;
  }

  let tags = [];
  if (Object.prototype.hasOwnProperty.call(input, 'tags')) {
    const validated = validateTags(input.tags);
    if (!validated.ok) return validated;
    tags = validated.value;
  }

  return { ok: true, value: { title: title.value, body, tags } };
}

/**
 * Apply a PATCH /api/ideas/:id body to the idea's current values.
 *
 * @param {Idea} current
 * @param {unknown} input
 * @returns {Result<{
 *   title: string,
 *   body: string,
 *   status: IdeaStatus,
 *   actionTaken: string,
 *   titleChanged: boolean,
 *   bodyChanged: boolean,
 *   statusChanged: boolean,
 *   actionChanged: boolean,
 * }>}
 */
export function validatePatch(current, input) {
  if (!isRecord(input)) {
    return invalid('invalid_body', 'Expected a JSON object.');
  }

  const has = (key) => Object.prototype.hasOwnProperty.call(input, key);
  const hasTitle = has('title');
  const hasBody = has('body');
  const hasStatus = has('status');
  const hasAction = has('actionTaken');
  const hasTags = has('tags');
  const hasReason = has('reason');
  if (!hasTitle && !hasBody && !hasStatus && !hasAction && !hasTags) {
    return invalid(
      'invalid_patch',
      'Send title, body, status, actionTaken or tags.',
    );
  }

  let title = current.title;
  if (hasTitle) {
    const validated = validateTitle(input.title);
    if (!validated.ok) return validated;
    title = validated.value;
  }

  let body = current.body;
  if (hasBody) {
    const validated = validateBody(input.body);
    if (!validated.ok) return validated;
    body = validated.value;
  }

  let status = current.status;
  if (hasStatus) {
    const validated = validateStatus(input.status);
    if (!validated.ok) return validated;
    status = validated.value;
  }

  let actionTaken = current.actionTaken;
  if (hasAction) {
    const validated = validateActionTaken(input.actionTaken);
    if (!validated.ok) return validated;
    actionTaken = validated.value;
  }

  let tags = current.tags;
  if (hasTags) {
    const validated = validateTags(input.tags);
    if (!validated.ok) return validated;
    tags = validated.value;
  }

  // A drop needs a reason. It is kept in the event payload and in
  // `drop_reason`; reopening clears the projection and leaves the log.
  const dropping = status === 'dropped' && status !== current.status;
  let reason = '';
  if (hasReason || dropping) {
    const validated = validateDropReason(input.reason);
    if (!validated.ok) return validated;
    reason = validated.value;
  }
  if (dropping && reason.length === 0) {
    return invalid('invalid_reason', 'Dropping an idea needs a reason.');
  }

  return {
    ok: true,
    value: {
      title,
      body,
      status,
      actionTaken,
      tags,
      reason,
      titleChanged: title !== current.title,
      bodyChanged: body !== current.body,
      statusChanged: status !== current.status,
      actionChanged: actionTaken !== current.actionTaken,
      tagsChanged: !sameTags(tags, current.tags),
    },
  };
}

/**
 * Validate a POST /api/ideas/:id/pick body. `startMin` is optional: without
 * it the service chooses the first free slot, which is what the panel asks for.
 *
 * @param {unknown} input
 * @returns {Result<{ day: string, startMin: number | null }>}
 */
export function validatePick(input) {
  if (!isRecord(input)) {
    return invalid('invalid_body', 'Expected a JSON object.');
  }
  if (!isDayKey(input.day)) {
    return invalid('invalid_day', 'day must be a day key such as 2026-12-04.');
  }

  const hasStart = Object.prototype.hasOwnProperty.call(input, 'startMin');
  if (!hasStart) {
    return { ok: true, value: { day: /** @type {string} */ (input.day), startMin: null } };
  }

  const startMin = input.startMin;
  if (typeof startMin !== 'number' || !Number.isInteger(startMin)) {
    return invalid('invalid_range', 'startMin must be a whole number.');
  }
  const range = validateRange(startMin, startMin + CANDIDATE_DURATION_MINUTES);
  if (!range.ok) return range;

  return {
    ok: true,
    value: { day: /** @type {string} */ (input.day), startMin: range.value.startMin },
  };
}

/**
 * The first free candidate slot: a 30-minute window on the fifteen-minute
 * grid, starting at 09:00 at the earliest. Returns null when the day is full.
 *
 * @param {ReadonlyArray<{ startMin: number, endMin: number }>} blocks
 * @param {number} [fromMin]
 * @param {number} [durationMinutes]
 * @returns {number | null}
 */
export function firstFreeCandidateStart(
  blocks,
  fromMin = CANDIDATE_FIRST_START_MIN,
  durationMinutes = CANDIDATE_DURATION_MINUTES,
) {
  const ordered = [...blocks].sort((a, b) => a.startMin - b.startMin);
  const latest = DAY_MINUTES - durationMinutes;
  const first = Math.ceil(fromMin / GRID_MINUTES) * GRID_MINUTES;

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
 * A status the database should never hold. The CHECK constraint is the first
 * line of defence; if one still reaches the read path, the read fails loudly
 * instead of quietly reopening the idea.
 *
 * @param {Record<string, unknown>} row
 * @returns {IdeaStatus}
 */
function toStatus(row) {
  const status = String(row.status);
  if (!STATUS_SET.has(status)) {
    throw new Error(`Corrupt idea ${String(row.id)}: unknown status "${status}"`);
  }
  return /** @type {IdeaStatus} */ (status);
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function parseTags(value) {
  if (typeof value !== 'string' || value.length === 0) return [];
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((tag) => typeof tag === 'string');
  } catch {
    // A projection row whose tags are not the JSON this build writes reads as
    // untagged rather than throwing the whole list away.
    return [];
  }
}

/**
 * @param {readonly string[]} a
 * @param {readonly string[]} b
 * @returns {boolean}
 */
function sameTags(a, b) {
  if (a.length !== b.length) return false;
  return a.every((tag, index) => tag.toLowerCase() === (b[index] ?? '').toLowerCase());
}

/**
 * @param {Record<string, unknown>} row
 * @param {IdeaPick[]} picks
 * @returns {Idea}
 */
function toIdea(row, picks) {
  return {
    id: String(row.id),
    title: String(row.title),
    body: String(row.body),
    status: toStatus(row),
    actionTaken: String(row.action_taken),
    qOrder: Number(row.q_order ?? 0),
    tags: parseTags(row.tags),
    dropReason:
      row.drop_reason === null || row.drop_reason === undefined
        ? null
        : String(row.drop_reason),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    droppedAt: row.dropped_at === null || row.dropped_at === undefined ? null : String(row.dropped_at),
    picks,
  };
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} ideaId
 * @returns {IdeaPick[]}
 */
function readPicks(db, ideaId) {
  const rows = db
    .prepare(
      `SELECT id, day, start_min, end_min
         FROM blocks
        WHERE idea_id = ?
        ORDER BY day, start_min, id`,
    )
    .all(ideaId);

  return rows.map((row) => ({
    blockId: String(row.id),
    day: String(row.day),
    startMin: Number(row.start_min),
    endMin: Number(row.end_min),
  }));
}

const SELECT_IDEA = `SELECT id, title, body, status, action_taken, q_order, tags, drop_reason,
                            created_at, updated_at, dropped_at
                       FROM ideas`;

/**
 * Read ideas in queue order, Q1 first. `status: null` reads every idea,
 * including dropped ones; the panel filters by status and tag on screen and
 * says how many it hid.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ status?: IdeaStatus | null }} [options]
 * @returns {Idea[]}
 */
export function readIdeas(db, options = {}) {
  const status = options.status ?? null;
  const rows = db
    .prepare(
      `${SELECT_IDEA}
        WHERE (? IS NULL OR status = ?)
        ORDER BY q_order, created_at DESC, id`,
    )
    .all(status, status);

  return rows.map((row) =>
    toIdea(
      /** @type {Record<string, unknown>} */ (row),
      readPicks(db, String(row.id)),
    ),
  );
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @returns {Idea | null}
 */
export function findIdea(db, id) {
  const row = db.prepare(`${SELECT_IDEA} WHERE id = ?`).get(id);
  if (!row) return null;
  return toIdea(/** @type {Record<string, unknown>} */ (row), readPicks(db, id));
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @param {string} title
 * @param {string} body
 * @param {string} status
 * @param {string} actionTaken
 * @param {string} createdAt
 * @param {string} updatedAt
 * @param {string | null} droppedAt
 */
function insertIdeaRow(
  db,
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
) {
  db.prepare(
    `INSERT INTO ideas
       (id, title, body, status, action_taken, q_order, tags, drop_reason,
        created_at, updated_at, dropped_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    title,
    body,
    status,
    actionTaken,
    qOrder,
    JSON.stringify(tags),
    dropReason,
    createdAt,
    updatedAt,
    droppedAt,
  );
}

/**
 * The next free queue slot. A new idea joins the end of the queue; a reorder
 * later can move it.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {number}
 */
function nextQueueOrder(db) {
  const row = db.prepare('SELECT coalesce(max(q_order), -1) + 1 AS next FROM ideas').get();
  return Number(row ? row.next : 0);
}

/**
 * Append idea_created and insert the projection row in one transaction.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {unknown} input
 * @param {Date} [now]
 * @returns {{ ok: true, idea: Idea } | { ok: false, error: string, detail: string, status?: number }}
 */
export function createIdea(db, input, now = new Date()) {
  const validated = validateCreate(input);
  if (!validated.ok) return validated;

  const id = randomUUID();
  const at = now.toISOString();
  const { title, body, tags } = validated.value;

  transact(db, () => {
    appendEvent(db, {
      at,
      day: dayOf(now),
      type: 'idea_created',
      payload: { ideaId: id, title, body },
    });
    insertIdeaRow(db, id, title, body, 'open', '', nextQueueOrder(db), tags, null, at, at, null);
    // The event vocabulary says a tag change is its own event, and the
    // projection is rebuilt from the log: without this the tag would live only
    // in the row and a rebuild would lose it. Both events commit together.
    if (tags.length > 0) {
      appendEvent(db, {
        at,
        day: dayOf(now),
        type: 'idea_tags_changed',
        payload: { ideaId: id, from: [], to: tags },
      });
    }
  });

  const idea = findIdea(db, id);
  if (!idea) return invalid('not_found', 'The idea was written but cannot be read.');
  return { ok: true, idea };
}

/**
 * Edit an idea. A patch that changes text, status, tags and the action line
 * writes one event per kind of fact, all in the same transaction. Dropping
 * records the reason and the event's timestamp as `droppedAt`; reopening
 * clears both from the projection, and the log keeps every fact.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @param {unknown} patch
 * @param {Date} [now]
 * @returns {{ ok: true, idea: Idea } | { ok: false, error: string, detail: string, status?: number } | null}
 */
export function updateIdea(db, id, patch, now = new Date()) {
  const current = findIdea(db, id);
  if (!current) return null;

  const validated = validatePatch(current, patch);
  if (!validated.ok) return validated;

  const next = validated.value;
  if (
    !next.titleChanged &&
    !next.bodyChanged &&
    !next.statusChanged &&
    !next.actionChanged &&
    !next.tagsChanged
  ) {
    return { ok: true, idea: current };
  }

  const at = now.toISOString();
  const day = dayOf(now);

  transact(db, () => {
    if (next.titleChanged || next.bodyChanged) {
      appendEvent(db, {
        at,
        day,
        type: 'idea_edited',
        payload: {
          ideaId: current.id,
          from: { title: current.title, body: current.body },
          to: { title: next.title, body: next.body },
        },
      });
    }

    if (next.statusChanged) {
      /** @type {{ ideaId: string, from: IdeaStatus, to: IdeaStatus, reason?: string }} */
      const payload = { ideaId: current.id, from: current.status, to: next.status };
      if (next.status === 'dropped') payload.reason = next.reason;
      appendEvent(db, {
        at,
        day,
        type: 'idea_status_changed',
        payload,
      });
    }

    if (next.tagsChanged) {
      appendEvent(db, {
        at,
        day,
        type: 'idea_tags_changed',
        payload: { ideaId: current.id, from: current.tags, to: next.tags },
      });
    }

    if (next.actionChanged) {
      appendEvent(db, {
        at,
        day,
        type: 'idea_action_taken',
        payload: { ideaId: current.id, from: current.actionTaken, to: next.actionTaken },
      });
    }

    const droppedAt =
      next.status === 'dropped'
        ? next.statusChanged
          ? at
          : current.droppedAt
        : null;
    const dropReason =
      next.status === 'dropped' ? (next.statusChanged ? next.reason : current.dropReason) : null;

    db.prepare(
      `UPDATE ideas
          SET title = ?, body = ?, status = ?, action_taken = ?, tags = ?,
              drop_reason = ?, updated_at = ?, dropped_at = ?
        WHERE id = ?`,
    ).run(
      next.title,
      next.body,
      next.status,
      next.actionTaken,
      JSON.stringify(next.tags),
      dropReason,
      at,
      droppedAt,
      current.id,
    );
  });

  const idea = findIdea(db, id);
  if (!idea) return invalid('not_found', 'The idea was updated but cannot be read.');
  return { ok: true, idea };
}

/**
 * Pick an open idea into a day as a candidate block. One event
 * (`idea_picked`) carries the block and the idea it came from, so the day
 * projection and the idea's picks are rebuilt from the same fact.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @param {unknown} input
 * @param {Date} [now]
 * @returns {{
 *   ok: true,
 *   idea: Idea,
 *   block: { id: string, taskId: null, ideaId: string, day: string, startMin: number, endMin: number, title: string, conflict: boolean },
 * } | { ok: false, error: string, detail: string, status?: number } | null}
 */
export function pickIdea(db, id, input, now = new Date()) {
  const idea = findIdea(db, id);
  if (!idea) return null;

  if (idea.status !== 'open') {
    return invalid(
      'idea_not_open',
      'Only an open idea can be picked into the day.',
      409,
    );
  }

  const validated = validatePick(input);
  if (!validated.ok) return validated;

  const { day, startMin: requestedStart } = validated.value;
  // Refuse before looking for a slot: a sealed day is the reason, not "no
  // room", even when it happens to be full.
  if (isDaySealed(db, day)) return sealedDayFailure(day);
  if (isDayMarkedOff(db, day)) return markedOffDayFailure(day);

  const existing = db
    .prepare('SELECT start_min, end_min FROM blocks WHERE day = ?')
    .all(day)
    .map((row) => ({ startMin: Number(row.start_min), endMin: Number(row.end_min) }));

  let startMin = requestedStart;
  if (startMin === null) {
    startMin = firstFreeCandidateStart(existing);
    if (startMin === null) {
      return invalid(
        'no_slot',
        'No free 30-minute slot from 09:00. Move a block, then pick again.',
        409,
      );
    }
  }

  const range = validateRange(startMin, startMin + CANDIDATE_DURATION_MINUTES);
  if (!range.ok) return range;

  const blockId = randomUUID();
  const at = now.toISOString();

  const written = transact(db, () => {
    // Picking an idea puts a block on the day, so a sealed day refuses it.
    if (isDaySealed(db, day)) return sealedDayFailure(day);
    if (isDayMarkedOff(db, day)) return markedOffDayFailure(day);

    appendEvent(db, {
      at,
      day,
      type: 'idea_picked',
      payload: {
        ideaId: idea.id,
        blockId,
        day,
        startMin: range.value.startMin,
        endMin: range.value.endMin,
        title: idea.title,
      },
    });
    db.prepare(
      `INSERT INTO blocks (id, task_id, idea_id, day, start_min, end_min, title)
       VALUES (?, NULL, ?, ?, ?, ?, ?)`,
    ).run(blockId, idea.id, day, range.value.startMin, range.value.endMin, idea.title);

    return { ok: /** @type {true} */ (true) };
  });
  if (!written.ok) return written;

  return {
    ok: true,
    idea: findIdea(db, idea.id) ?? idea,
    block: {
      id: blockId,
      taskId: null,
      ideaId: idea.id,
      day,
      startMin: range.value.startMin,
      endMin: range.value.endMin,
      title: idea.title,
      conflict: existing.some(
        (block) => block.startMin < range.value.endMin && range.value.startMin < block.endMin,
      ),
    },
  };
}

/**
 * Move an idea in the queue. The body carries the whole queue in order, so a
 * move is one `idea_reordered` event and one write, and replay restores the
 * exact order. Every idea must be named exactly once: a partial queue would
 * make the order ambiguous. A body that already matches writes nothing.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {unknown} input
 * @param {Date} [now]
 * @returns {{ ok: true, ideas: Idea[] } | { ok: false, error: string, detail: string, status?: number }}
 */
export function reorderIdeas(db, input, now = new Date()) {
  const validated = validateReorder(input);
  if (!validated.ok) return validated;

  const ideas = readIdeas(db);
  const currentOrder = ideas.map((idea) => idea.id);
  const nextOrder = validated.value;

  if (nextOrder.length !== currentOrder.length) {
    return invalid(
      'invalid_order',
      'order must name every idea exactly once.',
      409,
    );
  }
  const known = new Set(currentOrder);
  if (!nextOrder.every((id) => known.has(id))) {
    return invalid(
      'invalid_order',
      'order names an idea that does not exist.',
      409,
    );
  }
  if (nextOrder.every((id, index) => id === currentOrder[index])) {
    return { ok: true, ideas };
  }

  const at = now.toISOString();
  const day = dayOf(now);

  transact(db, () => {
    appendEvent(db, {
      at,
      day,
      type: 'idea_reordered',
      payload: { order: nextOrder },
    });
    const update = db.prepare(
      'UPDATE ideas SET q_order = ?, updated_at = ? WHERE id = ?',
    );
    nextOrder.forEach((id, index) => update.run(index, at, id));
  });

  return { ok: true, ideas: readIdeas(db) };
}

/**
 * Rebuild the whole ideas projection from the log. The projection is a cache:
 * emptying it and replaying must restore every idea, including dropped ones,
 * their drop times and reasons, their tags and the queue order. Candidate
 * blocks belong to the day projection, so `idea_picked` is understood here but
 * does not touch `ideas`.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {{ ok: true, value: number }}
 */
export function rebuildIdeas(db) {
  return transact(db, () => {
    db.prepare('DELETE FROM ideas').run();

    const events = db
      .prepare(
        `SELECT at, type, payload
           FROM events
          WHERE type IN (
            'idea_created',
            'idea_edited',
            'idea_status_changed',
            'idea_action_taken',
            'idea_tags_changed',
            'idea_reordered'
          )
          ORDER BY COALESCE(hlc, at), id`,
      )
      .all();

    const updateText = db.prepare(
      'UPDATE ideas SET title = ?, body = ?, updated_at = ? WHERE id = ?',
    );
    const updateStatus = db.prepare(
      'UPDATE ideas SET status = ?, updated_at = ?, dropped_at = ?, drop_reason = ? WHERE id = ?',
    );
    const updateAction = db.prepare(
      'UPDATE ideas SET action_taken = ?, updated_at = ? WHERE id = ?',
    );
    const updateTags = db.prepare(
      'UPDATE ideas SET tags = ?, updated_at = ? WHERE id = ?',
    );
    const updateOrder = db.prepare(
      'UPDATE ideas SET q_order = ?, updated_at = ? WHERE id = ?',
    );

    let replayed = 0;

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

      // A reorder names the whole queue, not one idea; every other event names
      // the idea it is about.
      if (type === 'idea_reordered') {
        const order = validateReorder(payload);
        if (!order.ok) continue;
        const existingRows = db
          .prepare('SELECT id FROM ideas ORDER BY created_at, id')
          .all()
          .map((row) => String(row.id));
        const existingSet = new Set(existingRows);
        /** @type {string[]} */
        const ordered = [];
        const seen = new Set();
        for (const id of order.value) {
          if (existingSet.has(id) && !seen.has(id)) {
            ordered.push(id);
            seen.add(id);
          }
        }
        // Any ideas created concurrently offline and absent from this snapshot
        // append deterministically at the end sorted by (created_at, id).
        for (const id of existingRows) {
          if (!seen.has(id)) ordered.push(id);
        }
        ordered.forEach((id, index) => updateOrder.run(index, at, id));
        replayed += 1;
        continue;
      }

      const ideaId = payload.ideaId;
      if (typeof ideaId !== 'string') continue;

      if (type === 'idea_created') {
        const title = validateTitle(payload.title);
        if (!title.ok) continue;
        const body = validateBody(payload.body);
        if (!body.ok) continue;

        db.prepare(
          `INSERT OR IGNORE INTO ideas
             (id, title, body, status, action_taken, q_order, tags, drop_reason,
              created_at, updated_at, dropped_at)
           VALUES (?, ?, ?, 'open', '', ?, '[]', NULL, ?, ?, NULL)`,
        ).run(ideaId, title.value, body.value, nextQueueOrder(db), at, at);
        replayed += 1;
        continue;
      }

      if (type === 'idea_edited') {
        const to = payload.to;
        if (!isRecord(to)) continue;
        const title = validateTitle(to.title);
        if (!title.ok) continue;
        const body = validateBody(to.body);
        if (!body.ok) continue;

        updateText.run(title.value, body.value, at, ideaId);
        replayed += 1;
        continue;
      }

      if (type === 'idea_status_changed') {
        const status = validateStatus(payload.to);
        if (!status.ok) continue;
        const reason = validateDropReason(payload.reason);
        if (!reason.ok) continue;

        updateStatus.run(
          status.value,
          at,
          status.value === 'dropped' ? at : null,
          status.value === 'dropped' ? reason.value : null,
          ideaId,
        );
        replayed += 1;
        continue;
      }

      if (type === 'idea_action_taken') {
        const action = validateActionTaken(payload.to);
        if (!action.ok) continue;

        updateAction.run(action.value, at, ideaId);
        replayed += 1;
        continue;
      }

      if (type === 'idea_tags_changed') {
        const tags = validateTags(payload.to);
        if (!tags.ok) continue;

        updateTags.run(JSON.stringify(tags.value), at, ideaId);
        replayed += 1;
      }
    }

    return { ok: true, value: replayed };
  });
}
