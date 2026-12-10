import { dayOf, isDayKey } from '../service/day.mjs';
import type { Idea, ListedNote } from './api';
import { STATUS_LABEL } from './ideas';
import { parseNote, plainText } from './markdown';
import { formatDayKey } from './time';

/**
 * The Cadence archive: every Note and every Idea in one list (#23).
 *
 * This module is pure. It turns the two facts the page already has — the
 * notes projection (`GET /api/notes`, the same SQLite table the drawer reads)
 * and the ideas read — into one list of entries, then answers the three
 * questions the page asks of it: which kind, which words, which day.
 *
 * The projection is the single source for a day's note: the archive never
 * replays `note.written` events itself, so it cannot disagree with the
 * drawer about ordering, day-key validity, or a write it cannot read. The
 * date a note belongs to is the date it was written *about* (its row's day),
 * never the day the tab was open, and a blank note is not an entry because
 * there is nothing to read.
 *
 * Two rules are imported, never re-derived here: the day a timestamp belongs to
 * (`dayOf`/`isDayKey`, `service/day.mjs`) and what a note's text reads as
 * (`parseNote`/`plainText`, `src/markdown.ts`). The archive shows the words the
 * renderer shows, so a grammar change cannot leave the two disagreeing.
 */

export type CadenceKind = 'note' | 'idea';
export type CadenceFilter = 'all' | 'notes' | 'ideas';

export const CADENCE_FILTERS: readonly { value: CadenceFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'notes', label: 'Notes' },
  { value: 'ideas', label: 'Ideas' },
];

export interface CadenceEntry {
  kind: CadenceKind;
  /** Stable React key: the note's day, or the idea's id. */
  id: string;
  /** The local day the entry belongs to, `YYYY-MM-DD`. */
  day: string;
  /** When it was written, ISO-8601 UTC, for ordering and the clock. */
  at: string;
  /** The first readable line: what the entry is about. */
  title: string;
  /** The rest of the text, as plain words. */
  text: string;
  /** An idea's status word; a note has none. */
  status: string | null;
}

export interface CadenceDay {
  day: string;
  /** The day as a heading reads it, in local calendar terms. */
  label: string;
  count: number;
  entries: CadenceEntry[];
}

/**
 * The notes the projection holds, as archive entries. One row per day is the
 * record's current word on that day; a row whose day is no real calendar day,
 * or whose text is blank, has nothing to show and is dropped.
 */
export function noteEntries(notes: readonly ListedNote[]): CadenceEntry[] {
  const entries: CadenceEntry[] = [];
  for (const note of notes) {
    if (!isDayKey(note.date)) continue;
    if (note.markdown.trim().length === 0) continue;
    entries.push({
      kind: 'note',
      id: note.date,
      day: note.date,
      at: note.updatedAt,
      title: noteTitle(note.markdown),
      text: note.markdown,
      status: null,
    });
  }
  return entries;
}

/**
 * A note's blocks as plain words, in reading order. A heading, a paragraph, a
 * bullet or a checkbox line is one item; an empty one is not shown at all.
 */
function blockTexts(markdown: string): string[] {
  const blocks: string[] = [];
  for (const node of parseNote(markdown)) {
    const spans = node.type === 'list' ? node.items.flat() : node.spans;
    const text = plainText(spans).replace(/\s+/g, ' ').trim();
    if (text.length > 0) blocks.push(text);
  }
  return blocks;
}

/** A note's text as words: the grammar removed, blank lines dropped. */
export function plainNoteText(markdown: string): string {
  return blockTexts(markdown).join(' ');
}

function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 1).trimEnd()}…`;
}

/** The first readable block of a note, or the sentence that says there is none. */
export function noteTitle(markdown: string): string {
  const [first] = blockTexts(markdown);
  return first === undefined ? 'Untitled note' : clip(first, 90);
}

/** What the archive shows under a note's title. */
export function noteExcerpt(markdown: string, limit = 220): string {
  const blocks = blockTexts(markdown);
  return clip(blocks.slice(1).join(' '), limit);
}

/**
 * An idea's body as words. An idea is not a note: it has its own title beside
 * its body, so the first line is body text and is never treated as a heading to
 * skip. Single-line bodies are the common case and must still show.
 */
export function ideaExcerpt(body: string, limit = 220): string {
  return clip(body.replace(/\s+/g, ' ').trim(), limit);
}

/** The local day key of an ISO timestamp; the string itself when unreadable. */
export function localDayKey(iso: string): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso.slice(0, 10);
  return dayOf(new Date(parsed));
}

/** The ideas list as archive entries: grouped by the day each was created. */
export function ideaEntries(ideas: readonly Idea[]): CadenceEntry[] {
  return ideas.map((idea) => ({
    kind: 'idea',
    id: idea.id,
    day: localDayKey(idea.createdAt),
    at: idea.createdAt,
    title: idea.title.trim().length > 0 ? idea.title.trim() : 'Untitled idea',
    text: idea.body,
    status: STATUS_LABEL[idea.status],
  }));
}

/** Newest day first; inside a day, the newest entry first. */
export function sortEntries(entries: readonly CadenceEntry[]): CadenceEntry[] {
  return [...entries].sort((a, b) => {
    if (a.day !== b.day) return a.day < b.day ? 1 : -1;
    if (a.at !== b.at) return a.at < b.at ? 1 : -1;
    return a.id.localeCompare(b.id);
  });
}

export function filterEntries(
  entries: readonly CadenceEntry[],
  filter: CadenceFilter,
): CadenceEntry[] {
  if (filter === 'notes') return entries.filter((entry) => entry.kind === 'note');
  if (filter === 'ideas') return entries.filter((entry) => entry.kind === 'idea');
  return [...entries];
}

/** The words a query is made of: trimmed, lower-cased, whitespace collapsed. */
export function queryWords(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter((word) => word.length > 0);
}

/**
 * Every word must appear somewhere in the entry. The date is searched too, so
 * `2026-06` finds that month's entries; six months back is not a special case
 * and has no window.
 */
export function searchEntries(
  entries: readonly CadenceEntry[],
  query: string,
): CadenceEntry[] {
  const words = queryWords(query);
  if (words.length === 0) return [...entries];
  return entries.filter((entry) => {
    const haystack = `${entry.title}\n${entry.text}\n${entry.status ?? ''}\n${entry.day}`.toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}

/** Group entries by their day, in the order `sortEntries` put them. */
export function groupByDay(entries: readonly CadenceEntry[]): CadenceDay[] {
  const days: CadenceDay[] = [];
  for (const entry of sortEntries(entries)) {
    const last = days[days.length - 1];
    if (last && last.day === entry.day) {
      last.entries.push(entry);
      last.count += 1;
      continue;
    }
    days.push({
      day: entry.day,
      label: formatDayKey(entry.day, { year: true }),
      count: 1,
      entries: [entry],
    });
  }
  return days;
}

/** The page's one question: which entries, grouped by day, in what order. */
export function cadenceDays(
  entries: readonly CadenceEntry[],
  options: { filter?: CadenceFilter; query?: string } = {},
): CadenceDay[] {
  const filtered = filterEntries(entries, options.filter ?? 'all');
  return groupByDay(searchEntries(filtered, options.query ?? ''));
}

/** How many entries the page is showing, for the count line and the filter labels. */
export function countKind(entries: readonly CadenceEntry[], kind: CadenceKind): number {
  return entries.filter((entry) => entry.kind === kind).length;
}
