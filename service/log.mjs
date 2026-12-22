import { MAX_ANNOTATION_LENGTH, collapse, validateAnnotation } from './annotation.mjs';
import { DAY_START_HOUR, dayBounds, isDayKey } from './day.mjs';
import { appendEvent, transact } from './events.mjs';
import { isDaySealed } from './seal.mjs';
import { findAutoClosedSessions } from './sessions.mjs';

// The annotation line's rule lives in its own module so the page can enforce
// the same cap and the same sentence without loading the Log's reading code.
// A service caller keeps this one import for the whole Log.
export { MAX_ANNOTATION_LENGTH, validateAnnotation };

/**
 * The Log: the day's events in time order, each read as a sentence, with one
 * optional annotation line attached to any event.
 *
 * Events are read, never rewritten (ADR 0001). An annotation is therefore a
 * new event, `event_annotated`, that names the event it is about; the original
 * row is not touched, and no column on it is updated. The day's log is the
 * record of what happened, not a statement of what was planned.
 *
 * Ordering is `COALESCE(hlc, at)`, then event `id`, so every device reads the
 * exact same chronological order regardless of insertion order (ADR 0010).
 */

export const ANNOTATION_EVENT = 'event_annotated';

/**
 * Events legitimately appended on a sealed day (ADR 0001). Any other event
 * whose order key falls strictly after the day's `day_sealed` event arrived
 * from an offline device and is kept and flagged in the Activity Log.
 */
const POST_SEAL_ALLOWED_EVENTS = new Set([
  'day_sealed',
  'event_annotated',
  'session_stopped',
  'block_missed',
  'backlog_note_written',
  'block_completed',
  'block_dropped',
]);

const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A non-empty string, trimmed. Anything else is not a fact worth printing.
 *
 * @param {unknown} value
 * @returns {string | null}
 */
function str(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function whole(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : null;
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

/**
 * A readable fragment, capped so one long title cannot turn the log into a
 * paragraph. The cap is display-only; stored text keeps its whole value.
 *
 * @param {string} text
 * @param {number} [max]
 * @returns {string}
 */
function clip(text, max = 120) {
  const clean = collapse(text);
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/**
 * Quote a name for a sentence, or use a plain noun when the name is unknown.
 *
 * @param {string | null} name
 * @param {string} fallback
 * @returns {string}
 */
function named(name, fallback) {
  return name === null ? fallback : `"${clip(name, 80)}"`;
}

/**
 * Wall-clock label for a block offset, which is minutes since midnight. Offset
 * 1440 is the next midnight, exactly like the grid (`formatDayMinutes`).
 *
 * @param {number} minutesSinceDayStart
 * @returns {string}
 */
function blockClock(minutesSinceDayStart) {
  const absolute = DAY_START_HOUR * 60 + Math.floor(minutesSinceDayStart);
  return `${pad2(Math.floor(absolute / 60) % 24)}:${pad2(absolute % 60)}`;
}

/**
 * A block's window as `09:00–10:00`, or null when either edge is corrupt.
 *
 * @param {unknown} startMin
 * @param {unknown} endMin
 * @returns {string | null}
 */
function windowLabel(startMin, endMin) {
  const start = whole(startMin);
  const end = whole(endMin);
  if (start === null || end === null) return null;
  return `${blockClock(start)}–${blockClock(end)}`;
}

/**
 * A duration a person can scan: `34m`, `1h`, `2h 15m`. Same words as the
 * coverage module, kept here because the service has no TypeScript to import.
 *
 * @param {number} minutes
 * @returns {string}
 */
function durationLabel(minutes) {
  const total = Math.max(0, Math.round(minutes));
  const hours = Math.floor(total / 60);
  const rest = total % 60;
  if (hours === 0) return `${rest}m`;
  if (rest === 0) return `${hours}h`;
  return `${hours}h ${rest}m`;
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function minutesBetween(value) {
  if (!isRecord(value)) return null;
  const started = Date.parse(/** @type {string} */ (value.startedAt));
  const stopped = Date.parse(/** @type {string} */ (value.stoppedAt));
  if (!Number.isFinite(started) || !Number.isFinite(stopped)) return null;
  return Math.max(0, Math.round((stopped - started) / 60_000));
}

/**
 * @param {unknown} markdown
 * @returns {number}
 */
function wordCount(markdown) {
  if (typeof markdown !== 'string') return 0;
  const matches = markdown.match(/\S+/g);
  return matches === null ? 0 : matches.length;
}

/**
 * The fallback sentence for a type this build does not know. It states the
 * type in words and never prints JSON, so a newer event still reads as a fact.
 *
 * @param {string} type
 * @returns {string}
 */
/**
 * A day key as a short local date: `2026-12-06` becomes `6 Dec`. An unreadable
 * key is left as it is rather than rendered as an invented date.
 *
 * @param {unknown} value
 * @returns {string | null}
 */
function dayLabel(value) {
  const key = str(value);
  if (key === null) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!match) return key;
  const month = MONTHS[Number(match[2]) - 1];
  return month === undefined ? key : `${Number(match[3])} ${month}`;
}

function fallbackSentence(type) {
  const words = type.replace(/_/g, ' ').trim();
  return words.length === 0 ? 'Recorded an event' : `Recorded ${words}`;
}

/**
 * The Block or the Habit a fact belongs to, named as the row's own sentence
 * names it. A fact may carry an id (a session names its block, a tick names its
 * habit, a resolved backlog item names both its item and its block) or the
 * title it was written with (a block creation, a queued urgent block). Every id
 * it carries is looked up before any written text is trusted.
 *
 * Written text is a name only where the payload holds one. A note's body is
 * prose, not a name: a `backlog_note_written` whose item is not in the
 * projection has no subject, and says so with null rather than printing the
 * note as if it were the item's title.
 *
 * @param {string} type
 * @param {Record<string, unknown>} facts
 * @param {Lookups} lookups
 * @returns {{ kind: 'block' | 'habit', label: string } | null}
 */
function subjectOf(type, facts, lookups) {
  /**
   * The name a Block carries now, from the first id that resolves. The backlog
   * projection keeps an item's title across days and under both of its ids, so
   * a fact written on a later day still names the block it is about.
   *
   * @param {unknown[]} ids
   * @param {unknown} [title] The name this fact was written with, when it has one.
   * @returns {string | null}
   */
  const blockName = (ids, title) => {
    for (const id of ids) {
      const key = str(id);
      if (key === null) continue;
      const known = str(
        lookups.blocks.get(key) ??
          lookups.backlog.get(key) ??
          lookups.ideas?.get(key) ??
          null,
      );
      if (known !== null) return known;
    }
    return str(title);
  };

  /**
   * @param {unknown[]} ids
   * @param {unknown} [title]
   * @returns {string | null}
   */
  const habitName = (ids, title) => {
    for (const id of ids) {
      const key = str(id);
      if (key === null) continue;
      const known = str(lookups.habits.get(key) ?? null);
      if (known !== null) return known;
    }
    return str(title);
  };

  /**
   * @param {string | null} label
   * @returns {{ kind: 'block' | 'habit', label: string } | null}
   */
  const block = (label) => (label === null ? null : { kind: /** @type {const} */ ('block'), label });
  /**
   * @param {string | null} label
   * @returns {{ kind: 'block' | 'habit', label: string } | null}
   */
  const habit = (label) => (label === null ? null : { kind: /** @type {const} */ ('habit'), label });

  switch (type) {
    // A block's own facts carry the title they were written with.
    case 'block_created':
    case 'block_moved':
    case 'block_resized':
    case 'block_renamed':
    case 'block_removed':
    case 'block_restored':
    case 'block_missed':
    case 'block_interrupted':
    case 'block_rescheduled':
    case 'urgent_queued':
    case 'urgent_started':
      return block(blockName([facts.blockId, facts.backlogId], facts.title ?? facts.to));

    // A resolved or annotated backlog item carries no title of its own: the
    // queue's projection is the only source of its name.
    case 'backlog_note_written':
    case 'block_completed':
    case 'block_dropped':
      return block(blockName([facts.blockId, facts.backlogId], null));

    case 'session_started':
    case 'session_stopped':
      return block(blockName([facts.blockId], null));

    // Picking an idea puts a Block in the day, named after the idea it came
    // from. The block is looked up first; the pick carries the idea's title as
    // the name the fact itself was written with.
    case 'idea_picked':
      return block(blockName([facts.blockId, facts.ideaId], facts.title));

    case 'habit_created':
    case 'habit_renamed':
    case 'habit_retired':
    case 'habit_ticked':
    case 'habit_unticked':
      return habit(habitName([facts.habitId], facts.title ?? facts.to));

    default:
      return null;
  }
}

/**
 * @typedef {{
 *   blocks: Map<string, string>,
 *   ideas: Map<string, string>,
 *   backlog: Map<string, string>,
 *   habits: Map<string, string>,
 * }} Lookups
 */

/**
 * One event as a readable sentence. Every branch is defensive: a row written
 * by an older build, or a corrupt payload, still produces a sentence instead
 * of throwing and taking the whole log down with it.
 *
 * @param {string} type
 * @param {unknown} payload
 * @param {Lookups} lookups
 * @param {string | null} [eventDay] The day whose log holds this row. A
 *   cross-day move appends the same payload to both days; the row day is what
 *   tells the two sentences apart.
 * @returns {string}
 */
export function describeEvent(type, payload, lookups, eventDay = null) {
  const facts = isRecord(payload) ? payload : {};

  switch (type) {
    case 'block_created': {
      const title = named(str(facts.title), 'a block');
      const window = windowLabel(facts.startMin, facts.endMin);
      return window === null ? `Created ${title}` : `Created ${title}, ${window}`;
    }

    case 'block_moved':
    case 'block_resized': {
      const title = named(
        lookups.blocks.get(String(facts.blockId)) ?? str(facts.title),
        'a block',
      );
      const from = isRecord(facts.from)
        ? windowLabel(facts.from.startMin, facts.from.endMin)
        : null;
      const to = isRecord(facts.to) ? windowLabel(facts.to.startMin, facts.to.endMin) : null;
      const verb = type === 'block_moved' ? 'Moved' : 'Resized';

      // A cross-day move is written on both days. The source log reads as a
      // departure and the target log as an arrival, so neither page claims a
      // block left or landed on the wrong day.
      const fromDay =
        isRecord(facts.from) && isDayKey(facts.from.day) ? String(facts.from.day) : null;
      const toDay = isRecord(facts.to) && isDayKey(facts.to.day) ? String(facts.to.day) : null;
      if (
        type === 'block_moved' &&
        fromDay !== null &&
        toDay !== null &&
        fromDay !== toDay
      ) {
        const fromLabel = dayLabel(fromDay) ?? fromDay;
        const toLabel = dayLabel(toDay) ?? toDay;
        if (eventDay === fromDay) {
          return to === null
            ? `Moved ${title} to ${toLabel}`
            : `Moved ${title} to ${toLabel}, ${to}`;
        }
        return to === null
          ? `Moved ${title} in from ${fromLabel}`
          : `Moved ${title} in from ${fromLabel}, ${to}`;
      }

      if (from === null || to === null) return `${verb} ${title}`;
      return `${verb} ${title} from ${from} to ${to}`;
    }

    case 'block_renamed': {
      const from = named(str(facts.from), 'an untitled block');
      const to = named(str(facts.to), 'an untitled block');
      return `Renamed ${from} to ${to}`;
    }

    case 'block_removed': {
      const title = named(str(facts.title), 'a block');
      const window = windowLabel(facts.startMin, facts.endMin);
      return window === null ? `Removed ${title}` : `Removed ${title}, ${window}`;
    }

    case 'block_restored': {
      const title = named(str(facts.title), 'a block');
      const window = windowLabel(facts.startMin, facts.endMin);
      return window === null ? `Restored ${title}` : `Restored ${title}, ${window}`;
    }

    case 'session_started': {
      const title = named(
        lookups.blocks.get(String(facts.blockId)) ?? null,
        'a session',
      );
      return `Started ${title}`;
    }

    case 'session_stopped': {
      const title = named(
        lookups.blocks.get(String(facts.blockId)) ?? null,
        'a session',
      );
      const declared = whole(facts.durationMinutes);
      const minutes = declared ?? minutesBetween(facts);
      if (minutes === null) return `Stopped ${title}`;
      return `Stopped ${title} after ${durationLabel(minutes)}`;
    }

    case 'idea_created': {
      return `Added the idea ${named(str(facts.title), 'without a title')}`;
    }

    case 'idea_edited': {
      const from = isRecord(facts.from) ? facts.from : {};
      const to = isRecord(facts.to) ? facts.to : {};
      const oldTitle = str(from.title);
      const newTitle = str(to.title);
      const bodyChanged = typeof from.body === 'string' && from.body !== to.body;
      if (oldTitle !== null && newTitle !== null && oldTitle !== newTitle) {
        if (bodyChanged) return `Edited the idea to "${clip(newTitle, 80)}"`;
        return `Renamed the idea "${clip(oldTitle, 80)}" to "${clip(newTitle, 80)}"`;
      }
      return `Edited the idea ${named(
        lookups.ideas.get(String(facts.ideaId)) ?? newTitle,
        'without a title',
      )}`;
    }

    case 'idea_status_changed': {
      const title = named(
        lookups.ideas.get(String(facts.ideaId)) ?? null,
        'an idea',
      );
      const to = str(facts.to);
      if (to === 'done') return `Marked the idea ${title} done`;
      if (to === 'dropped') {
        const reason = str(facts.reason);
        return reason === null || reason.length === 0
          ? `Dropped the idea ${title}`
          : `Dropped the idea ${title}: ${clip(reason, 100)}`;
      }
      if (to === 'open') return `Reopened the idea ${title}`;
      return `Changed the idea ${title} to ${to ?? 'an unknown status'}`;
    }

    case 'idea_tags_changed': {
      const title = named(
        lookups.ideas.get(String(facts.ideaId)) ?? null,
        'an idea',
      );
      const to = Array.isArray(facts.to)
        ? facts.to.filter((tag) => typeof tag === 'string')
        : [];
      return to.length === 0
        ? `Removed the tags from the idea ${title}`
        : `Tagged the idea ${title}: ${clip(to.join(', '), 100)}`;
    }

    case 'idea_reordered': {
      const order = Array.isArray(facts.order) ? facts.order : [];
      return `Reordered the idea queue (${order.length} ${order.length === 1 ? 'idea' : 'ideas'})`;
    }

    case 'idea_action_taken': {
      const title = named(
        lookups.ideas.get(String(facts.ideaId)) ?? null,
        'an idea',
      );
      const action = str(facts.to);
      if (action === null) return `Cleared the action taken for the idea ${title}`;
      return `Recorded action taken for the idea ${title}: ${clip(action, 100)}`;
    }

    case 'idea_picked': {
      const title = named(
        lookups.ideas.get(String(facts.ideaId)) ?? str(facts.title),
        'an idea',
      );
      const window = windowLabel(facts.startMin, facts.endMin);
      return window === null
        ? `Picked the idea ${title} into the day`
        : `Picked the idea ${title} into ${window}`;
    }

    case 'note_written': {
      const words = wordCount(facts.markdown);
      const title = str(facts.title);
      const count = words === 0 ? 'empty' : `${words} ${words === 1 ? 'word' : 'words'}`;
      if (title === null) {
        return words === 0
          ? "Wrote the day's note (empty)"
          : `Wrote the day's note (${count})`;
      }
      return `Wrote the note "${clip(title, 80)}" (${count})`;
    }

    case 'note_created': {
      const words = wordCount(facts.markdown);
      const title = str(facts.title);
      const count = words === 0 ? 'empty' : `${words} ${words === 1 ? 'word' : 'words'}`;
      return title === null
        ? `Added a note (${count})`
        : `Added the note "${clip(title, 80)}" (${count})`;
    }

    case 'note_deleted': {
      const title = str(facts.title);
      return title === null ? 'Deleted a note' : `Deleted the note "${clip(title, 80)}"`;
    }

    case 'day_sealed':
      return 'Sealed the day';

    case 'day_marked_off':
      return 'Marked day as off';

    case 'day_unmarked_off':
      return 'Resumed day';

    case 'block_missed':
    case 'block_interrupted': {
      const title = named(str(facts.title), 'a block');
      const window = windowLabel(facts.startMin, facts.endMin);
      const verb = type === 'block_missed' ? 'Missed' : 'Interrupted';
      return window === null ? `${verb} ${title}` : `${verb} ${title}, ${window}`;
    }

    case 'backlog_note_written': {
      const title = named(
        lookups.backlog?.get(String(facts.blockId)) ??
          lookups.backlog?.get(String(facts.backlogId)) ??
          null,
        'a backlog item',
      );
      const note = str(facts.to);
      return note === null
        ? `Cleared the backlog note for ${title}`
        : `Noted the backlog item ${title}: ${clip(note, 100)}`;
    }

    case 'block_rescheduled': {
      const title = named(str(facts.title), 'a block');
      const window = windowLabel(facts.startMin, facts.endMin);
      const day = dayLabel(facts.day);
      if (day === null) return window === null ? `Rescheduled ${title}` : `Rescheduled ${title} to ${window}`;
      return window === null
        ? `Rescheduled ${title} to ${day}`
        : `Rescheduled ${title} to ${day}, ${window}`;
    }

    case 'block_completed': {
      const title = named(
        lookups.backlog?.get(String(facts.blockId)) ??
          lookups.backlog?.get(String(facts.backlogId)) ??
          null,
        'a backlog item',
      );
      return facts.late === true ? `Completed ${title} late` : `Completed ${title}`;
    }

    case 'block_dropped': {
      const title = named(
        lookups.backlog?.get(String(facts.blockId)) ??
          lookups.backlog?.get(String(facts.backlogId)) ??
          null,
        'a backlog item',
      );
      const reason = str(facts.reason);
      return reason === null
        ? `Dropped ${title} from the backlog`
        : `Dropped ${title}: ${clip(reason, 100)}`;
    }

    case 'habit_created': {
      return `Added the habit ${named(str(facts.title), 'without a name')}`;
    }

    case 'habit_renamed': {
      const from = named(str(facts.from), 'an unnamed habit');
      const to = named(str(facts.to), 'an unnamed habit');
      return `Renamed the habit ${from} to ${to}`;
    }

    case 'habit_retired': {
      const title = named(
        lookups.habits.get(String(facts.habitId)) ?? null,
        'a habit',
      );
      return `Retired the habit ${title}`;
    }

    case 'habit_ticked': {
      const title = named(
        lookups.habits.get(String(facts.habitId)) ?? null,
        'a habit',
      );
      return `Ticked ${title}`;
    }

    case 'habit_unticked': {
      const title = named(
        lookups.habits.get(String(facts.habitId)) ?? null,
        'a habit',
      );
      return `Unticked ${title}`;
    }

    case 'event_annotated': {
      const text = str(facts.text);
      return text === null ? 'Added a note' : clip(text, MAX_ANNOTATION_LENGTH);
    }

    case 'urgent_queued': {
      const title = named(str(facts.title), 'an urgent block');
      return `Queued ${title} behind the running session`;
    }

    case 'urgent_started': {
      const title = named(str(facts.title), 'a queued urgent block');
      if (facts.started === true) return `Started the queued ${title}`;
      const reason = str(facts.reason);
      if (reason === 'day_sealed') return `Could not start the queued ${title}: its day is sealed`;
      if (reason === 'block_missing') return `Could not start the queued ${title}: its block is gone`;
      return `Consumed the queued ${title} without starting it`;
    }

    default:
      return fallbackSentence(type);
  }
}

/**
 * A day-clock label for an event's instant. An event after midnight that
 * belongs to the previous day reads as its wall time with `afterMidnight` set,
 * so the page can say so. An instant outside the day — an annotation written
 * days later, a seal stamped at midnight — reads with its calendar date, because
 * pretending it sits inside the day would be a lie about when it happened.
 *
 * @param {string} at
 * @param {{ start: Date, end: Date }} bounds
 * @returns {{ timeLabel: string, afterMidnight: boolean, outOfDay: boolean }}
 */
function timeInfo(at, boundsStart, boundsEnd) {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) {
    return { timeLabel: '—', afterMidnight: false, outOfDay: true };
  }

  const time = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const ms = date.getTime();
  if (ms < boundsStart || ms >= boundsEnd) {
    return {
      timeLabel: `${date.getDate()} ${MONTHS[date.getMonth()] ?? ''} ${time}`.trim(),
      afterMidnight: false,
      outOfDay: true,
    };
  }

  return {
    timeLabel: time,
    afterMidnight: date.getHours() < DAY_START_HOUR,
    outOfDay: false,
  };
}

/**
 * @param {unknown} value
 * @returns {unknown}
 */
function parsePayload(value) {
  if (typeof value !== 'string') return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/**
 * Read one day's log. Reading is not a change: a sealed day reads normally,
 * and nothing here writes, updates or deletes a row.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 * @param {Date} [now]
 * @returns {{
 *   date: string,
 *   dayStart: string,
 *   dayEnd: string,
 *   sealed: boolean,
 *   entries: Array<{
 *     id: string,
 *     at: string,
 *     day: string,
 *     type: string,
 *     kind: 'system' | 'annotation',
 *     actor: 'user' | 'agent',
 *     timeLabel: string,
 *     afterMidnight: boolean,
 *     outOfDay: boolean,
 *     sentence: string,
 *     subject: { kind: 'block' | 'habit', label: string } | null,
 *     annotation: { id: string, at: string, text: string, timeLabel: string, afterMidnight: boolean, outOfDay: boolean } | null,
 *     target: { id: string, timeLabel: string, sentence: string } | null,
 *   }>,
 *   generatedAt: string,
 * }}
 */
export function readDayLog(db, dayKey, now = new Date()) {
  if (!isDayKey(dayKey)) {
    throw new TypeError(`Invalid day key: ${String(dayKey)}`);
  }

  const bounds = dayBounds(dayKey);
  const boundsStart = bounds.start.getTime();
  const boundsEnd = bounds.end.getTime();
  const rows = db
    .prepare(
      `SELECT id, at, hlc, day, type, payload
         FROM events
        WHERE day = ?
        ORDER BY COALESCE(hlc, at), id`,
    )
    .all(dayKey);

  // A block move, a resize and a session event name a block id, not a title:
  // the payload is geometry and spans. The projection supplies the name the
  // block carries now, which is the only name available. A block that is no
  // longer in the projection reads as "a block" rather than a made-up title.
  /** @type {Map<string, string>} */
  const blocks = new Map();
  for (const row of db.prepare('SELECT id, title FROM blocks WHERE day = ?').all(dayKey)) {
    blocks.set(String(row.id), String(row.title));
  }

  /** @type {Map<string, string>} */
  const ideas = new Map();
  for (const row of db.prepare('SELECT id, title FROM ideas').all()) {
    ideas.set(String(row.id), String(row.title));
  }

  // Backlog events written on the day the item was resolved name a block from
  // the day it was missed, which is not this day. The queue's projection keeps
  // the item's title across days, so a note, a late completion and a drop can
  // still read as the item they are about.
  /** @type {Map<string, string>} */
  const backlog = new Map();
  for (const row of db.prepare('SELECT id, block_id, title FROM backlog_items').all()) {
    backlog.set(String(row.id), String(row.title));
    backlog.set(String(row.block_id), String(row.title));
  }

  // A habit tick names a habit id, and a retired habit is still a habit with a
  // history. The projection keeps the name the log's sentence needs.
  /** @type {Map<string, string>} */
  const habits = new Map();
  for (const row of db.prepare('SELECT id, title FROM habits').all()) {
    habits.set(String(row.id), String(row.title));
  }

  /** @type {Lookups} */
  const lookups = { blocks, ideas, backlog, habits };

  /** @type {Array<any>} */
  const entries = [];
  /** @type {Map<string, string>} */
  const targetIds = new Map();
  /** @type {Map<string, string>} */
  const orderKeysById = new Map();
  let sealedOrderKey = null;
  let sealedEventId = null;
  let sealedAt = null;
  let sealedHasHlc = false;
  for (const row of rows) {
    if (String(row.type) === 'day_sealed' && sealedOrderKey === null) {
      const hlc = typeof row.hlc === 'string' && row.hlc.length > 0 ? row.hlc : null;
      sealedHasHlc = hlc !== null;
      sealedAt = String(row.at);
      sealedOrderKey = hlc ?? sealedAt;
      sealedEventId = String(row.id);
    }
  }
  for (const row of rows) {
    const type = String(row.type);
    const payload = parsePayload(row.payload);
    const at = String(row.at);
    const candidateHasHlc = typeof row.hlc === 'string' && row.hlc.length > 0;
    const orderKey = candidateHasHlc ? String(row.hlc) : at;
    const facts = isRecord(payload) ? payload : {};
    const info = timeInfo(at, boundsStart, boundsEnd);
    const kind = type === ANNOTATION_EVENT ? 'annotation' : 'system';
    const id = String(row.id);
    const rowDay = String(row.day);
    orderKeysById.set(id, orderKey);
    const sameMsLegacySeal = !sealedHasHlc && candidateHasHlc && at === sealedAt;
    const postSeal =
      sealedOrderKey !== null &&
      sealedEventId !== null &&
      !POST_SEAL_ALLOWED_EVENTS.has(type) &&
      (sameMsLegacySeal
        ? false
        : orderKey > sealedOrderKey || (orderKey === sealedOrderKey && id > sealedEventId));

    // Only an annotation names another event; a system fact names a block,
    // a session or an idea, not a log row.
    if (kind === 'annotation') {
      const targetId = str(facts.eventId);
      if (targetId !== null) targetIds.set(id, targetId);
    }

    const baseSentence = describeEvent(type, payload, lookups, rowDay);
    entries.push({
      id,
      at,
      day: rowDay,
      type,
      kind,
      actor: facts.actor === 'agent' ? 'agent' : 'user',
      ...(postSeal ? { postSeal: true } : {}),
      timeLabel: info.timeLabel,
      afterMidnight: info.afterMidnight,
      outOfDay: info.outOfDay,
      sentence: postSeal ? `${baseSentence} (recorded after seal)` : baseSentence,
      // The Block or Habit the fact belongs to, when it belongs to one: the
      // log row says what it is about, not only what was done.
      subject: subjectOf(type, facts, lookups),
      annotation: null,
      target: null,
    });
  }

  // Surface a read-only Activity Log notice whenever two genuinely open
  // sessions from offline devices forced `rebuildSessions` to auto-close the
  // earlier one (ADR 0010).
  const autoClosed = findAutoClosedSessions(db, dayKey);
  for (const notice of autoClosed) {
    const info = timeInfo(notice.closedAt, boundsStart, boundsEnd);
    const earlierLabel = named(blocks.get(notice.blockId) ?? null, 'a block');
    const winnerLabel = named(blocks.get(notice.supersededByBlockId) ?? null, 'another block');
    const noticeId = `notice:session-auto-close:${notice.sessionId}`;
    orderKeysById.set(noticeId, notice.closedAt);
    entries.push({
      id: noticeId,
      at: notice.closedAt,
      day: dayKey,
      type: 'session_auto_closed',
      kind: 'system',
      actor: 'user',
      timeLabel: info.timeLabel,
      afterMidnight: info.afterMidnight,
      outOfDay: info.outOfDay,
      sentence: `Earlier open session on ${earlierLabel} was auto-closed when ${winnerLabel} started concurrently`,
      subject: blocks.has(notice.blockId)
        ? { kind: 'block', label: blocks.get(notice.blockId) ?? '' }
        : null,
      annotation: null,
      target: null,
    });
  }
  if (autoClosed.length > 0) {
    entries.sort((left, right) => {
      const leftKey = orderKeysById.get(left.id) ?? left.at;
      const rightKey = orderKeysById.get(right.id) ?? right.at;
      if (leftKey !== rightKey) return leftKey < rightKey ? -1 : 1;
      if (left.id === right.id) return 0;
      return left.id < right.id ? -1 : 1;
    });
  }

  // Later annotations supersede earlier ones, because the rows are already in
  // `at`, insertion order. The target keeps the latest line; every annotation
  // remains its own row, so the log shows both.
  if (targetIds.size > 0) {
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    for (const entry of entries) {
      if (entry.kind !== 'annotation') continue;
      const targetId = targetIds.get(entry.id);
      if (targetId === undefined) continue;

      const target = byId.get(targetId);
      // A corrupt row may name itself, or an event that is not on this day.
      if (!target || target === entry) continue;

      entry.target = {
        id: target.id,
        timeLabel: target.timeLabel,
        sentence: target.sentence,
      };
      target.annotation = {
        id: entry.id,
        at: entry.at,
        text: entry.sentence,
        timeLabel: entry.timeLabel,
        afterMidnight: entry.afterMidnight,
        outOfDay: entry.outOfDay,
      };
    }
  }

  return {
    date: dayKey,
    dayStart: bounds.start.toISOString(),
    dayEnd: bounds.end.toISOString(),
    sealed: isDaySealed(db, dayKey),
    entries,
    generatedAt: now.toISOString(),
  };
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
 * The annotation a caller's own key already wrote, if it wrote one. The log is
 * scanned rather than indexed: an annotation row is rare and a day's events are
 * small, and a JSON column index would be a second schema to keep.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} annotationId
 * @returns {{ id: string, day: string } | null}
 */
function findAnnotation(db, annotationId) {
  const rows = db
    .prepare(`SELECT id, day, payload FROM events WHERE type = ?`)
    .all(ANNOTATION_EVENT);
  for (const row of rows) {
    const facts = parsePayload(row.payload);
    if (isRecord(facts) && facts.annotationId === annotationId) {
      return { id: String(row.id), day: String(row.day) };
    }
  }
  return null;
}

/**
 * Append an annotation event about an existing event. The target row is read
 * only; nothing on it is updated, including its unused `annotation` column.
 * The annotation's `day` is the target event's day, so an annotation written
 * later still belongs to the day whose record it explains.
 *
 * A caller that sends an `annotationId` gets the same answer twice: the second
 * ask finds the row the first one wrote. A timeout is not a failed write.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} eventId
 * @param {unknown} input
 * @param {Date} [now]
 * @returns {null | {
 *   ok: true, day: string, id: string, repeated?: boolean,
 * } | { ok: false, error: string, detail: string }}
 */
export function annotateEvent(db, eventId, input, now = new Date()) {
  const target = db
    .prepare('SELECT id, day FROM events WHERE id = ?')
    .get(eventId);
  if (!target) return null;

  const validated = validateAnnotation(input);
  if (!validated.ok) return validated;

  const day = String(target.day);
  if (!isDayKey(day)) {
    return invalid('invalid_day', 'The event does not carry a readable day.');
  }

  if (validated.annotationId !== null) {
    const earlier = findAnnotation(db, validated.annotationId);
    if (earlier !== null) {
      return { ok: /** @type {true} */ (true), day: earlier.day, id: earlier.id, repeated: true };
    }
  }

  const at = now.toISOString();
  const id = transact(db, () =>
    appendEvent(db, {
      at,
      day,
      type: ANNOTATION_EVENT,
      payload: {
        eventId: String(target.id),
        text: validated.value,
        ...(validated.annotationId === null ? {} : { annotationId: validated.annotationId }),
      },
    }),
  );

  return { ok: /** @type {true} */ (true), day, id };
}
