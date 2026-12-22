/**
 * Pure checkbox helpers shared between `src/markdown.ts` and `service/notes.mjs`.
 * Zero dependencies: both the browser bundle and Node service import one rule.
 */

const CHECKBOX_LINE = /^(\s*[-*]\s+\[)([ xX])(\]\s*)(.*)$/;

/** Collapse a label the way the tick key does, so whitespace edits keep a tick. */
export function normalizeCheckLabel(label) {
  return String(label).trim().replace(/\s+/g, ' ');
}

/** FNV-1a, base 36. Short, stable, and no dependency needed for a local key. */
function hashLabel(value) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

/**
 * The key a checkbox line's tick is stored under: derived from the label and
 * its occurrence in the note, never from the line number.
 */
export function checkboxKey(label, occurrence) {
  const count = Number.isInteger(occurrence) && occurrence > 0 ? occurrence : 0;
  return `${hashLabel(normalizeCheckLabel(label))}-${count}`;
}

/**
 * Flip one checkbox line in the Markdown text itself. Returns the updated
 * Markdown when a matching line exists, or the input unchanged when none does.
 */
export function setCheckboxInText(markdown, key, checked) {
  if (typeof markdown !== 'string' || markdown.length === 0) return markdown;

  const lines = markdown.split('\n');
  const occurrences = new Map();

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

/** True when `markdown` contains a checkbox line whose key matches `key`. */
export function hasCheckboxKey(markdown, key) {
  if (typeof markdown !== 'string' || markdown.length === 0) return false;
  const lines = markdown.split('\n');
  const occurrences = new Map();
  for (const line of lines) {
    const match = CHECKBOX_LINE.exec(line);
    if (!match) continue;
    const label = (match[4] ?? '').trim();
    const normalized = normalizeCheckLabel(label);
    const occurrence = occurrences.get(normalized) ?? 0;
    occurrences.set(normalized, occurrence + 1);
    if (checkboxKey(label, occurrence) === key) return true;
  }
  return false;
}
