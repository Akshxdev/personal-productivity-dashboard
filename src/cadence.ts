import { addDays, dayOf, isDayKey, weekStart } from '../service/day.mjs';
import { MAX_TAG_LENGTH, MAX_TAGS } from '../service/ideas.mjs';
import type { Idea, IdeaPick, ListedNote } from './api';
import { STATUS_LABEL, sortIdeas, tagsOf } from './ideas';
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

/**
 * How far back a column reads. `week` is the calendar week containing today,
 * Monday to Sunday: the same week rule the week board owns (`weekStart`),
 * never a rolling seven days counted back from the clock.
 */
export type CadenceRange = 'today' | 'week' | 'all';

export const CADENCE_RANGES: readonly { value: CadenceRange; label: string }[] = [
  { value: 'today', label: 'Today' },
  { value: 'week', label: 'Week' },
  { value: 'all', label: 'All' },
];

export type NoteSort = 'today-first' | 'newest' | 'oldest';

export const NOTE_SORTS: readonly { value: NoteSort; label: string }[] = [
  { value: 'today-first', label: 'Today first' },
  { value: 'newest', label: 'Newest' },
  { value: 'oldest', label: 'Oldest' },
];

/**
 * Relative calendar label for a day key (`Today`, `Tomorrow`, `Yesterday`),
 * or null for any other day.
 */
export function relativeDayTag(
  day: string,
  today: string,
): 'Today' | 'Tomorrow' | 'Yesterday' | null {
  if (!isDayKey(day) || !isDayKey(today)) return null;
  if (day === today) return 'Today';
  if (day === addDays(today, 1)) return 'Tomorrow';
  if (day === addDays(today, -1)) return 'Yesterday';
  return null;
}

export const DEFAULT_CADENCE_RANGE: CadenceRange = 'all';

export interface CadenceRangeWindow {
  /** First day key, inclusive. */
  start: string;
  /** Last day key, inclusive. */
  end: string;
}

/**
 * The inclusive day window a range reads, or null when it reads everything.
 * A `today` that is no real day key has no window to name, so it reads as
 * `all` rather than as an empty range invented from a bad value.
 */
export function rangeWindow(
  range: CadenceRange,
  today: string,
): CadenceRangeWindow | null {
  if (range === 'all' || !isDayKey(today)) return null;
  if (range === 'today') return { start: today, end: today };
  const start = weekStart(today);
  return { start, end: addDays(start, 6) };
}

/** True when a day key falls inside the range's window; `all` keeps every day. */
export function inRange(day: string, range: CadenceRange, today: string): boolean {
  const window = rangeWindow(range, today);
  if (window === null) return true;
  return day >= window.start && day <= window.end;
}

/**
 * Widen a notes range just enough that `day` is visible: Today widens to Week
 * when the day is in this week and to All otherwise; Week widens to All outside
 * this week. A day already in range leaves the range alone.
 */
export function widenRange(range: CadenceRange, day: string, today: string): CadenceRange {
  if (inRange(day, range, today)) return range;
  return inRange(day, 'week', today) ? 'week' : 'all';
}

/** The entries whose day the range keeps, in the order they arrived. */
export function filterByRange(
  entries: readonly CadenceEntry[],
  range: CadenceRange,
  today: string = dayOf(new Date()),
): CadenceEntry[] {
  if (range === 'all') return [...entries];
  return entries.filter((entry) => inRange(entry.day, range, today));
}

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
  /** An idea's tags; a note carries none. */
  tags?: readonly string[];
  /** An idea's queue position, one-based (Q1 first); a note has none. */
  queue?: number | null;
  /** How many blocks this idea has been picked into, one per pick. */
  picksCount?: number;
  /** Every scheduled slot this idea was picked into. */
  picks?: readonly IdeaPick[];
  /** Why an idea was dropped; null on every other status. */
  dropReason?: string | null;
  /** True when a note carries its own title instead of one from the markdown. */
  hasTitle?: boolean;
}

export interface CadenceDay {
  day: string;
  /** The day as a heading reads it, in local calendar terms. */
  label: string;
  count: number;
  entries: CadenceEntry[];
}

/**
 * The notes the projection holds, as archive entries (ADR 0009). Each note is
 * its own entry keyed by its id, so a day can hold several; a row whose day is
 * no real calendar day, or whose title and markdown are both blank, has
 * nothing to show and is dropped.
 */
export function noteEntries(notes: readonly ListedNote[]): CadenceEntry[] {
  const entries: CadenceEntry[] = [];
  for (const note of notes) {
    if (!isDayKey(note.date)) continue;
    const explicit = note.title.trim();
    if (explicit.length === 0 && note.markdown.trim().length === 0) continue;
    entries.push({
      kind: 'note',
      id: note.id,
      day: note.date,
      at: note.updatedAt,
      title: explicit.length > 0 ? explicit : noteTitle(note.markdown),
      text: note.markdown,
      status: null,
      hasTitle: explicit.length > 0,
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

/**
 * What the archive shows under a note's title: every block after the first,
 * joined. Complete by design - a note is one growing field per day, and an
 * appended line must never be clipped out of sight. The card is as long as the
 * note is; there is no hidden tail.
 */
export function noteExcerpt(markdown: string): string {
  return blockTexts(markdown).slice(1).join(' ');
}

/**
 * A note's blocks as structured lines, in reading order: one line per heading,
 * paragraph, bullet or checkbox, with checkbox state kept as `[x]` / `[ ]`.
 * The archive card renders these unclamped so a growing note keeps its shape.
 */
export function noteLines(markdown: string): string[] {
  const lines: string[] = [];
  for (const node of parseNote(markdown)) {
    if (node.type === 'list') {
      for (const item of node.items) {
        const text = plainText(item).replace(/\s+/g, ' ').trim();
        if (text.length > 0) lines.push(`• ${text}`);
      }
      continue;
    }
    if (node.type === 'checkbox') {
      const text = plainText(node.spans).replace(/\s+/g, ' ').trim();
      if (text.length > 0) lines.push(`${node.checkedInText ? '[x]' : '[ ]'} ${text}`);
      continue;
    }
    const text = plainText(node.spans).replace(/\s+/g, ' ').trim();
    if (text.length > 0) lines.push(text);
  }
  return lines;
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

/**
 * The ideas list as archive entries. The queue number is the idea's real place
 * in the queue (Q1 first), read from the sorted list and kept on the entry, so
 * a list shown newest first still names each idea by the number the Ideas panel
 * uses for it.
 */
export function ideaEntries(ideas: readonly Idea[]): CadenceEntry[] {
  const queue = new Map<string, number>();
  sortIdeas(ideas).forEach((idea, index) => queue.set(idea.id, index + 1));
  return ideas.map((idea) => ({
    kind: 'idea',
    id: idea.id,
    day: localDayKey(idea.createdAt),
    at: idea.createdAt,
    title: idea.title.trim().length > 0 ? idea.title.trim() : 'Untitled idea',
    text: idea.body,
    status: STATUS_LABEL[idea.status],
    tags: idea.tags,
    queue: queue.get(idea.id) ?? null,
    picksCount: idea.picks.length,
    picks: idea.picks,
    dropReason: idea.dropReason,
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

/**
 * Ideas in true queue order: open ideas first, Q1 first, then finished and
 * dropped ideas by their full-queue number. Day grouping never reorders the
 * queue; the range only decides which days are eligible.
 */
export function sortIdeaEntries(entries: readonly CadenceEntry[]): CadenceEntry[] {
  return [...entries].sort((a, b) => {
    const aOpen = a.status === 'Open';
    const bOpen = b.status === 'Open';
    if (aOpen !== bOpen) return aOpen ? -1 : 1;
    const aQueue = a.queue ?? Number.MAX_SAFE_INTEGER;
    const bQueue = b.queue ?? Number.MAX_SAFE_INTEGER;
    if (aQueue !== bQueue) return aQueue - bQueue;
    if (a.day !== b.day) return a.day < b.day ? 1 : -1;
    return a.id.localeCompare(b.id);
  });
}

/** One-based queue rank among Open ideas (Q1 first), ignoring finished items. */
export function openQueueNumbers(entries: readonly CadenceEntry[]): Map<string, number> {
  const open = sortIdeaEntries(
    entries.filter((entry) => entry.kind === 'idea' && entry.status === 'Open'),
  );
  return new Map(open.map((entry, index) => [entry.id, index + 1]));
}

/** The ideas column's visible queue: range, tag, query, then queue order. */
export function cadenceIdeaQueue(
  entries: readonly CadenceEntry[],
  options: {
    query?: string;
    range?: CadenceRange;
    today?: string;
    tag?: string | null;
  } = {},
): CadenceEntry[] {
  const ideas = filterEntries(entries, 'ideas');
  const ranged = filterByRange(
    ideas,
    options.range ?? DEFAULT_CADENCE_RANGE,
    options.today ?? dayOf(new Date()),
  );
  const tagged = filterByTag(ranged, options.tag ?? null);
  return sortIdeaEntries(searchEntries(tagged, options.query ?? ''));
}

/** `Dec 18`: a day key's short calendar label, built without a timezone shift. */
const SHORT_MONTHS = [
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
] as const;

export function shortDayLabel(day: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return day;
  const month = SHORT_MONTHS[Number(match[2]) - 1];
  const date = Number(match[3]);
  return month === undefined ? day : `${month} ${date}`;
}

/**
 * Add a comma- or Enter-separated tag draft to an idea's tags, over the same
 * limits the service enforces. A refusal names the rule and leaves the list
 * untouched so the words stay for a retry.
 */
export function addIdeaTagDraft(
  tags: readonly string[],
  draft: string,
): { ok: true; tags: string[] } | { ok: false; error: string } {
  const additions = draft
    .split(',')
    .map((tag) => tag.trim())
    .filter((tag) => tag.length > 0);
  if (additions.length === 0) return { ok: true, tags: [...tags] };
  const next = [...tags];
  for (const tag of additions) {
    if (tag.length > MAX_TAG_LENGTH) {
      return { ok: false, error: `A tag is at most ${MAX_TAG_LENGTH} characters.` };
    }
    if (next.some((existing) => existing.toLowerCase() === tag.toLowerCase())) {
      return { ok: false, error: 'That tag is already here.' };
    }
    if (next.length >= MAX_TAGS) {
      return { ok: false, error: `An idea carries at most ${MAX_TAGS} tags.` };
    }
    next.push(tag);
  }
  return { ok: true, tags: next };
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
    const haystack =
      `${entry.title}\n${entry.text}\n${entry.status ?? ''}\n${(entry.tags ?? []).join(' ')}\n${entry.day}`.toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}

/**
 * The tags the archive holds, one per spelling, alphabetically. Notes carry no
 * tags, and the rule for what counts as one tag is the ideas surface's own
 * (`tagsOf`); this only hands it the idea entries.
 */
export function entryTags(entries: readonly CadenceEntry[]): string[] {
  return tagsOf(
    entries
      .filter((entry) => entry.kind === 'idea')
      .map((entry) => ({ tags: entry.tags ?? [] })),
  );
}

/** Keep the entries carrying a tag; `null` keeps them all. */
export function filterByTag(
  entries: readonly CadenceEntry[],
  tag: string | null,
): CadenceEntry[] {
  if (tag === null) return [...entries];
  const wanted = tag.toLowerCase();
  return entries.filter((entry) =>
    (entry.tags ?? []).some((entryTag) => entryTag.toLowerCase() === wanted),
  );
}

/**
 * Add one captured line to a day's note without touching what is already
 * there: a blank note becomes the line, and an existing note keeps its text
 * with the line as a new paragraph.
 */
export function appendNoteLine(markdown: string, text: string): string {
  const line = text.trim();
  if (line.length === 0) return markdown;
  const body = markdown.trimEnd();
  return body.length === 0 ? line : `${body}\n\n${line}`;
}

/** The two facts a note write is based on: its text and the version it read. */
export interface NoteVersion {
  markdown: string;
  updatedAt: string | null;
}

export interface NoteCaptureDeps {
  /** Read the note as the record has it now. */
  read(): Promise<NoteVersion>;
  /** Write the text only if the note still stands at `baseUpdatedAt`. */
  write(markdown: string, baseUpdatedAt: string | null): Promise<NoteVersion>;
}

export type NoteCaptureResult =
  | { ok: true; note: NoteVersion; merged: boolean }
  | { ok: false; reason: 'conflict' | 'failed'; detail: string };

/** True when a write was refused because the note moved under it (HTTP 409). */
export function isNoteConflict(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { status?: unknown }).status === 409
  );
}

/**
 * Add one line to a day's note without overwriting what another tab or the
 * drawer committed between the read and the write. The write carries the
 * `updatedAt` it was based on, so the record can refuse it instead of taking it
 * blind. On a refusal the note is read again, the line is merged into the newer
 * text and written once more against the new base. A second refusal is
 * surfaced, never retried into the dark.
 */
export async function captureNoteLine(
  text: string,
  deps: NoteCaptureDeps,
): Promise<NoteCaptureResult> {
  const line = text.trim();
  if (line.length === 0) {
    return { ok: false, reason: 'failed', detail: 'The note is empty.' };
  }

  let current: NoteVersion;
  try {
    current = await deps.read();
  } catch {
    return { ok: false, reason: 'failed', detail: 'The note could not be read.' };
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const markdown = appendNoteLine(current.markdown, line);
    try {
      const saved = await deps.write(markdown, current.updatedAt);
      return { ok: true, note: saved, merged: attempt > 0 };
    } catch (error) {
      if (!isNoteConflict(error)) {
        return { ok: false, reason: 'failed', detail: 'The note could not be saved.' };
      }
      if (attempt === 1) {
        return {
          ok: false,
          reason: 'conflict',
          detail: 'The note changed while this line was being added. Nothing was overwritten.',
        };
      }
      try {
        current = await deps.read();
      } catch {
        return { ok: false, reason: 'failed', detail: 'The note could not be read again.' };
      }
    }
  }

  return {
    ok: false,
    reason: 'conflict',
    detail: 'The note kept changing. Nothing was overwritten.',
  };
}

export interface IdeaCaptureInput {
  text: string;
  tag: string;
}

export interface IdeaCaptureDeps {
  /** One request: the idea and its tag together. */
  create(input: { title: string; body: string; tags?: string[] }): Promise<
    { ok: true } | { ok: false; detail: string }
  >;
}

export type IdeaCaptureResult =
  | { ok: true }
  | { ok: false; detail: string; keep: IdeaCaptureInput };

/**
 * Queue an idea with its tag in one write. The tag travels with the create,
 * never as a second patch, so a reload between two writes cannot lose it. A
 * failure keeps the words and the tag, so the same capture can be retried.
 */
export async function captureIdea(
  input: IdeaCaptureInput,
  deps: IdeaCaptureDeps,
): Promise<IdeaCaptureResult> {
  const title = input.text.trim();
  if (title.length === 0) {
    return { ok: false, detail: 'An idea needs a line.', keep: input };
  }
  const tag = input.tag.trim();
  const result = await deps.create({
    title,
    body: '',
    ...(tag.length > 0 ? { tags: [tag] } : {}),
  });
  if (!result.ok) return { ok: false, detail: result.detail, keep: input };
  return { ok: true };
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

/** Bucket for prioritizing Today, then Tomorrow, upcoming dates, and past dates. */
function noteDayBucket(day: string, today: string, tomorrow: string | null): number {
  if (day === today) return 0;
  if (tomorrow !== null && day === tomorrow) return 1;
  if (day > today) return 2;
  return 3;
}

/** Order grouped days according to the active Notes sort mode. */
export function sortNoteDays(
  days: readonly CadenceDay[],
  sort: NoteSort = 'today-first',
  today: string = dayOf(new Date()),
): CadenceDay[] {
  if (sort === 'newest') return [...days];
  if (sort === 'oldest') return [...days].sort((a, b) => a.day.localeCompare(b.day));
  if (!isDayKey(today)) return [...days];
  const tomorrow = addDays(today, 1);
  return [...days].sort((a, b) => {
    const ba = noteDayBucket(a.day, today, tomorrow);
    const bb = noteDayBucket(b.day, today, tomorrow);
    if (ba !== bb) return ba - bb;
    // Future days sort ascending (closest upcoming date first); past days descending.
    return ba === 2 ? a.day.localeCompare(b.day) : b.day.localeCompare(a.day);
  });
}

/** The page's one question: which entries, grouped by day, in what order. */
export function cadenceDays(
  entries: readonly CadenceEntry[],
  options: {
    filter?: CadenceFilter;
    query?: string;
    range?: CadenceRange;
    /** The day today/week are counted from; defaults to the local today. */
    today?: string;
    /** Ideas only in effect: entries carry tags, so a tag narrows by it. */
    tag?: string | null;
    /** How grouped days are ordered; defaults to descending (`newest`). */
    noteSort?: NoteSort;
  } = {},
): CadenceDay[] {
  const today = options.today ?? dayOf(new Date());
  const filtered = filterEntries(entries, options.filter ?? 'all');
  const ranged = filterByRange(
    filtered,
    options.range ?? DEFAULT_CADENCE_RANGE,
    today,
  );
  const tagged = filterByTag(ranged, options.tag ?? null);
  const grouped = groupByDay(searchEntries(tagged, options.query ?? ''));
  return options.noteSort ? sortNoteDays(grouped, options.noteSort, today) : grouped;
}

/** How many entries the page is showing, for the count line and the filter labels. */
export function countKind(entries: readonly CadenceEntry[], kind: CadenceKind): number {
  return entries.filter((entry) => entry.kind === kind).length;
}
