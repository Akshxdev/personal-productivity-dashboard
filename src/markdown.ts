/**
 * The note grammar (ADR 0003): a note is markdown text rendered by a small
 * renderer, not a rich-text document. This module is pure — the same functions
 * parse the text for the preview, decide what the format strip inserts, and
 * derive the key that ties a `- [ ]` line to its stored tick. No DOM, no
 * dependency, and no HTML is ever built here: the preview renders these nodes
 * as React elements, so text stays text.
 *
 * The grammar is deliberately small: headings, paragraphs, bullets, checkbox
 * lines, bold, italic, inline code and links. Anything else is literal text.
 */

export type NoteFormat = 'bold' | 'italic' | 'heading' | 'list' | 'checkbox' | 'link';

export interface NoteFormatAction {
  format: NoteFormat;
  /** The visible glyph or letter on the strip's button. */
  glyph: string;
  /** The accessible name and tooltip: what the button inserts. */
  label: string;
}

export const NOTE_FORMATS: readonly NoteFormatAction[] = [
  { format: 'bold', glyph: 'B', label: 'Bold' },
  { format: 'italic', glyph: 'I', label: 'Italic' },
  { format: 'heading', glyph: 'H', label: 'Heading' },
  { format: 'list', glyph: '•', label: 'List' },
  { format: 'checkbox', glyph: '☐', label: 'Checkbox' },
  { format: 'link', glyph: '↗', label: 'Link' },
];

export type Span =
  | { type: 'text'; text: string }
  | { type: 'strong'; children: Span[] }
  | { type: 'em'; children: Span[] }
  | { type: 'code'; text: string }
  | { type: 'link'; href: string; children: Span[] };

export type NoteNode =
  | { type: 'heading'; level: 1 | 2 | 3; spans: Span[] }
  | { type: 'paragraph'; spans: Span[] }
  | { type: 'list'; items: Span[][] }
  | {
      type: 'checkbox';
      /** Stable across text edits: a hash of the label plus its occurrence. */
      key: string;
      /** The label as plain words, for the checkbox's accessible name. */
      label: string;
      /** The state typed into the text: `- [x]`. Stored state wins over it. */
      checkedInText: boolean;
      spans: Span[];
    };

/**
 * The link schemes this page will render. A note is local text, but a link is
 * a click away from the page; `javascript:` and `data:` are markup pretending
 * to be a link, so they stay literal text.
 */
const SAFE_SCHEME = /^(https?:\/\/|mailto:)/i;

export function safeHref(raw: string): string | null {
  const value = raw.trim();
  if (value.length === 0) return null;
  if (!SAFE_SCHEME.test(value)) return null;
  // A control character could break the attribute or hide the real target.
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  return value;
}

/** Collapse a label the way the tick key does, so whitespace edits keep a tick. */
export function normalizeCheckLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ');
}

/** FNV-1a, base 36. Short, stable, and no dependency needed for a local key. */
function hashLabel(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

/**
 * The key a checkbox line's tick is stored under. It is derived from the label
 * and the label's occurrence in the note, never from the line number: adding a
 * line above a ticked box must not move its tick to another box. Two identical
 * labels get distinct keys by occurrence, and stay distinct through an edit
 * elsewhere in the text.
 */
export function checkboxKey(label: string, occurrence: number): string {
  const count = Number.isInteger(occurrence) && occurrence > 0 ? occurrence : 0;
  return `${hashLabel(normalizeCheckLabel(label))}-${count}`;
}

const CHECKBOX_LINE = /^(\s*[-*]\s+\[)([ xX])(\]\s*)(.*)$/;

/**
 * Flip one checkbox line in the text itself.
 *
 * The text is the record: a tick is an edit of the note, not a second store
 * beside it (the fix #23 owes ADR 0003). Only the mark inside the brackets
 * changes — the line keeps its position, its indentation and its label — so a
 * tick can never reorder the text, and a reload reads the tick back out of the
 * same line. A key that is not in the text changes nothing.
 */
export function setCheckboxInText(markdown: string, key: string, checked: boolean): string {
  if (typeof markdown !== 'string' || markdown.length === 0) return markdown;

  const lines = markdown.split('\n');
  const occurrences = new Map<string, number>();

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const match = CHECKBOX_LINE.exec(line);
    if (!match) continue;

    const label = (match[4] ?? '').trim();
    const normalized = normalizeCheckLabel(label);
    const occurrence = occurrences.get(normalized) ?? 0;
    occurrences.set(normalized, occurrence + 1);
    if (checkboxKey(label, occurrence) !== key) continue;

    const mark = checked ? 'x' : ' ';
    lines[index] = `${match[1] ?? ''}${mark}${match[3] ?? ''}${match[4] ?? ''}`;
    return lines.join('\n');
  }

  return markdown;
}

/**
 * The tick state a key has in the text: `true`, `false`, or `null` when the
 * text has no such box. It goes through `parseNote`, so the key means the same
 * thing here as it does in the preview.
 */
export function checkStateInText(markdown: string, key: string): boolean | null {
  for (const node of parseNote(markdown)) {
    if (node.type === 'checkbox' && node.key === key) return node.checkedInText;
  }
  return null;
}

/**
 * Fold tick state stored beside an older note into its text, once. Older notes
 * kept their ticks in `note_checks`; the text is where a tick belongs now, so
 * the drawer writes each ticked box into its line before it edits the note.
 */
export function applyChecksToText(
  markdown: string,
  checks: Readonly<Record<string, boolean>>,
): string {
  let text = markdown;
  for (const [key, checked] of Object.entries(checks)) {
    if (checked === true) text = setCheckboxInText(text, key, true);
  }
  return text;
}

/** The words a span tree reads as, for labels and for a plain-text fallback. */
export function plainText(spans: readonly Span[]): string {
  let text = '';
  for (const span of spans) {
    if (span.type === 'text') text += span.text;
    else if (span.type === 'code') text += span.text;
    else text += plainText(span.children);
  }
  return text;
}

/**
 * Parse inline markdown. Unclosed markers are literal text, which is what a
 * person typing `**` and not finishing it expects to see. Emphasis inside a
 * link label is allowed; markup inside inline code is not.
 */
export function parseInline(text: string): Span[] {
  const spans: Span[] = [];
  let buffer = '';
  let index = 0;

  const flush = () => {
    if (buffer.length > 0) {
      spans.push({ type: 'text', text: buffer });
      buffer = '';
    }
  };

  while (index < text.length) {
    const char = text[index];

    if (char === '`') {
      const close = text.indexOf('`', index + 1);
      if (close > index + 1) {
        flush();
        spans.push({ type: 'code', text: text.slice(index + 1, close) });
        index = close + 1;
        continue;
      }
    }

    if (text.startsWith('**', index)) {
      const close = text.indexOf('**', index + 2);
      if (close > index + 2) {
        flush();
        spans.push({ type: 'strong', children: parseInline(text.slice(index + 2, close)) });
        index = close + 2;
        continue;
      }
    }

    if (char === '*') {
      const close = text.indexOf('*', index + 1);
      if (close > index + 1) {
        flush();
        spans.push({ type: 'em', children: parseInline(text.slice(index + 1, close)) });
        index = close + 1;
        continue;
      }
    }

    if (char === '[') {
      const close = text.indexOf(']', index + 1);
      if (close > index + 1 && text[close + 1] === '(') {
        const end = text.indexOf(')', close + 2);
        if (end > close + 2) {
          flush();
          const href = safeHref(text.slice(close + 2, end));
          if (href) {
            spans.push({
              type: 'link',
              href,
              children: parseInline(text.slice(index + 1, close)),
            });
          } else {
            // Not a link this page will render: keep every character visible.
            buffer += text.slice(index, end + 1);
          }
          index = end + 1;
          continue;
        }
      }
    }

    buffer += char;
    index += 1;
  }

  flush();
  return spans;
}

const HEADING_LINE = /^(#{1,3})\s+(.*)$/;
const CHECK_LINE = /^\s*[-*]\s+\[([ xX])\]\s*(.*)$/;
const BULLET_LINE = /^\s*[-*]\s+(.*)$/;

/**
 * Parse a whole note into block nodes. Empty and whitespace-only notes produce
 * no nodes: the drawer's empty state is the page's, not a fake paragraph.
 */
export function parseNote(markdown: string): NoteNode[] {
  if (typeof markdown !== 'string' || markdown.trim().length === 0) return [];

  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const nodes: NoteNode[] = [];
  const occurrences = new Map<string, number>();
  let paragraph: string[] = [];
  let bullets: Span[][] = [];

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    nodes.push({ type: 'paragraph', spans: parseInline(paragraph.join('\n')) });
    paragraph = [];
  };

  const flushBullets = () => {
    if (bullets.length === 0) return;
    nodes.push({ type: 'list', items: bullets });
    bullets = [];
  };

  for (const line of lines) {
    if (line.trim().length === 0) {
      flushParagraph();
      flushBullets();
      continue;
    }

    const heading = HEADING_LINE.exec(line);
    if (heading) {
      flushParagraph();
      flushBullets();
      const level = (heading[1] ?? '').length as 1 | 2 | 3;
      nodes.push({ type: 'heading', level, spans: parseInline(heading[2] ?? '') });
      continue;
    }

    const check = CHECK_LINE.exec(line);
    if (check) {
      flushParagraph();
      flushBullets();
      const label = (check[2] ?? '').trim();
      const normalized = normalizeCheckLabel(label);
      const occurrence = occurrences.get(normalized) ?? 0;
      occurrences.set(normalized, occurrence + 1);
      const spans = parseInline(label);
      nodes.push({
        type: 'checkbox',
        key: checkboxKey(label, occurrence),
        label: plainText(spans).length > 0 ? plainText(spans) : 'Checkbox',
        checkedInText: (check[1] ?? '').toLowerCase() === 'x',
        spans,
      });
      continue;
    }

    const bullet = BULLET_LINE.exec(line);
    if (bullet) {
      flushParagraph();
      bullets.push(parseInline((bullet[1] ?? '').trim()));
      continue;
    }

    flushBullets();
    paragraph.push(line);
  }

  flushParagraph();
  flushBullets();
  return nodes;
}

export interface FormatInput {
  text: string;
  /** Selection start, a UTF-16 offset into `text`. */
  start: number;
  /** Selection end; may be before `start`, as a backwards selection is. */
  end: number;
}

export interface FormatOutput {
  text: string;
  /** Where the selection should sit after the edit. */
  start: number;
  end: number;
}

function clampIndex(value: number, length: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(Math.max(Math.trunc(value), 0), length);
}

function wrapInline(
  text: string,
  start: number,
  end: number,
  marker: string,
  placeholder: string,
): FormatOutput {
  const selected = text.slice(start, end);
  const inner = selected.length > 0 ? selected : placeholder;
  const next = `${text.slice(0, start)}${marker}${inner}${marker}${text.slice(end)}`;
  const selectionStart = start + marker.length;
  return { text: next, start: selectionStart, end: selectionStart + inner.length };
}

function insertLink(text: string, start: number, end: number): FormatOutput {
  const selected = text.slice(start, end);
  const label = selected.length > 0 ? selected : 'text';
  const next = `${text.slice(0, start)}[${label}](url)${text.slice(end)}`;
  const labelStart = start + 1;
  return { text: next, start: labelStart, end: labelStart + label.length };
}

const HEADING_PREFIX = /^#{1,3}\s+/;
const BULLET_PREFIX = /^[ \t]*- (?!\[[ xX]\] )/;
const CHECKBOX_PREFIX = /^[ \t]*- \[[ xX]\] /;

interface LineEdit {
  lineStart: number;
  removeLength: number;
  insert: string;
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') starts.push(index + 1);
  }
  return starts;
}

function lineIndexAt(starts: readonly number[], position: number): number {
  let index = 0;
  for (let candidate = 0; candidate < starts.length; candidate += 1) {
    const lineStart = starts[candidate];
    if (lineStart === undefined || lineStart > position) break;
    index = candidate;
  }
  return index;
}

/**
 * Insert or remove a line marker across the selected lines. Heading applies to
 * the caret's line; list and checkbox apply to every line the selection
 * touches, so a block of lines becomes a block of bullets in one gesture.
 * A checkbox line is never turned into a plain bullet by the list button.
 */
function toggleLinePrefix(
  text: string,
  start: number,
  end: number,
  format: 'heading' | 'list' | 'checkbox',
): FormatOutput {
  const starts = lineStarts(text);
  const endProbe = end > start && text[end - 1] === '\n' ? end - 1 : end;
  const first = lineIndexAt(starts, start);
  const last = format === 'heading' ? first : Math.max(first, lineIndexAt(starts, endProbe));

  const edits: LineEdit[] = [];
  let applicable = 0;
  let removable = 0;

  for (let index = first; index <= last; index += 1) {
    const lineStart = starts[index] ?? text.length;
    const nextStart = starts[index + 1];
    const lineEnd = nextStart === undefined ? text.length : nextStart - 1;
    const line = text.slice(lineStart, lineEnd);

    // A checkbox is its own kind of line; the list button leaves it alone.
    if (format === 'list' && CHECKBOX_PREFIX.test(line)) continue;
    applicable += 1;

    const pattern =
      format === 'heading' ? HEADING_PREFIX : format === 'list' ? BULLET_PREFIX : CHECKBOX_PREFIX;
    const match = pattern.exec(line);
    if (match) removable += 1;
    edits.push({
      lineStart,
      removeLength: match ? match[0].length : 0,
      insert: match ? '' : format === 'heading' ? '## ' : format === 'list' ? '- ' : '- [ ] ',
    });
  }

  if (edits.length === 0) return { text, start, end };

  const removing = applicable > 0 && removable === applicable;
  const applied = edits.map((edit) => ({
    ...edit,
    removeLength: removing ? edit.removeLength : 0,
    insert: removing ? '' : edit.insert,
  }));

  let next = text;
  let newStart = start;
  let newEnd = end;

  // Apply from the end so earlier offsets stay valid, and shift the selection
  // by the same deltas. A caret exactly at a line start moves past an inserted
  // marker, and stays put when a marker is removed from under it.
  for (let index = applied.length - 1; index >= 0; index -= 1) {
    const edit = applied[index];
    if (!edit) continue;
    const removeLength = removing ? edit.removeLength : 0;
    const insert = removing ? '' : edit.insert;
    next =
      next.slice(0, edit.lineStart) +
      insert +
      next.slice(edit.lineStart + removeLength);

    const shift = (position: number): number => {
      if (edit.lineStart > position) return 0;
      if (edit.lineStart === position) return insert.length > 0 ? insert.length : 0;
      return insert.length - removeLength;
    };
    newStart += shift(start);
    newEnd += shift(end);
  }

  return { text: next, start: newStart, end: newEnd };
}

/**
 * Apply the format strip's action to the editor's text and selection. Pure, so
 * the caret rules are tested without a browser. The returned selection is what
 * the textarea should hold afterwards, never a lost caret.
 */
export function applyFormat(input: FormatInput, format: NoteFormat): FormatOutput {
  const length = input.text.length;
  let start = clampIndex(input.start, length);
  let end = clampIndex(input.end, length);
  if (start > end) [start, end] = [end, start];

  switch (format) {
    case 'bold':
      return wrapInline(input.text, start, end, '**', 'bold');
    case 'italic':
      return wrapInline(input.text, start, end, '*', 'italic');
    case 'link':
      return insertLink(input.text, start, end);
    case 'heading':
    case 'list':
    case 'checkbox':
      return toggleLinePrefix(input.text, start, end, format);
  }
}
