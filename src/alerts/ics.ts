import type { DayBlock } from '../api';
import type { AlertStorage } from './schedule';
import { browserStorage } from './schedule';

/**
 * The `.ics` snapshot: an RFC 5545 calendar for a **Day** or a **Week**, so the
 * plan can be read by a calendar that will never know the page exists.
 *
 * It is a snapshot in one direction. Nothing here reads a calendar back, no
 * event is updated behind a download, and the button that writes it says so.
 *
 * The parts that matter for a calendar to accept the file:
 *
 * - **One VEVENT per Block**, `DTSTART`/`DTEND` in the browser's own zone, as
 *   an IANA `TZID` plus a `VTIMEZONE` built from the zone's real transitions
 *   for the years the file covers, so a client that ignores IANA names still
 *   has the offsets rather than a guess.
 * - **A stable UID** from the block id, and a `SEQUENCE` from the export
 *   counter: importing a newer snapshot updates the same events instead of
 *   duplicating them.
 * - **Two alarms per event**, fifteen minutes before and at the start.
 * - **Escaped text**, folded at 75 octets, CRLF throughout — the three ways a
 *   hand-written calendar file is usually rejected.
 *
 * The day still begins at local midnight: the snapshot solves for the instant
 * the given zone shows 00:00 on the day key, then adds the block's minutes. A
 * block ending at 24:00 therefore lands on the next calendar day without any
 * arithmetic of our own.
 */

/** RFC 5545 TEXT escaping: backslash first, then the separators. */
export function escapeText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n');
}

/** One folded content line. A continuation line starts with one space. */
export function foldLine(line: string): string {
  const encoder = new TextEncoder();
  if (encoder.encode(line).length <= 75) return line;

  const chunks: string[] = [];
  let current = '';
  let bytes = 0;
  let limit = 75;

  for (const character of line) {
    const size = encoder.encode(character).length;
    if (bytes + size > limit) {
      chunks.push(current);
      // The leading space is part of the 75-octet continuation line.
      current = ' ';
      bytes = 1;
      limit = 75;
    }
    current += character;
    bytes += size;
  }
  chunks.push(current);
  return chunks.join('\r\n');
}

/** The IANA name of the browser's own zone, or `UTC` when it will not say. */
export function browserZone(): string {
  try {
    const zone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof zone === 'string' && zone.length > 0 ? zone : 'UTC';
  } catch {
    return 'UTC';
  }
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0');
}

interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function formatterFor(zone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
}

/** The wall clock a zone shows at an instant. */
function wallClock(date: Date, formatter: Intl.DateTimeFormat): WallClock {
  const parts = formatter.formatToParts(date);
  const value = (type: Intl.DateTimeFormatPartTypes): number => {
    const found = parts.find((part) => part.type === type);
    return found ? Number(found.value) : 0;
  };
  return {
    year: value('year'),
    month: value('month'),
    day: value('day'),
    // Some engines answer 24 for midnight even under h23; a calendar line may not.
    hour: value('hour') % 24,
    minute: value('minute'),
    second: value('second'),
  };
}

/** `YYYYMMDDTHHMMSS` in the given zone. */
function stampIn(date: Date, formatter: Intl.DateTimeFormat): string {
  const wall = wallClock(date, formatter);
  return (
    `${pad(wall.year, 4)}${pad(wall.month)}${pad(wall.day)}` +
    `T${pad(wall.hour)}${pad(wall.minute)}${pad(wall.second)}`
  );
}

/** `YYYYMMDDTHHMMSSZ`, for `DTSTAMP`. */
function stampUtc(date: Date): string {
  return (
    `${pad(date.getUTCFullYear(), 4)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  );
}

/** The UTC offset a zone is using at an instant, in milliseconds. */
function offsetAt(date: Date, formatter: Intl.DateTimeFormat): number {
  const wall = wallClock(date, formatter);
  const asUtc = Date.UTC(
    wall.year,
    wall.month - 1,
    wall.day,
    wall.hour,
    wall.minute,
    wall.second,
  );
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** `+0100`, `-0330`, `+0000`. */
function formatOffset(offsetMs: number): string {
  const sign = offsetMs < 0 ? '-' : '+';
  const minutes = Math.round(Math.abs(offsetMs) / 60_000);
  return `${sign}${pad(Math.floor(minutes / 60))}${pad(minutes % 60)}`;
}

interface Transition {
  at: number;
  from: number;
  to: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The zone's offset changes between two instants, found by sampling a day at a
 * time and narrowing the day to the second. A zone with no daylight saving has
 * none, and the caller writes one STANDARD observance instead.
 */
function transitionsBetween(
  formatter: Intl.DateTimeFormat,
  fromMs: number,
  toMs: number,
): Transition[] {
  const found: Transition[] = [];
  let previousAt = fromMs;
  let previousOffset = offsetAt(new Date(previousAt), formatter);

  for (let at = fromMs + DAY_MS; at <= toMs; at += DAY_MS) {
    const offset = offsetAt(new Date(at), formatter);
    if (offset !== previousOffset) {
      let lo = previousAt;
      let hi = at;
      while (hi - lo > 1000) {
        const step = lo + Math.floor((hi - lo) / 2000) * 1000;
        const probe = step > lo ? step : lo + 1000;
        if (offsetAt(new Date(probe), formatter) === previousOffset) lo = probe;
        else hi = probe;
      }
      found.push({ at: hi, from: previousOffset, to: offset });
      previousOffset = offset;
    }
    previousAt = at;
  }

  return found;
}

/** `VTIMEZONE` lines for the years the events cover. */
function vtimezone(zone: string, years: readonly number[]): string[] {
  const formatter = formatterFor(zone);
  const firstYear = Math.min(...years);
  const lastYear = Math.max(...years);
  // One day of slack at each end: a transition can fall on New Year's Eve.
  const from = Date.UTC(firstYear, 0, 1) - DAY_MS;
  const to = Date.UTC(lastYear + 1, 0, 1) + DAY_MS;

  const lines = ['BEGIN:VTIMEZONE', `TZID:${zone}`];
  const transitions = transitionsBetween(formatter, from, to);

  if (transitions.length === 0) {
    const offset = formatOffset(offsetAt(new Date(from), formatter));
    lines.push(
      'BEGIN:STANDARD',
      'DTSTART:19700101T000000',
      `TZOFFSETFROM:${offset}`,
      `TZOFFSETTO:${offset}`,
      `TZNAME:${escapeText(zone)}`,
      'END:STANDARD',
    );
  } else {
    const names = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      timeZoneName: 'short',
    });
    for (const transition of transitions) {
      const at = new Date(transition.at);
      // RFC 5545 wants the onset in the local time in use *before* the change.
      const wall = new Date(at.getTime() + transition.from);
      const name =
        names
          .formatToParts(at)
          .find((part) => part.type === 'timeZoneName')?.value ?? zone;
      const daylight = transition.to > transition.from;
      lines.push(
        daylight ? 'BEGIN:DAYLIGHT' : 'BEGIN:STANDARD',
        `DTSTART:${stampUtc(wall)}`,
        `TZOFFSETFROM:${formatOffset(transition.from)}`,
        `TZOFFSETTO:${formatOffset(transition.to)}`,
        `TZNAME:${escapeText(name)}`,
        daylight ? 'END:DAYLIGHT' : 'END:STANDARD',
      );
    }
  }

  lines.push('END:VTIMEZONE');
  return lines;
}

/** The instant the zone's wall clock reads 00:00 on a `YYYY-MM-DD` day key. */
function zoneMidnight(day: string, formatter: Intl.DateTimeFormat): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return null;
  const naive = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 0, 0, 0);
  // The offset at the naive instant is a guess; the second pass uses the
  // offset that is actually in force where the guess landed.
  const guess = naive - offsetAt(new Date(naive), formatter);
  return naive - offsetAt(new Date(guess), formatter);
}

/** The part of a block a calendar event needs. */
export type IcsBlock = Pick<DayBlock, 'id' | 'title' | 'startMin' | 'endMin' | 'interrupted'>;

export interface IcsDay {
  /** `YYYY-MM-DD`, the day the blocks are projected on. */
  day: string;
  blocks: readonly IcsBlock[];
}

/** A week, as the board already holds it: seven day projections. */
export interface IcsWeek {
  start: string;
  days: readonly IcsDay[];
}

export interface SnapshotOptions {
  /**
   * The export counter, written into every event's `SEQUENCE` so a re-import
   * replaces the plan instead of stacking a second copy of it.
   */
  sequence: number;
  /** IANA zone name; null means the browser's own. */
  zone: string | null;
  /** The export instant, for `DTSTAMP`; null means now. */
  now: Date | null;
}

export interface Snapshot {
  text: string;
  filename: string;
}

/**
 * A stable UID from the block id. Block ids are opaque strings, so they are
 * percent-encoded rather than trusted to be calendar-safe: the same id always
 * yields the same UID, and a new block is never mistaken for an old one.
 */
export function blockUid(blockId: string): string {
  return `${encodeURIComponent(blockId)}@personal-productivity.local`;
}

/** A block's absolute window on its day. Invalid day keys contribute nothing. */
function blockWindow(
  day: string,
  block: IcsBlock,
  formatter: Intl.DateTimeFormat,
): { start: Date; end: Date } | null {
  const midnight = zoneMidnight(day, formatter);
  if (midnight === null) return null;
  return {
    start: new Date(midnight + Math.round(block.startMin * 60_000)),
    end: new Date(midnight + Math.round(block.endMin * 60_000)),
  };
}

function eventLines(
  day: string,
  block: IcsBlock,
  sequence: number,
  zone: string,
  formatter: Intl.DateTimeFormat,
  now: Date,
): string[] {
  const window = blockWindow(day, block, formatter);
  if (window === null) return [];

  const summary = escapeText(block.title);
  return [
    'BEGIN:VEVENT',
    `UID:${blockUid(block.id)}`,
    `DTSTAMP:${stampUtc(now)}`,
    `DTSTART;TZID=${zone}:${stampIn(window.start, formatter)}`,
    `DTEND;TZID=${zone}:${stampIn(window.end, formatter)}`,
    `SEQUENCE:${sequence}`,
    `SUMMARY:${summary}`,
    `DESCRIPTION:${escapeText('Static snapshot. It does not update.')}`,
    'STATUS:CONFIRMED',
    'TRANSP:OPAQUE',
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    `DESCRIPTION:${summary}`,
    'TRIGGER:-PT15M',
    'END:VALARM',
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    `DESCRIPTION:${summary}`,
    'TRIGGER:PT0M',
    'END:VALARM',
    'END:VEVENT',
  ];
}

interface ResolvedOptions {
  sequence: number;
  zone: string;
  now: Date;
}

function resolveOptions(options: Partial<SnapshotOptions>): ResolvedOptions {
  return {
    sequence: Math.min(2_147_483_647, Math.max(0, Math.trunc(options.sequence ?? 0))),
    zone: options.zone ?? browserZone(),
    now: options.now ?? new Date(),
  };
}

/** Build one calendar. Both the day and the week snapshot go through here. */
export function buildSnapshot(input: {
  kind: 'day' | 'week';
  days: readonly IcsDay[];
  /** The day or the week's Monday; it names the file. */
  anchor: string;
  sequence: number;
  zone?: string | null;
  now?: Date | null;
}): Snapshot {
  const options = resolveOptions({
    sequence: input.sequence,
    ...(input.zone === undefined ? {} : { zone: input.zone }),
    ...(input.now === undefined ? {} : { now: input.now }),
  });
  const zone = options.zone;
  const now = options.now;
  const formatter = formatterFor(zone);

  const events: { start: number; lines: string[] }[] = [];
  for (const day of input.days) {
    for (const block of day.blocks) {
      if (block.interrupted) continue;
      const window = blockWindow(day.day, block, formatter);
      if (window === null) continue;
      events.push({
        start: window.start.getTime(),
        lines: eventLines(day.day, block, options.sequence, zone, formatter, now),
      });
    }
  }
  events.sort((a, b) => a.start - b.start);

  const years = new Set<number>();
  for (const day of input.days) {
    const year = Number(day.day.slice(0, 4));
    if (Number.isInteger(year)) years.add(year);
  }

  const calendarName =
    input.kind === 'day'
      ? `Personal Productivity · day ${input.anchor}`
      : `Personal Productivity · week of ${input.anchor}`;

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Personal Productivity//Static snapshot//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeText(calendarName)}`,
    `X-WR-TIMEZONE:${zone}`,
  ];

  if (events.length > 0 && years.size > 0) {
    lines.push(...vtimezone(zone, [...years]));
  }
  for (const event of events) lines.push(...event.lines);
  lines.push('END:VCALENDAR');

  return {
    text: `${lines.map(foldLine).join('\r\n')}\r\n`,
    filename: `ppd-${input.kind}-${input.anchor}.ics`,
  };
}

export function daySnapshot(
  day: { day: string; blocks: readonly IcsBlock[] },
  options: Partial<SnapshotOptions> = {},
): Snapshot {
  return buildSnapshot({
    kind: 'day',
    days: [{ day: day.day, blocks: day.blocks }],
    anchor: day.day,
    sequence: options.sequence ?? 0,
    ...(options.zone === undefined ? {} : { zone: options.zone }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
}

export function weekSnapshot(
  week: IcsWeek,
  options: Partial<SnapshotOptions> = {},
): Snapshot {
  return buildSnapshot({
    kind: 'week',
    days: week.days.map((day) => ({ day: day.day, blocks: day.blocks })),
    anchor: week.start,
    sequence: options.sequence ?? 0,
    ...(options.zone === undefined ? {} : { zone: options.zone }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
}

// ---------- the export counter ----------

export const ICS_SEQUENCE_KEY = 'ppd.ics.sequence';

/**
 * The next export's `SEQUENCE`. A counter in `localStorage`, so a second
 * generation of the same day is a later generation to the calendar that
 * imports it. Without storage the counter is 0: still a valid file, just not
 * distinguishable from the first one.
 */
export function peekSequence(store: AlertStorage | null = browserStorage()): number {
  if (!store) return 0;
  try {
    const raw = store.getItem(ICS_SEQUENCE_KEY);
    const previous = raw === null ? 0 : Number.parseInt(raw, 10);
    return Number.isFinite(previous) && previous >= 0 ? previous + 1 : 1;
  } catch {
    return 0;
  }
}

export function nextSequence(store: AlertStorage | null = browserStorage()): number {
  if (!store) return 0;
  try {
    const next = peekSequence(store);
    store.setItem(ICS_SEQUENCE_KEY, String(next));
    return next;
  } catch {
    return 0;
  }
}

/**
 * Hand the file to the browser. A Blob and a temporary object URL: no server,
 * no upload, no dependency. The URL is revoked after the click so the page
 * does not hold the calendar in memory.
 */
export function downloadSnapshot(text: string, filename: string): void {
  if (typeof document === 'undefined') return;
  const blob = new Blob([text], { type: 'text/calendar;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  globalThis.setTimeout(() => URL.revokeObjectURL(url), 0);
}
