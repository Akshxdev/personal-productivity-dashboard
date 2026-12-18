import { describe, expect, it } from 'vitest';
import {
  blockUid,
  buildSnapshot,
  daySnapshot,
  escapeText,
  foldLine,
  nextSequence,
  weekSnapshot,
  type IcsBlock,
} from './ics';
import type { AlertStorage } from './schedule';

/**
 * The snapshot's contract with a calendar: one event per block, two alarms per
 * event, a UID that survives a second generation, and text a parser can read
 * after it has been escaped and folded. The zone is chosen rather than read
 * from the machine, so the assertions are the same in every timezone.
 */

const NOW = new Date(Date.UTC(2026, 11, 6, 9, 0, 0));
const ZONE = 'Europe/London';

const report: IcsBlock = {
  id: 'block-a',
  title: 'Write the report',
  startMin: 10 * 60,
  endMin: 11 * 60,
};

const reply: IcsBlock = {
  id: 'block-b',
  title: 'Reply to Sam',
  startMin: 14 * 60,
  endMin: 15 * 60,
};

const blocks: readonly IcsBlock[] = [report, reply];

function snapshot(title: string) {
  return buildSnapshot({
    kind: 'day',
    anchor: '2026-12-07',
    days: [{ day: '2026-12-07', blocks: [{ ...report, title }] }],
    sequence: 1,
    zone: ZONE,
    now: NOW,
  });
}

function count(text: string, marker: string): number {
  return text.split(marker).length - 1;
}

function uids(text: string): string[] {
  return text
    .split('\r\n')
    .filter((line) => line.startsWith('UID:'))
    .map((line) => line.slice('UID:'.length));
}

describe('the .ics snapshot', () => {
  const day = daySnapshot(
    { day: '2026-12-07', blocks },
    { sequence: 1, zone: ZONE, now: NOW },
  );

  it('writes one VEVENT per block with two VALARMs each', () => {
    expect(count(day.text, 'BEGIN:VEVENT')).toBe(2);
    expect(count(day.text, 'BEGIN:VALARM')).toBe(4);
    expect(count(day.text, 'TRIGGER:-PT15M')).toBe(2);
    expect(count(day.text, 'TRIGGER:PT0M')).toBe(2);
  });

  it('leaves an interrupted block out of the snapshot', () => {
    const displaced = {
      ...report,
      id: 'block-displaced',
      title: 'Displaced work',
      interrupted: true,
    } as IcsBlock;
    const snapshot = daySnapshot(
      { day: '2026-12-07', blocks: [report, displaced] },
      { sequence: 1, zone: ZONE, now: NOW },
    );

    expect(snapshot.text).not.toContain('Displaced work');
    expect(count(snapshot.text, 'BEGIN:VEVENT')).toBe(1);
  });

  it('writes the window in the browser zone, with a TZID', () => {
    expect(day.text).toContain('DTSTART;TZID=Europe/London:20261207T100000');
    expect(day.text).toContain('DTEND;TZID=Europe/London:20261207T110000');
    expect(day.text).toContain('BEGIN:VTIMEZONE');
    expect(day.text).toContain('TZID:Europe/London');
    // 2026 in London: GMT in winter, BST in summer, both in the definition.
    expect(day.text).toContain('TZOFFSETTO:+0000');
    expect(day.text).toContain('TZOFFSETTO:+0100');
  });

  it('is CRLF throughout and folds every line at 75 octets', () => {
    expect(day.text.startsWith('BEGIN:VCALENDAR\r\n')).toBe(true);
    expect(day.text.endsWith('END:VCALENDAR\r\n')).toBe(true);
    expect(day.text).not.toMatch(/[^\r]\n/);

    const long = snapshot(
      'A title long enough to need folding, because a line cannot be seventy-six octets and a title is free text',
    );
    for (const line of long.text.split('\r\n')) {
      expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75);
    }
  });

  it('keeps the UID stable across generations and moves SEQUENCE forward', () => {
    const first = snapshot('Write the report');
    const second = buildSnapshot({
      kind: 'day',
      anchor: '2026-12-07',
      days: [{ day: '2026-12-07', blocks: [{ ...report, title: 'Write the report' }] }],
      sequence: 2,
      zone: ZONE,
      now: new Date(NOW.getTime() + 86_400_000),
    });

    expect(uids(first.text)).toHaveLength(1);
    expect(uids(second.text)).toEqual(uids(first.text));
    expect(blockUid('block-a')).toBe('block-a@personal-productivity.local');
    expect(first.text).toContain('SEQUENCE:1');
    expect(second.text).toContain('SEQUENCE:2');
  });

  it('escapes a comma and a semicolon in the title', () => {
    const escaped = snapshot('Write the report, phase 1; done');
    expect(escaped.text).toContain('SUMMARY:Write the report\\, phase 1\\; done');
    expect(escaped.text).not.toContain('SUMMARY:Write the report, phase 1; done');
  });

  it('escapes backslashes and newlines rather than breaking the line', () => {
    expect(escapeText('a\\b')).toBe('a\\\\b');
    expect(escapeText('one\ntwo')).toBe('one\\ntwo');
    expect(escapeText('a;b,c')).toBe('a\\;b\\,c');
    const multi = snapshot('Plan\nwith a return');
    expect(multi.text).toContain('SUMMARY:Plan\\nwith a return');
  });

  it('skips a block whose day key cannot be read', () => {
    const broken = buildSnapshot({
      kind: 'day',
      anchor: 'nonsense',
      days: [{ day: 'nonsense', blocks }],
      sequence: 1,
      zone: ZONE,
      now: NOW,
    });
    expect(count(broken.text, 'BEGIN:VEVENT')).toBe(0);
    expect(broken.text).toContain('BEGIN:VCALENDAR');
  });

  it('names the file after the day it covers', () => {
    expect(day.filename).toBe('ppd-day-2026-12-07.ics');
  });

  it('writes a whole week as its seven days, named after the Monday', () => {
    const week = {
      start: '2026-12-07',
      end: '2026-12-13',
      days: [
        { day: '2026-12-07', sealed: false, blocks: [report], stats: { plannedMinutes: 60, workedMinutes: 0 } },
        { day: '2026-12-08', sealed: false, blocks: [reply], stats: { plannedMinutes: 60, workedMinutes: 0 } },
      ],
    };
    const snapshot = weekSnapshot(week, { sequence: 1, zone: ZONE, now: NOW });

    expect(count(snapshot.text, 'BEGIN:VEVENT')).toBe(2);
    expect(snapshot.text).toContain('X-WR-CALNAME:Personal Productivity · week of 2026-12-07');
    expect(snapshot.filename).toBe('ppd-week-2026-12-07.ics');
  });
});

describe('the export counter', () => {
  it('moves forward once per generation and survives a reload', () => {
    const backing: Record<string, string> = {};
    const store: AlertStorage = {
      getItem: (key) => backing[key] ?? null,
      setItem: (key, value) => {
        backing[key] = value;
      },
    };

    expect(nextSequence(store)).toBe(1);
    expect(nextSequence(store)).toBe(2);
  });

  it('is 0 without storage, which is still a valid file', () => {
    expect(nextSequence(null)).toBe(0);
  });
});

describe('foldLine', () => {
  it('leaves a short line alone', () => {
    expect(foldLine('SUMMARY:short')).toBe('SUMMARY:short');
  });

  it('starts every continuation with a space', () => {
    const folded = foldLine(`SUMMARY:${'x'.repeat(200)}`);
    const lines = folded.split('\r\n');
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines.slice(1)) expect(line.startsWith(' ')).toBe(true);
  });
});
