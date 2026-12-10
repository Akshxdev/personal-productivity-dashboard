import type { LogEntry } from './api';

/**
 * The Log's own reading rules: which filter an event answers to, and how the
 * day's facts are grouped by the hour they happened in. Pure, so the drawer can
 * stay a surface and the rules can be tested without a DOM.
 *
 * Nothing here edits a fact. An event is put in a group and hidden or shown by
 * a filter; the row itself is never rewritten.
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

/**
 * One line, so the input and the service agree on what "one line" means. The
 * service enforces the same cap; this is the control's own limit.
 */
export const MAX_ANNOTATION_LENGTH = 280;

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
 */
export function filterGroupOf(
  type: string,
  subject: LogEntry['subject'],
  target: LogEntry['target'],
  byId: ReadonlyMap<string, LogEntry>,
): LogKindFilter | null {
  if (type === 'event_annotated') {
    const explained = target === null ? undefined : byId.get(target.id);
    if (!explained) return null;
    return filterGroupOf(explained.type, explained.subject, explained.target, byId);
  }

  if (type.startsWith('session_')) return 'sessions';
  if (type.startsWith('habit_')) return 'habits';
  if (type.startsWith('block_')) return 'blocks';
  if (type.startsWith('backlog_')) return 'blocks';
  if (type.startsWith('urgent_')) return 'blocks';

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

/**
 * The hour a row belongs to, taken from the row's own clock. The service stamps
 * the day label on the row, so the group can never disagree with the row about
 * when it happened, and a row written on another day keeps its date.
 */
function hourOf(entry: LogEntry): string {
  const match = /^(\d{2}):\d{2}$/.exec(entry.timeLabel);
  return match === null ? entry.timeLabel : `${match[1]}:00`;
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
 * clock, so it sits above the day it explains.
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
