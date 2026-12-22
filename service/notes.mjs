import { randomUUID } from 'node:crypto';
import { isDayKey } from './day.mjs';
import { appendEvent, transact } from './events.mjs';
import { hasCheckboxKey, setCheckboxInText } from './note-markdown.mjs';

/**
 * Notes are mutable records, not projections (ADR 0001): a note is authored,
 * updated in place, and never rebuilt from events. ADR 0003 fixes the shape: a
 * note is one markdown text field, and the tick state of `- [ ]` lines lives in
 * its own table because markdown cannot hold it. ADR 0009 evolves that shape:
 * a calendar day can hold multiple independent notes, each with a stable id, an
 * optional title, markdown, creation and update timestamps, and its own ticks.
 *
 * Creating, editing and deleting a note append `note_created`, `note_written`
 * and `note_deleted` events, so the facts stay in the append-only record even
 * though the note rows themselves are mutable. A tick is not an event: it is
 * state beside the text, keyed per note (`note_id`, `check_key`).
 *
 * The legacy day-keyed helpers (`readNote`, `writeNote`, `writeCheck`) remain
 * as compatibility shims over the latest note on that day, while the id-keyed
 * helpers serve the multi-note API.
 */

export const MAX_NOTE_LENGTH = 20_000;
export const MAX_NOTE_TITLE_LENGTH = 200;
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
 * @param {Record<string, unknown>} record
 * @param {string} key
 * @returns {boolean}
 */
function has(record, key) {
  return Object.prototype.hasOwnProperty.call(record, key);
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
 * A note's optional title. Empty is a real value: an untitled note is common.
 * The title is kept verbatim, like the markdown body.
 *
 * @param {unknown} value
 * @returns {{ ok: true, value: string } | { ok: false, error: string, detail: string }}
 */
export function validateNoteTitle(value) {
  if (typeof value !== 'string') {
    return invalid('invalid_note', 'title must be a string.');
  }
  if (value.length > MAX_NOTE_TITLE_LENGTH) {
    return invalid(
      'invalid_note',
      `title must be at most ${MAX_NOTE_TITLE_LENGTH} characters.`,
    );
  }
  return { ok: true, value };
}

/**
 * The body of a POST /api/notes. `markdown` is required (it may be empty), and
 * `title` is optional and defaults to the empty string.
 *
 * @param {unknown} input
 * @returns {{ ok: true, value: { title: string, markdown: string } } | { ok: false, error: string, detail: string }}
 */
export function validateNoteCreate(input) {
  const text = validateNote(input);
  if (!text.ok) return text;
  const record = /** @type {Record<string, unknown>} */ (input);
  let title = '';
  if (has(record, 'title') && record.title !== undefined) {
    const validatedTitle = validateNoteTitle(record.title);
    if (!validatedTitle.ok) return validatedTitle;
    title = validatedTitle.value;
  }
  return { ok: true, value: { title, markdown: text.value } };
}

/**
 * The body of an id-keyed note update. At least one of `title` or `markdown`
 * must be present; the other keeps its stored value. `baseUpdatedAt` is the
 * optional optimistic version guard.
 *
 * @param {unknown} input
 * @returns {
 *   | { ok: true, value: { title: string | undefined, markdown: string | undefined, baseUpdatedAt: string | null | undefined } }
 *   | { ok: false, error: string, detail: string }
 * }
 */
export function validateNoteUpdate(input) {
  if (!isRecord(input)) {
    return invalid('invalid_body', 'Expected a JSON object.');
  }
  const hasMarkdown = has(input, 'markdown');
  const hasTitle = has(input, 'title');
  if (!hasMarkdown && !hasTitle) {
    return invalid('invalid_note', 'Expected markdown or title.');
  }

  /** @type {string | undefined} */
  let markdown;
  if (hasMarkdown) {
    if (typeof input.markdown !== 'string') {
      return invalid('invalid_note', 'markdown must be a string.');
    }
    if (input.markdown.length > MAX_NOTE_LENGTH) {
      return invalid(
        'invalid_note',
        `markdown must be at most ${MAX_NOTE_LENGTH} characters.`,
      );
    }
    markdown = input.markdown;
  }

  /** @type {string | undefined} */
  let title;
  if (hasTitle) {
    const validatedTitle = validateNoteTitle(input.title);
    if (!validatedTitle.ok) return validatedTitle;
    title = validatedTitle.value;
  }

  /** @type {string | null | undefined} */
  let baseUpdatedAt;
  if (has(input, 'baseUpdatedAt')) {
    const base = input.baseUpdatedAt;
    if (base !== null && typeof base !== 'string') {
      return invalid('invalid_base', 'baseUpdatedAt must be the note updatedAt string, or null.');
    }
    baseUpdatedAt = base;
  }

  return { ok: true, value: { title, markdown, baseUpdatedAt } };
}

/**
 * The body of a PUT /api/notes/:date that may carry the version it was based
 * on. `baseUpdatedAt` is optional: an older caller that sends only the text
 * keeps the last-write-wins behaviour, while the archive sends the
 * `updatedAt` it read and the service refuses a stale write. `null` is a real
 * base - "the note did not exist yet". An optional `title` is accepted too so
 * compatibility callers can edit the latest note's title.
 *
 * @param {unknown} input
 * @returns {{ ok: true, value: { markdown: string, title: string | undefined, baseUpdatedAt: string | null | undefined } } | { ok: false, error: string, detail: string }}
 */
export function validateNoteWrite(input) {
  const text = validateNote(input);
  if (!text.ok) return text;
  const record = /** @type {Record<string, unknown>} */ (input);
  let title;
  if (has(record, 'title') && record.title !== undefined) {
    const validatedTitle = validateNoteTitle(record.title);
    if (!validatedTitle.ok) return validatedTitle;
    title = validatedTitle.value;
  }
  if (!has(record, 'baseUpdatedAt')) {
    return { ok: true, value: { markdown: text.value, title, baseUpdatedAt: undefined } };
  }
  const base = record.baseUpdatedAt;
  if (base !== null && typeof base !== 'string') {
    return invalid('invalid_base', 'baseUpdatedAt must be the note updatedAt string, or null.');
  }
  return { ok: true, value: { markdown: text.value, title, baseUpdatedAt: base } };
}

/**
 * The body of a POST /api/notes/:date/checks (and the per-note check route).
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
 * A version that always moves forward, even when two writes share a
 * millisecond: `updatedAt` (and `createdAt`) is the CAS version and the
 * ordering key, so it must differ on every write.
 *
 * @param {string} candidate
 * @param {string | null} previous
 * @returns {string}
 */
function nextVersion(candidate, previous) {
  if (previous === null || candidate > previous) return candidate;
  const bumped = Date.parse(previous);
  return Number.isFinite(bumped) ? new Date(bumped + 1).toISOString() : candidate;
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} noteId
 * @returns {Record<string, boolean>}
 */
function readChecks(db, noteId) {
  /** @type {Record<string, boolean>} */
  const checks = {};
  const checkRows = db
    .prepare('SELECT check_key, checked FROM note_checks WHERE note_id = ? ORDER BY check_key')
    .all(noteId);
  for (const check of checkRows) {
    if (Number(check.checked) === 1) checks[String(check.check_key)] = true;
  }
  return checks;
}

/**
 * @param {any} row
 * @returns {{ id: string, date: string, title: string, markdown: string, createdAt: string, updatedAt: string }}
 */
function listedNoteFromRow(row) {
  return {
    id: String(row.id),
    date: String(row.day),
    title: String(row.title ?? ''),
    markdown: String(row.markdown),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {any} row
 * @returns {{ id: string, date: string, title: string, markdown: string, checks: Record<string, boolean>, createdAt: string, updatedAt: string, saved: true }}
 */
function noteItemFromRow(db, row) {
  return {
    id: String(row.id),
    date: String(row.day),
    title: String(row.title ?? ''),
    markdown: String(row.markdown),
    checks: readChecks(db, String(row.id)),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    saved: /** @type {const} */ (true),
  };
}

/**
 * The latest note row on a date, by creation order. Legacy day-keyed routes
 * read and edit this note.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 */
function latestNoteRow(db, dayKey) {
  return db
    .prepare(
      `SELECT id, day, title, markdown, created_at, updated_at
         FROM notes
        WHERE day = ?
        ORDER BY created_at DESC, updated_at DESC, id DESC
        LIMIT 1`,
    )
    .get(dayKey);
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 */
function findNoteRow(db, id) {
  return db
    .prepare(
      `SELECT id, day, title, markdown, created_at, updated_at
         FROM notes
        WHERE id = ?`,
    )
    .get(id);
}

/**
 * Read a date's latest note in the legacy day-keyed shape (ADR 0003). A
 * missing note is not an error: the page must render an empty editor for a day
 * nobody has written about, and `saved: false` distinguishes "empty but
 * written" from "never written".
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 * @returns {{ date: string, markdown: string, checks: Record<string, boolean>, updatedAt: string | null, saved: boolean }}
 */
export function readNote(db, dayKey) {
  const row = latestNoteRow(db, dayKey);
  if (!row) {
    return { date: dayKey, markdown: '', checks: {}, updatedAt: null, saved: false };
  }
  return {
    date: dayKey,
    markdown: String(row.markdown),
    checks: readChecks(db, String(row.id)),
    updatedAt: String(row.updated_at),
    saved: true,
  };
}

/**
 * Read one note by its id, with its tick state. Returns null when no note has
 * that id.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 */
export function readNoteById(db, id) {
  const row = findNoteRow(db, id);
  if (!row) return null;
  return noteItemFromRow(db, row);
}

/**
 * Every note the projection holds, newest day first and newest createdAt first
 * within a day. Optionally restricted to one day. This is the Cadence archive
 * and Notes list's single source: the `notes` table itself, never a second
 * replay of the log in the page.
 *
 * Blank notes are excluded here rather than by the caller: a note with neither
 * a non-blank title nor non-blank markdown has nothing to read, and every
 * reader agrees on that.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ day?: string }} [options]
 * @returns {{ id: string, date: string, title: string, markdown: string, createdAt: string, updatedAt: string }[]}
 */
export function listNotes(db, options = {}) {
  const day = typeof options?.day === 'string' ? options.day : null;
  const rows =
    day === null
      ? db
          .prepare(
            `SELECT id, day, title, markdown, created_at, updated_at FROM notes
              ORDER BY day DESC, created_at DESC, updated_at DESC, id DESC`,
          )
          .all()
      : db
          .prepare(
            `SELECT id, day, title, markdown, created_at, updated_at FROM notes
              WHERE day = ?
              ORDER BY created_at DESC, updated_at DESC, id DESC`,
          )
          .all(day);
  return rows
    .map(listedNoteFromRow)
    // Blank means what JavaScript calls blank. SQLite's `trim()` removes only
    // the space character, so a note of tabs, newlines or non-breaking spaces
    // would survive the SQL filter while every reader in the page — which
    // tests `.trim().length` — calls it empty. Filter here, with the same
    // `.trim()` the readers use, so the archive and the drawer agree.
    .filter((note) => note.title.trim().length > 0 || note.markdown.trim().length > 0);
}

/**
 * Create a new independent note on a date. The id is a fresh UUID; creation
 * bumps the timestamp forward of the day's newest note so two creates in the
 * same millisecond still have a deterministic newest-first order.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 * @param {unknown} input
 * @param {Date} [now]
 * @returns {{ ok: true, note: NonNullable<ReturnType<typeof readNoteById>> } | { ok: false, error: string, detail: string, status?: number }}
 */
export function createNote(db, dayKey, input, now = new Date()) {
  if (!isDayKey(dayKey)) {
    return invalid('invalid_date', 'Expected a YYYY-MM-DD date.', 400);
  }
  const validated = validateNoteCreate(input);
  if (!validated.ok) return validated;

  const { title, markdown } = validated.value;
  const latestCreated = db
    .prepare('SELECT created_at FROM notes WHERE day = ? ORDER BY created_at DESC, id DESC LIMIT 1')
    .get(dayKey);
  const at = nextVersion(
    now.toISOString(),
    latestCreated ? String(latestCreated.created_at) : null,
  );
  const id = randomUUID();

  transact(db, () => {
    db.prepare(
      `INSERT INTO notes (id, day, title, markdown, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(id, dayKey, title, markdown, at, at);
    appendEvent(db, {
      at,
      // The event names the day the note belongs to, the way block_created
      // does: a note written today about 2026-12-01 belongs to 2026-12-01.
      day: dayKey,
      type: 'note_created',
      payload: { noteId: id, day: dayKey, title, markdown, createdAt: at },
    });
  });

  const note = readNoteById(db, id);
  if (!note) return invalid('not_found', 'The note was written but cannot be read.');
  return { ok: true, note };
}

/**
 * Edit one note by id. An omitted `title` keeps the stored title; an omitted
 * `markdown` keeps the stored markdown. `baseUpdatedAt` is the optimistic
 * guard: a stale version is refused with `409 note_conflict`.
 *
 * As with the legacy write, the text is the record of its own ticks: the
 * note's old `note_checks` rows are cleared on a text write, because the page
 * folds ticks into `- [x]` lines before saving and keeping stale ticks would
 * flip a box back on.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @param {unknown} input
 * @param {Date} [now]
 * @returns {{ ok: true, note: NonNullable<ReturnType<typeof readNoteById>> } | { ok: false, error: string, detail: string, status?: number } | null}
 */
export function updateNote(db, id, input, now = new Date()) {
  const current = findNoteRow(db, id);
  if (!current) return null;

  const validated = validateNoteUpdate(input);
  if (!validated.ok) return validated;

  const { title: nextTitle, markdown: nextMarkdown, baseUpdatedAt } = validated.value;
  const currentAt = String(current.updated_at);
  if (baseUpdatedAt !== undefined && baseUpdatedAt !== currentAt) {
    return invalid('note_conflict', 'The note changed since it was read.', 409);
  }

  const dayKey = String(current.day);
  const title = nextTitle === undefined ? String(current.title ?? '') : nextTitle;
  const markdown = nextMarkdown === undefined ? String(current.markdown) : nextMarkdown;
  const createdAt = String(current.created_at);
  const at = nextVersion(now.toISOString(), currentAt);

  transact(db, () => {
    db.prepare(
      `UPDATE notes
          SET title = ?, markdown = ?, updated_at = ?
        WHERE id = ?`,
    ).run(title, markdown, at, id);

    // The text now says which boxes are ticked; the old table must not.
    db.prepare('DELETE FROM note_checks WHERE note_id = ?').run(id);

    appendEvent(db, {
      at,
      day: dayKey,
      type: 'note_written',
      payload: {
        noteId: id,
        day: dayKey,
        title,
        markdown,
        createdAt,
        baseUpdatedAt: currentAt,
      },
    });
  });

  const note = readNoteById(db, id);
  if (!note) return invalid('not_found', 'The note was written but cannot be read.');
  return { ok: true, note };
}

/**
 * Delete one note and its checkbox state, recording `note_deleted` in the
 * append-only log (ADR 0001): the note row is mutable, the fact of its
 * deletion is not. Returns null when no note has that id.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @param {Date} [now]
 * @returns {{ ok: true, id: string, day: string } | null}
 */
export function deleteNote(db, id, now = new Date()) {
  const current = findNoteRow(db, id);
  if (!current) return null;
  const dayKey = String(current.day);
  // Keep the deletion event at or after the note's own write events even when
  // a frozen clock would otherwise sort the delete before its creation on
  // replay.
  const at = nextVersion(now.toISOString(), String(current.updated_at));
  const title = String(current.title ?? '');

  transact(db, () => {
    db.prepare('DELETE FROM notes WHERE id = ?').run(id);
    db.prepare('DELETE FROM note_checks WHERE note_id = ?').run(id);
    appendEvent(db, {
      at,
      day: dayKey,
      type: 'note_deleted',
      payload: { noteId: id, day: dayKey, title },
    });
  });

  return { ok: true, id, day: dayKey };
}

/**
 * Write a date's latest note in the legacy day-keyed shape. A second write
 * edits that same row instead of adding a second note; if the day has several
 * notes it edits the newest one, and if it has none it creates a note with
 * `id = dayKey` (the id legacy event replay and the v8 migration use).
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 * @param {unknown} input
 * @param {Date} [now]
 * @returns {{ ok: true, note: ReturnType<typeof readNote> } | { ok: false, error: string, detail: string, status?: number }}
 */
export function writeNote(db, dayKey, input, now = new Date()) {
  const validated = validateNoteWrite(input);
  if (!validated.ok) return validated;

  const { markdown, baseUpdatedAt, title: inputTitle } = validated.value;
  const existing = latestNoteRow(db, dayKey);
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
  const at = nextVersion(now.toISOString(), currentAt);
  const id = existing ? String(existing.id) : dayKey;
  const createdAt = existing ? String(existing.created_at) : at;
  const title =
    inputTitle !== undefined ? inputTitle : existing ? String(existing.title ?? '') : '';

  transact(db, () => {
    db.prepare(
      `INSERT INTO notes (id, day, title, markdown, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE
         SET title = excluded.title,
             markdown = excluded.markdown,
             updated_at = excluded.updated_at`,
    ).run(id, dayKey, title, markdown, createdAt, at);

    // The text now says which boxes are ticked; the old table must not.
    db.prepare('DELETE FROM note_checks WHERE note_id = ?').run(id);

    appendEvent(db, {
      at,
      // The event names the day the note belongs to, the way block_created
      // does: a note written today about 2026-12-01 belongs to 2026-12-01.
      day: dayKey,
      type: 'note_written',
      payload: {
        noteId: id,
        day: dayKey,
        title,
        markdown,
        createdAt,
        baseUpdatedAt: currentAt,
      },
    });
  });

  return { ok: true, note: readNote(db, dayKey) };
}

/**
 * Record the tick state of one checkbox line on one note, by note id.
 * When `key` matches an actual `- [ ]` / `- [x]` line in the note's Markdown,
 * fold the toggle directly into the Markdown via `note_written` (ADR 0010) so
 * ticks survive cross-device sync and Markdown export with no new event type.
 * Legacy synthetic keys that match no line fall back to `note_checks`.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @param {unknown} input
 * @param {Date} [now]
 * @returns {{ ok: true, note: NonNullable<ReturnType<typeof readNoteById>> } | { ok: false, error: string, detail: string, status?: number }}
 */
export function writeCheckById(db, id, input, now = new Date()) {
  const validated = validateCheck(input);
  if (!validated.ok) return validated;

  const row = findNoteRow(db, id);
  if (!row) {
    return invalid('not_found', 'No note with that id.');
  }

  const { key, checked } = validated.value;
  const currentMarkdown = String(row.markdown);
  if (hasCheckboxKey(currentMarkdown, key)) {
    const nextMarkdown = setCheckboxInText(currentMarkdown, key, checked);
    if (nextMarkdown !== currentMarkdown) {
      const currentAt = String(row.updated_at);
      const dayKey = String(row.day);
      const title = String(row.title ?? '');
      const createdAt = String(row.created_at);
      const at = nextVersion(now.toISOString(), currentAt);
      transact(db, () => {
        db.prepare('UPDATE notes SET markdown = ?, updated_at = ? WHERE id = ?').run(
          nextMarkdown,
          at,
          id,
        );
        db.prepare('DELETE FROM note_checks WHERE note_id = ?').run(id);
        appendEvent(db, {
          at,
          day: dayKey,
          type: 'note_written',
          payload: {
            noteId: id,
            day: dayKey,
            title,
            markdown: nextMarkdown,
            createdAt,
            baseUpdatedAt: currentAt,
          },
        });
      });
    }
    const note = readNoteById(db, id);
    if (!note) return invalid('not_found', 'No note with that id.');
    return { ok: true, note };
  }

  transact(db, () => {
    if (checked) {
      db.prepare(
        `INSERT INTO note_checks (note_id, check_key, checked)
         VALUES (?, ?, 1)
         ON CONFLICT (note_id, check_key) DO UPDATE SET checked = 1`,
      ).run(id, key);
      return;
    }
    db.prepare('DELETE FROM note_checks WHERE note_id = ? AND check_key = ?').run(id, key);
  });

  const note = readNoteById(db, id);
  if (!note) return invalid('not_found', 'No note with that id.');
  return { ok: true, note };
}

/**
 * Tick or untick one `- [ ]` line of the latest note on a date (legacy
 * day-keyed route). Real checkbox lines fold directly into Markdown via
 * `note_written` (ADR 0010); legacy synthetic keys fall back to `note_checks`.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} dayKey
 * @param {unknown} input
 * @param {Date} [now]
 */
export function writeCheck(db, dayKey, input, now = new Date()) {
  const validated = validateCheck(input);
  if (!validated.ok) return validated;

  const row = latestNoteRow(db, dayKey);
  if (!row) {
    return invalid('not_found', 'No note for that date.');
  }

  const { key, checked } = validated.value;
  const noteId = String(row.id);
  const currentMarkdown = String(row.markdown);
  if (hasCheckboxKey(currentMarkdown, key)) {
    const updated = writeCheckById(db, noteId, { key, checked }, now);
    if (!updated.ok) return updated;
    return { ok: true, note: readNote(db, dayKey) };
  }

  transact(db, () => {
    if (checked) {
      db.prepare(
        `INSERT INTO note_checks (note_id, check_key, checked)
         VALUES (?, ?, 1)
         ON CONFLICT (note_id, check_key) DO UPDATE SET checked = 1`,
      ).run(noteId, key);
      return;
    }
    db.prepare('DELETE FROM note_checks WHERE note_id = ? AND check_key = ?').run(noteId, key);
  });

  return { ok: true, note: readNote(db, dayKey) };
}

// Explicit aliases for callers that name the id-keyed operations by their
// route verbs. The canonical functions above are the single implementation.
export const updateNoteById = updateNote;
export const writeNoteById = updateNote;
export const deleteNoteById = deleteNote;
export const toggleNoteCheck = writeCheckById;
