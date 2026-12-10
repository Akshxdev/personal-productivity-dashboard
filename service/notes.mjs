import { appendEvent, transact } from './events.mjs';

/**
 * Notes are mutable records, not projections (ADR 0001): a note is authored,
 * updated in place, and never rebuilt from events. ADR 0003 fixes the shape: a
 * note is one markdown text field, and the tick state of `- [ ]` lines lives in
 * its own table because markdown cannot hold it.
 *
 * Writing a note also appends a `note_written` event, so "a note was written on
 * this day at this time" stays in the append-only record even though the note
 * itself is edited in place. A tick is not an event: it is state beside the
 * text, and the event vocabulary in the spec has no checkbox event.
 */

export const MAX_NOTE_LENGTH = 20_000;
export const MAX_CHECK_KEY_LENGTH = 32;

/**
 * A check key is derived from the line's label by the page
 * (`src/markdown.ts`, `checkboxKey`): a base-36 hash and an occurrence number.
 * The service validates the shape so a caller cannot store arbitrary keys.
 */
const CHECK_KEY_PATTERN = /^[a-z0-9]+(-[0-9]{1,3})?$/;

/**
 * @param {string} error
 * @param {string} detail
 * @param {number} [status]
 * @returns {{ ok: false, error: string, detail: string, status?: number }}
 */
function invalid(error, detail, status) {
  return status === undefined
    ? { ok: false, error, detail }
    : { ok: false, error, detail, status };
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The body of a PUT /api/notes/:date. An empty or whitespace-only note is a
 * real note — the page says "empty", not "missing" — so it is stored verbatim
 * rather than refused or trimmed.
 *
 * @param {unknown} input
 * @returns {{ ok: true, value: string } | { ok: false, error: string, detail: string }}
 */
export function validateNote(input) {
  if (!isRecord(input)) {
    return invalid('invalid_body', 'Expected a JSON object.');
  }
  if (typeof input.markdown !== 'string') {
    return invalid('invalid_note', 'markdown must be a string.');
  }
  if (input.markdown.length > MAX_NOTE_LENGTH) {
    return invalid(
      'invalid_note',
      `markdown must be at most ${MAX_NOTE_LENGTH} characters.`,
    );
  }
  return { ok: true, value: input.markdown };
}

/**
 * The body of a PUT /api/notes/:date that may carry the version it was based
 * on. `baseUpdatedAt` is optional: an older caller that sends only the text
 * keeps the last-write-wins behaviour, while the archive sends the
 * `updatedAt` it read and the service refuses a stale write. `null` is a real
 * base - "the note did not exist yet".
 *
 * @param {unknown} input
 * @returns {{ ok: true, value: { markdown: string, baseUpdatedAt: string | null | undefined } } | { ok: false, error: string, detail: string }}
 */
export function validateNoteWrite(input) {
  const text = validateNote(input);
  if (!text.ok) return text;
  const record = /** @type {Record<string, unknown>} */ (input);
  if (!Object.prototype.hasOwnProperty.call(record, 'baseUpdatedAt')) {
    return { ok: true, value: { markdown: text.value, baseUpdatedAt: undefined } };
  }
  const base = record.baseUpdatedAt;
  if (base !== null && typeof base !== 'string') {
    return invalid('invalid_base', 'baseUpdatedAt must be the note updatedAt string, or null.');
  }
  return { ok: true, value: { markdown: text.value, baseUpdatedAt: base } };
}

/**
 * The body of a POST /api/notes/:date/checks.
 *
 * @param {unknown} input
 * @returns {{ ok: true, value: { key: string, checked: boolean } } | { ok: false, error: string, detail: string }}
 */
export function validateCheck(input) {
  if (!isRecord(input)) {
    return invalid('invalid_body', 'Expected a JSON object.');
  }
  if (typeof input.key !== 'string' || input.key.length === 0) {
    return invalid('invalid_check', 'key must be a non-empty string.');
  }
  if (input.key.length > MAX_CHECK_KEY_LENGTH || !CHECK_KEY_PATTERN.test(input.key)) {
    return invalid('invalid_check', 'key must be a checkbox key such as "1a2b3c-0".');
  }
  if (typeof input.checked !== 'boolean') {
    return invalid('invalid_check', 'checked must be true or false.');
  }
  return { ok: true, value: { key: input.key, checked: input.checked } };
}

/**
 * Read a date's note. A missing note is not an error: the page must render an
 * empty editor for a day nobody has written about, and `saved: false` is the
 * fact that distinguishes "empty but written" from "never written".
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 * @returns {{ date: string, markdown: string, checks: Record<string, boolean>, updatedAt: string | null, saved: boolean }}
 */
export function readNote(db, dayKey) {
  const row = db
    .prepare('SELECT markdown, updated_at FROM notes WHERE day = ?')
    .get(dayKey);

  /** @type {Record<string, boolean>} */
  const checks = {};
  const checkRows = db
    .prepare('SELECT check_key, checked FROM note_checks WHERE day = ? ORDER BY check_key')
    .all(dayKey);
  for (const check of checkRows) {
    if (Number(check.checked) === 1) checks[String(check.check_key)] = true;
  }

  if (!row) {
    return { date: dayKey, markdown: '', checks, updatedAt: null, saved: false };
  }

  return {
    date: dayKey,
    markdown: String(row.markdown),
    checks,
    updatedAt: String(row.updated_at),
    saved: true,
  };
}

/**
 * Every note the projection holds, newest day first. This is the Cadence
 * archive's single source: the `notes` table itself, never a second replay
 * of the log in the page, so the archive and the drawer cannot disagree
 * about ordering, day-key validity, or a write they cannot read.
 *
 * Blank notes are excluded here rather than by the caller: a cleared note
 * is a note with nothing to read, and every reader agrees on that.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {{ date: string, markdown: string, updatedAt: string }[]}
 */
export function listNotes(db) {
  const rows = db
    .prepare(
      `SELECT day, markdown, updated_at FROM notes
        ORDER BY day DESC`,
    )
    .all();
  return rows
    .map((row) => ({
      date: String(row.day),
      markdown: String(row.markdown),
      updatedAt: String(row.updated_at),
    }))
    // Blank means what JavaScript calls blank. SQLite's `trim()` removes only
    // the space character, so a note of tabs, newlines or non-breaking spaces
    // would survive the SQL filter while every reader in the page — which
    // tests `.trim().length` — calls it empty. Filter here, with the same
    // `.trim()` the readers use, so the archive and the drawer agree.
    .filter((note) => note.markdown.trim().length > 0);
}

/**
 * Write a date's note. A second write is an edit of the same single row, never
 * a duplicate: the date is the primary key.
 *
 * The text is the record of its own ticks (ADR 0003, the fix #23 owes): a tick
 * is written as `- [x]` in the line it belongs to, and `note_checks` is only
 * the place older notes kept it. So a write folds that legacy state into the
 * text and clears the table: without the clear, `readNote` would hand back a
 * tick for a box the new text has unticked, and the box would spring back on
 * the next open. The page folds the ticks into the text before it edits
 * (`applyChecksToText`), so a box the edit left alone is still ticked.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 * @param {unknown} input
 * @param {Date} [now]
 * @returns {{ ok: true, note: ReturnType<typeof readNote> } | { ok: false, error: string, detail: string }}
 */
export function writeNote(db, dayKey, input, now = new Date()) {
  const validated = validateNoteWrite(input);
  if (!validated.ok) return validated;

  const { markdown, baseUpdatedAt } = validated.value;
  const existing = db.prepare('SELECT updated_at FROM notes WHERE day = ?').get(dayKey);
  const currentAt = existing ? String(existing.updated_at) : null;

  // A write that names its base is only valid against that exact version. The
  // comparison is here, in the same synchronous function as the write, so no
  // other commit can slip between the check and the transaction.
  if (baseUpdatedAt !== undefined && baseUpdatedAt !== currentAt) {
    return invalid('note_conflict', 'The note changed since it was read.', 409);
  }

  // updatedAt is the version a writer bases on, so it must change on every
  // write even when two land in the same millisecond; a repeated version
  // would let a stale write pass the check above.
  let at = now.toISOString();
  if (currentAt !== null && at <= currentAt) {
    const bumped = Date.parse(currentAt);
    at = Number.isFinite(bumped) ? new Date(bumped + 1).toISOString() : at;
  }

  transact(db, () => {
    db.prepare(
      `INSERT INTO notes (day, markdown, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT (day) DO UPDATE
         SET markdown = excluded.markdown,
             updated_at = excluded.updated_at`,
    ).run(dayKey, markdown, at);

    // The text now says which boxes are ticked; the old table must not.
    db.prepare('DELETE FROM note_checks WHERE day = ?').run(dayKey);

    appendEvent(db, {
      at,
      // The event names the day the note belongs to, the way block_created
      // does: a note written today about 2026-12-01 belongs to 2026-12-01.
      day: dayKey,
      type: 'note_written',
      payload: { day: dayKey, markdown },
    });
  });

  return { ok: true, note: readNote(db, dayKey) };
}

/**
 * Record the tick state of one checkbox line. The note must exist: a box can
 * only be ticked in text that has been written. Unticking removes the row, so
 * the table holds only ticks, not a growing history of every toggle.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 * @param {unknown} input
 * @returns {{ ok: true, note: ReturnType<typeof readNote> } | { ok: false, error: string, detail: string }}
 */
/**
 * Tick or untick one `- [ ]` line of a note. A tick is state beside the text,
 * not an event, so it carries no timestamp of its own and takes no clock.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 * @param {unknown} input
 */
export function writeCheck(db, dayKey, input) {
  const validated = validateCheck(input);
  if (!validated.ok) return validated;

  const { key, checked } = validated.value;
  const exists = db.prepare('SELECT 1 AS present FROM notes WHERE day = ?').get(dayKey);
  if (!exists) {
    return invalid('not_found', 'No note for that date.');
  }

  transact(db, () => {
    if (checked) {
      db.prepare(
        `INSERT INTO note_checks (day, check_key, checked)
         VALUES (?, ?, 1)
         ON CONFLICT (day, check_key) DO UPDATE SET checked = 1`,
      ).run(dayKey, key);
      return;
    }
    db.prepare('DELETE FROM note_checks WHERE day = ? AND check_key = ?').run(dayKey, key);
  });

  return { ok: true, note: readNote(db, dayKey) };
}
