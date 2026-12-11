import type { LogEntry } from './api';
import { MAX_ANNOTATION_LENGTH } from '../service/annotation.mjs';

/**
 * The Log's own reading rules: which filter an event answers to, and how the
 * day's facts are grouped by the hour they happened in. Pure, so the drawer can
 * stay a surface and the rules can be tested without a DOM.
 *
 * Nothing here edits a fact. An event is put in a group and hidden or shown by
 * a filter; the row itself is never rewritten.
 *
 * The cap on an annotation line is the service's own constant, imported rather
 * than restated: one rule, one number, one error message.
 */

/** The four filters the drawer offers. `all` is the day as recorded. */
export type LogFilter = 'all' | 'sessions' | 'blocks' | 'habits';

/** The three that name a kind of fact. `all` names everything. */
export type LogKindFilter = Exclude<LogFilter, 'all'>;

export const LOG_FILTERS: ReadonlyArray<{ id: LogFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'sessions', label: 'Sessions' },
  { id: 'blocks', label: 'Blocks' },
  { id: 'habits', label: 'Habits' },
];

/** One line, the same cap the service enforces on the same text. */
export { MAX_ANNOTATION_LENGTH };

/**
 * The caller's own name for one annotation write. A retry of the same line
 * sends the same name, so a write that timed out on the page but committed in
 * the store answers with the row it already has instead of appending a second.
 */
export function newAnnotationId(): string {
  const cryptoApi = globalThis.crypto as Crypto | undefined;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    try {
      return cryptoApi.randomUUID();
    } catch {
      // `randomUUID` needs a secure context; the fallback is still unique
      // enough to name one page's write, and costs no dependency.
    }
  }
  return `a-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * The kind of fact an event answers to, or null when it answers to none of the
 * three — an idea, a note, a seal. A backlog item is a Block that did not
 * happen, and a queued urgent block is a Block waiting, so both read as Blocks.
 *
 * An annotation is itself an event, and answers for the event it explains: a
 * note about a session is a row in the Sessions filter, not a fourth kind.
 *
 * @param type The stored event type, such as `session_started`.
 * @param subject The Block or Habit the fact belongs to, when it belongs to one.
 * @param target The event an annotation names, when it is an annotation.
 * @param byId Every row in the day, for resolving a target.
 * @param seen The annotations already followed, so a corrupt snapshot that
 *   names its target in a cycle cannot recurse forever.
 */
export function filterGroupOf(
  type: string,
  subject: LogEntry['subject'],
  target: LogEntry['target'],
  byId: ReadonlyMap<string, LogEntry>,
  seen: ReadonlySet<string> = new Set<string>(),
): LogKindFilter | null {
  if (type === 'event_annotated') {
    if (target === null || seen.has(target.id)) return null;
    const explained = byId.get(target.id);
    if (!explained) return null;
    const next = new Set(seen);
    next.add(target.id);
    return filterGroupOf(explained.type, explained.subject, explained.target, byId, next);
  }

  if (type.startsWith('session_')) return 'sessions';
  if (type.startsWith('habit_')) return 'habits';
  if (type.startsWith('block_')) return 'blocks';
  if (type.startsWith('backlog_')) return 'blocks';
  if (type.startsWith('urgent_')) return 'blocks';
  // Picking an idea puts a Block in the day, so the fact is a Block's fact.
  if (type === 'idea_picked') return 'blocks';

  // A fact this build has no prefix for still says what it belongs to, and
  // that is the best answer available: the subject is written by the service.
  if (subject?.kind === 'block') return 'blocks';
  if (subject?.kind === 'habit') return 'habits';
  return null;
}

export interface FilteredLog {
  visible: LogEntry[];
  /** Rows the active filter hides. Always 0 under `all`, and always counted. */
  hidden: number;
}

/**
 * Apply one filter to the day. The hidden count is how many rows the filter
 * removed, so the drawer can say that the day is not the list on screen.
 */
export function filterLog(entries: readonly LogEntry[], filter: LogFilter): FilteredLog {
  if (filter === 'all') return { visible: [...entries], hidden: 0 };

  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const visible = entries.filter(
    (entry) => filterGroupOf(entry.type, entry.subject, entry.target, byId) === filter,
  );
  return { visible, hidden: entries.length - visible.length };
}

export interface LogHourGroup {
  /** Stable key for the group: `09:00`, or a full out-of-day label. */
  key: string;
  /** The hour's own clock, newest hour first. */
  label: string;
  entries: LogEntry[];
}

/** The service prints a dated label with the same three-letter months. */
const MONTH_LABELS = [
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

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * The hour a row belongs to, taken from the instant the service stamped on the
 * row rather than from the label it printed. `timeLabel` is a display string:
 * an out-of-day row carries a date in it, and a row after midnight carries the
 * day's first hour, so parsing the label would split one hour into two groups
 * and sort an after-midnight row above the evening it followed.
 *
 * A row written on another date is not part of this day's clock, so its group
 * keeps the date the row reads with (`6 Dec 20:00`), and two such rows in the
 * same hour stay in one group.
 */
function hourOf(entry: LogEntry): string {
  const at = new Date(entry.at);
  if (Number.isNaN(at.getTime())) return entry.timeLabel;

  const hour = `${pad2(at.getHours())}:00`;
  if (!entry.outOfDay) return hour;
  const month = MONTH_LABELS[at.getMonth()];
  return month === undefined ? hour : `${at.getDate()} ${month} ${hour}`;
}

/**
 * Group the day's events by the hour they happened in, newest hour first, and
 * the rows within an hour newest first as well. The driver already reads the
 * day oldest first; this reverses it without trusting the input order, because
 * a cached read and a live read must group the same way.
 *
 * The hour order follows the day's clock, not the calendar instant: a row
 * stamped after midnight still reads in the `00:00` hour, where the log's own
 * clock puts it, rather than jumping above the day's evening. A row written on
 * another date (an annotation written days later) is not part of this day's
 * clock, so it sits above the day it explains, grouped by its own date and
 * hour.
 *
 * Two facts in the same millisecond keep the order they were written in,
 * reversed with the rest: the later write is the newer fact.
 */
export function hourGroups(entries: readonly LogEntry[]): LogHourGroup[] {
  const newestFirst = entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      if (a.entry.at > b.entry.at) return -1;
      if (a.entry.at < b.entry.at) return 1;
      return b.index - a.index;
    })
    .map(({ entry }) => entry);

  const groups = new Map<
    string,
    { label: string; entries: LogEntry[]; outOfDay: boolean; newestAt: string }
  >();
  for (const entry of newestFirst) {
    const key = hourOf(entry);
    const group = groups.get(key);
    if (group) {
      group.entries.push(entry);
    } else {
      groups.set(key, {
        label: key,
        entries: [entry],
        outOfDay: entry.outOfDay,
        newestAt: entry.at,
      });
    }
  }

  return [...groups.values()]
    .sort((a, b) => {
      if (a.outOfDay !== b.outOfDay) return a.outOfDay ? -1 : 1;
      if (a.outOfDay) {
        if (a.newestAt > b.newestAt) return -1;
        if (a.newestAt < b.newestAt) return 1;
        return 0;
      }
      // `HH:00` sorts lexically the same way it reads on a clock.
      if (a.label > b.label) return -1;
      if (a.label < b.label) return 1;
      return 0;
    })
    .map(({ label, entries: rows }) => ({ key: label, label, entries: rows }));
}

/**
 * Initial number of rows rendered on open, filter change, or day change.
 * Large days (2,000+ events) render the newest screenfuls at once instead of
 * mounting tens of thousands of DOM nodes synchronously.
 */
export const LOG_PAGE_SIZE = 50;

/** Rows added per "Show older" step. */
export const LOG_PAGE_STEP = 100;

export interface SlicedLogGroups {
  groups: LogHourGroup[];
  shownCount: number;
}

/**
 * Take the newest `limit` rows across already-ordered hour groups, preserving
 * hour headings without re-sorting or dropping partial hours.
 */
export function sliceHourGroups(
  groups: readonly LogHourGroup[],
  limit: number,
): SlicedLogGroups {
  if (limit <= 0 || Number.isNaN(limit)) return { groups: [], shownCount: 0 };
  const cap = Number.isFinite(limit) ? Math.floor(limit) : Number.POSITIVE_INFINITY;

  const sliced: LogHourGroup[] = [];
  let shownCount = 0;
  for (const group of groups) {
    const remaining = cap - shownCount;
    if (remaining <= 0) break;
    if (group.entries.length <= remaining) {
      sliced.push(group);
      shownCount += group.entries.length;
    } else {
      sliced.push({
        key: group.key,
        label: group.label,
        entries: group.entries.slice(0, remaining),
      });
      shownCount += remaining;
      break;
    }
  }
  return { groups: sliced, shownCount };
}
