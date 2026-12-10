import type { EventRow } from '../core/events';
import type { Idea } from './api';
import { STATUS_LABEL } from './ideas';
import { formatDayKey } from './time';

/**
 * The Cadence archive: every Note and every Idea in one list (#23).
 *
 * This module is pure. It turns the two facts the page already has — the
 * append-only event log (`note.written` carries the day and the text) and the
 * ideas read — into one list of entries, then answers the three questions the
 * page asks of it: which kind, which words, which day.
 *
 * A note's text lives in the log, so the archive is read rather than guessed:
 * the last `note.written` for a day is that day's note, and an empty write
 * after a full one means the note was cleared. The date a note belongs to is
 * the date it was written *about* (`payload.day`), never the day the tab was
 * open.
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

const DAY_KEY = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * The markers the note grammar understands. Stripping them here is a display
 * rule, not a second parser: the archive shows words, so a heading reads as its
 * words and a checkbox as its label.
 */
const NOTE_MARKER = /^\s*(?:#{1,3}\s+|[-*]\s+\[[ xX]\]\s*|[-*]\s+|>\s+)/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stripInline(text: string): string {
  return text.replace(/\*\*/g, '').replace(/`/g, '').trim();
}

function stripLine(line: string): string {
  return stripInline(line.replace(NOTE_MARKER, ''));
}

/** A note's text as words: markers removed, blank lines dropped. */
export function plainNoteText(markdown: string): string {
  return markdown
    .split('\n')
    .map(stripLine)
    .filter((line) => line.length > 0)
    .join(' ');
}

function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 1).trimEnd()}…`;
}

/** The first readable line of a note, or the sentence that says there is none. */
export function noteTitle(markdown: string): string {
  for (const line of markdown.split('\n')) {
    const stripped = stripLine(line);
    if (stripped.length > 0) return clip(stripped, 90);
  }
  return 'Untitled note';
}

/** What the archive shows under an entry's title. */
export function noteExcerpt(markdown: string, limit = 220): string {
  const title = noteTitle(markdown);
  const all = plainNoteText(markdown);
  const rest = all.startsWith(title) ? all.slice(title.length).trimStart() : all;
  return clip(rest, limit);
}

/** The local day key of an ISO timestamp; the string itself when unreadable. */
export function localDayKey(iso: string): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso.slice(0, 10);
  const date = new Date(parsed);
  const month = `${date.getMonth() + 1}`.padStart(2, '0');
  const day = `${date.getDate()}`.padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

/**
 * The notes the log holds: the last write for each day wins, so an edit is an
 * edit and a cleared note is a note with nothing in it. A day whose last write
 * is blank is dropped from the archive, because there is nothing to read.
 */
export function noteEntriesFromEvents(events: readonly EventRow[]): CadenceEntry[] {
  const latest = new Map<string, { at: string; seq: number; markdown: string }>();

  for (const event of events) {
    if (event.kind !== 'note.written') continue;

    let payload: unknown;
    try {
      payload = JSON.parse(event.payload);
    } catch {
      continue;
    }
    if (!isRecord(payload)) continue;

    const day =
      typeof payload.day === 'string'
        ? payload.day
        : typeof payload.dayKey === 'string'
          ? payload.dayKey
          : (DAY_KEY.test(localDayKey(event.ts)) ? localDayKey(event.ts) : '');
    if (!DAY_KEY.test(day)) continue;

    const markdown = typeof payload.markdown === 'string' ? payload.markdown : '';
    const previous = latest.get(day);
    // The log is in seq order, but a `ts` can repeat; seq is the tie-break.
    if (previous && (previous.seq > event.seq || previous.at > event.ts)) continue;
    latest.set(day, { at: event.ts, seq: event.seq, markdown });
  }

  const entries: CadenceEntry[] = [];
  for (const [day, note] of latest) {
    if (note.markdown.trim().length === 0) continue;
    entries.push({
      kind: 'note',
      id: day,
      day,
      at: note.at,
      title: noteTitle(note.markdown),
      text: note.markdown,
      status: null,
    });
  }
  return entries;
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
