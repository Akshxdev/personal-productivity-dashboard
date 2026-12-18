import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { closeDb, openDb, readSchemaVersion } from './db.mjs';
import {
  createNote as createNoteRecord,
  listNotes as listNotesRecord,
  readNoteById as readNoteByIdRecord,
  writeNote as writeNoteRecord,
} from './notes.mjs';
import { startServer } from './server.mjs';

/** @type {Awaited<ReturnType<typeof startServer>> | undefined} */
let app;
/** @type {string | undefined} */
let dir;

async function boot() {
  dir = await mkdtemp(join(tmpdir(), 'ppd-notes-'));
  app = await startServer({ dbPath: join(dir, 'test.db'), port: 0 });
  return app;
}

afterEach(async () => {
  if (app) {
    await app.close();
    app = undefined;
  }
  if (dir) {
    await rm(dir, { recursive: true, force: true });
    dir = undefined;
  }
});

const DAY = '2026-12-04';

/**
 * @param {string} url
 * @param {unknown} [body]
 * @param {string} [method]
 */
function request(url, body, method = 'PUT') {
  return fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/**
 * @param {Awaited<ReturnType<typeof boot>>} server
 * @param {string} [day]
 */
async function readNote(server, day = DAY) {
  const response = await fetch(`${server.url}/api/notes/${day}`);
  expect(response.status).toBe(200);
  return response.json();
}

/**
 * @param {Awaited<ReturnType<typeof boot>>} server
 * @param {string} markdown
 * @param {string} [day]
 */
async function writeNote(server, markdown, day = DAY) {
  const response = await request(`${server.url}/api/notes/${day}`, { markdown });
  expect(response.status).toBe(200);
  return response.json();
}

/**
 * @param {Awaited<ReturnType<typeof boot>>} server
 * @param {{ key: string, checked: boolean }} check
 * @param {string} [day]
 */
function writeCheck(server, check, day = DAY) {
  return request(`${server.url}/api/notes/${day}/checks`, check, 'POST');
}

/**
 * @param {Awaited<ReturnType<typeof boot>>} server
 */
function events(server) {
  return server.db
    .prepare("SELECT day, type, payload FROM events WHERE type = 'note_written' ORDER BY rowid")
    .all()
    .map((row) => ({
      day: String(row.day),
      type: String(row.type),
      payload: JSON.parse(String(row.payload)),
    }));
}

describe('GET /api/notes/:date', () => {
  it('answers a missing note with an empty, unsaved note rather than a 404', async () => {
    const server = await boot();
    const note = await readNote(server);

    expect(note).toEqual({
      date: DAY,
      markdown: '',
      checks: {},
      updatedAt: null,
      saved: false,
    });
  });

  it('rejects a malformed date', async () => {
    const server = await boot();
    const response = await fetch(`${server.url}/api/notes/2026-02-30`);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'invalid_date' });
  });

  it('answers 405 for a method the path does not take', async () => {
    const server = await boot();
    const response = await request(`${server.url}/api/notes/${DAY}`, undefined, 'POST');

    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, PUT, OPTIONS');
  });
});

describe('GET /api/notes', () => {
  it('lists every non-blank note from the projection, newest day first', async () => {
    const server = await boot();
    await writeNote(server, 'june words', '2026-06-01');
    await writeNote(server, 'december words', '2026-12-04');
    await writeNote(server, '   ', '2026-09-09');
    // Tabs, newlines, a non-breaking space and an em space: JavaScript's
    // `.trim()` calls this blank, SQLite's `trim()` (spaces only) does not.
    // The projection must agree with the readers, so it is excluded too.
    await writeNote(server, '\t\n' + String.fromCharCode(160, 8195), '2026-09-10');
    await writeNote(server, '  padded words  ', '2026-06-02');

    const response = await fetch(`${server.url}/api/notes`);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.notes.map((note) => note.date)).toEqual(['2026-12-04', '2026-06-02', '2026-06-01']);
    expect(body.notes[0]).toMatchObject({ markdown: 'december words' });
    // Padding around real words is not blank, and is kept verbatim.
    expect(body.notes[1]).toMatchObject({ markdown: '  padded words  ' });
    expect(typeof body.notes[0].updatedAt).toBe('string');
  });

  it('answers an empty list before any note is written', async () => {
    const server = await boot();
    const response = await fetch(`${server.url}/api/notes`);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ notes: [] });
  });

  it('answers 405 for a method the path does not take', async () => {
    const server = await boot();
    const response = await request(`${server.url}/api/notes`, undefined, 'DELETE');
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, POST, OPTIONS');
  });
});

describe('PUT /api/notes/:date', () => {
  it('saves an empty note as a real note', async () => {
    const server = await boot();
    const note = await writeNote(server, '');

    expect(note).toMatchObject({ date: DAY, markdown: '', saved: true });
    expect(typeof note.updatedAt).toBe('string');
    await expect(readNote(server)).resolves.toEqual(note);
  });

  it('stores a whitespace-only note verbatim, neither refused nor trimmed', async () => {
    const server = await boot();
    const blank = '   \n\t\n  ';
    const note = await writeNote(server, blank);

    expect(note.markdown).toBe(blank);
    expect(note.saved).toBe(true);
    const read = await readNote(server);
    expect(read.markdown).toBe(blank);
    expect(read.markdown.trim()).toBe('');
  });

  it('saving twice edits the one note instead of adding a second', async () => {
    const server = await boot();
    const first = await writeNote(server, '# Monday\n- [ ] ship it');
    const second = await writeNote(server, '# Monday\n- [ ] ship it\nNow edited');

    expect(second.date).toBe(first.date);
    expect(second.markdown).toBe('# Monday\n- [ ] ship it\nNow edited');
    expect(Date.parse(second.updatedAt)).toBeGreaterThanOrEqual(Date.parse(first.updatedAt));
    // The date is the primary key: a duplicate record cannot exist. The API
    // can only answer one note, so the row count is the one honest check that
    // this is an edit and not a second note.
    const count = server.db.prepare('SELECT COUNT(*) AS count FROM notes').get();
    expect(Number(count.count)).toBe(1);
    expect(await readNote(server)).toEqual(second);
  });

  it('appends a note_written event on every write and never rewrites one', async () => {
    const server = await boot();
    await writeNote(server, 'first');
    await writeNote(server, 'second');

    const log = events(server);
    expect(log).toHaveLength(2);
    expect(log.map((event) => event.payload.markdown)).toEqual(['first', 'second']);
    // The event names the day the note belongs to, not the day it was written.
    expect(log.map((event) => event.day)).toEqual([DAY, DAY]);
  });

  it('keeps a <script> in a note as text, not markup', async () => {
    const server = await boot();
    const script = '<script>window.pwned = true</script>';
    const response = await request(`${server.url}/api/notes/${DAY}`, {
      markdown: `${script}\n\n**not bold**`,
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    const note = await response.json();
    expect(note.markdown).toBe(`${script}\n\n**not bold**`);
    expect(await readNote(server)).toEqual(note);
  });

  it('stores malformed markdown as text without trying to repair it', async () => {
    const server = await boot();
    const malformed = '**unclosed bold\n- [ ] no closing\n[link](javascript:alert(1))';
    const note = await writeNote(server, malformed);

    expect(note.markdown).toBe(malformed);
    expect(note.saved).toBe(true);
  });

  it('rejects a body whose markdown is not a string', async () => {
    const server = await boot();
    const response = await request(`${server.url}/api/notes/${DAY}`, { markdown: 42 });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'invalid_note' });
  });

  it('rejects a note over the length limit', async () => {
    const server = await boot();
    const response = await request(`${server.url}/api/notes/${DAY}`, {
      markdown: 'x'.repeat(20_001),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'invalid_note' });
  });

  it('refuses a write based on an old read and keeps the newer note', async () => {
    const server = await boot();
    const first = await writeNote(server, 'first');
    const second = await writeNote(server, 'second');

    const stale = await request(`${server.url}/api/notes/${DAY}`, {
      markdown: 'stale',
      baseUpdatedAt: first.updatedAt,
    });
    expect(stale.status).toBe(409);
    await expect(stale.json()).resolves.toMatchObject({ error: 'note_conflict' });
    expect((await readNote(server)).markdown).toBe('second');
    // A refused write is no write: the log kept only the two real ones.
    expect(events(server)).toHaveLength(2);

    const current = await readNote(server);
    const fresh = await request(`${server.url}/api/notes/${DAY}`, {
      markdown: 'fresh',
      baseUpdatedAt: current.updatedAt,
    });
    expect(fresh.status).toBe(200);
    expect((await fresh.json()).markdown).toBe('fresh');
  });

  it('treats null as the version of a note that does not exist yet', async () => {
    const server = await boot();
    const created = await request(`${server.url}/api/notes/${DAY}`, {
      markdown: 'first',
      baseUpdatedAt: null,
    });
    expect(created.status).toBe(200);

    // The note exists now, so the same base is stale.
    const again = await request(`${server.url}/api/notes/${DAY}`, {
      markdown: 'second',
      baseUpdatedAt: null,
    });
    expect(again.status).toBe(409);
    expect((await readNote(server)).markdown).toBe('first');
  });

  it('rejects a base that is neither a version string nor null', async () => {
    const server = await boot();
    const response = await request(`${server.url}/api/notes/${DAY}`, {
      markdown: 'x',
      baseUpdatedAt: 42,
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'invalid_base' });
  });

  it('gives every write a new version, even when the clock does not move', async () => {
    const server = await boot();
    const at = new Date('2026-12-04T10:00:00.000Z');
    const first = writeNoteRecord(server.db, DAY, { markdown: 'one' }, at);
    const second = writeNoteRecord(server.db, DAY, { markdown: 'two' }, at);

    expect(first.ok && second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(Date.parse(second.note.updatedAt)).toBeGreaterThan(
        Date.parse(first.note.updatedAt),
      );
    }
  });

  it('rejects malformed JSON', async () => {
    const server = await boot();
    const response = await fetch(`${server.url}/api/notes/${DAY}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: '{',
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'invalid_json' });
  });
});

describe('POST /api/notes/:date/checks', () => {
  it('persists a tick separately from the text', async () => {
    const server = await boot();
    await writeNote(server, '- [ ] write the ticket');

    const response = await writeCheck(server, { key: '1a2b3c-0', checked: true });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ checks: { '1a2b3c-0': true } });

    expect(await readNote(server)).toMatchObject({
      markdown: '- [ ] write the ticket',
      checks: { '1a2b3c-0': true },
    });
  });

  it('folds the legacy ticks into the text and clears the table on a write', async () => {
    const server = await boot();
    await writeNote(server, '- [ ] one\n- [ ] two');
    await writeCheck(server, { key: 'aaa-0', checked: true });
    await writeCheck(server, { key: 'bbb-1', checked: true });

    // The page folds the ticks into the text before it edits (`applyChecksToText`),
    // so the edit that leaves both lines intact carries both ticks in the text
    // and the old table is cleared: one place decides what is ticked.
    const edited = await writeNote(server, '- [x] one\n- [x] two');
    expect(edited.checks).toEqual({});
    expect(edited.markdown).toBe('- [x] one\n- [x] two');
    await expect(readNote(server)).resolves.toEqual(edited);
  });

  it('keeps an untick unticked after a reload', async () => {
    const server = await boot();
    await writeNote(server, '- [ ] write the ticket');
    // A note written before the fix: its tick lives beside the text.
    await writeCheck(server, { key: 'aaa-0', checked: true });
    await expect(readNote(server)).resolves.toMatchObject({ checks: { 'aaa-0': true } });

    // The page hands the folded text back with the box unticked. Without the
    // clear in `writeNote`, the stored tick would flip it back on every open.
    const written = await writeNote(server, '- [ ] write the ticket');
    expect(written.checks).toEqual({});
    const read = await readNote(server);
    expect(read.markdown).toBe('- [ ] write the ticket');
    expect(read.checks).toEqual({});
  });

  it('unticks by removing the stored tick', async () => {
    const server = await boot();
    await writeNote(server, '- [ ] one');
    await writeCheck(server, { key: 'aaa-0', checked: true });

    const response = await writeCheck(server, { key: 'aaa-0', checked: false });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ checks: {} });
  });

  it('refuses a tick on a date with no note', async () => {
    const server = await boot();
    const response = await writeCheck(server, { key: 'aaa-0', checked: true });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ error: 'not_found' });
  });

  it('rejects a key the page would never derive', async () => {
    const server = await boot();
    await writeNote(server, '- [ ] one');

    for (const key of ['', 'Not A Key', 'x'.repeat(33), '../etc/passwd', 'aaa-1234']) {
      const response = await writeCheck(server, { key, checked: true });
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: 'invalid_check' });
    }
  });

  it('rejects a checked value that is not a boolean', async () => {
    const server = await boot();
    await writeNote(server, '- [ ] one');
    const response = await writeCheck(server, { key: 'aaa-0', checked: 'yes' });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'invalid_check' });
  });
});

describe('multiple independent notes per day (ADR 0009)', () => {
  const itemUrl = (server, id) => `${server.url}/api/notes/items/${encodeURIComponent(id)}`;

  async function create(server, body) {
    const response = await request(`${server.url}/api/notes`, body, 'POST');
    return { response, body: await response.json() };
  }

  it('creates independent notes on one day and lists them newest createdAt first', async () => {
    const server = await boot();
    const first = await create(server, {
      day: DAY,
      title: 'Morning',
      markdown: '- [ ] first',
    });
    expect(first.response.status).toBe(201);
    expect(first.body.note).toMatchObject({
      date: DAY,
      title: 'Morning',
      markdown: '- [ ] first',
      checks: {},
      saved: true,
    });
    expect(typeof first.body.note.id).toBe('string');
    expect(typeof first.body.note.createdAt).toBe('string');
    expect(first.body.note.createdAt).toBe(first.body.note.updatedAt);

    const second = await create(server, { day: DAY, markdown: 'evening thoughts' });
    expect(second.response.status).toBe(201);
    expect(second.body.note.title).toBe('');
    expect(second.body.note.id).not.toBe(first.body.note.id);
    // Same frozen millisecond is impossible with real clock, but same day
    // ordering must still put the newer note first.
    expect(Date.parse(second.body.note.createdAt)).toBeGreaterThan(
      Date.parse(first.body.note.createdAt),
    );

    const otherDay = await create(server, {
      day: '2026-12-01',
      title: 'Earlier',
      markdown: 'older',
    });
    expect(otherDay.response.status).toBe(201);

    const all = await fetch(`${server.url}/api/notes?day=${DAY}`);
    expect(all.status).toBe(200);
    const listed = await all.json();
    expect(listed.notes.map((note) => note.id)).toEqual([
      second.body.note.id,
      first.body.note.id,
    ]);
    expect(listed.notes[0]).toMatchObject({ date: DAY, markdown: 'evening thoughts' });
    expect(listed.notes[1]).toMatchObject({ title: 'Morning', markdown: '- [ ] first' });
    expect(listed.notes[1]).not.toHaveProperty('checks');

    const everything = await (await fetch(`${server.url}/api/notes`)).json();
    expect(everything.notes.map((note) => note.date)).toEqual([DAY, DAY, '2026-12-01']);

    const badDay = await fetch(`${server.url}/api/notes?day=2026-02-30`);
    expect(badDay.status).toBe(400);
  });

  it('excludes a note only when both title and markdown are blank', async () => {
    const server = await boot();
    const blank = await create(server, { day: DAY, title: ' \t ', markdown: '\n' });
    expect(blank.response.status).toBe(201);
    const titled = await create(server, { day: DAY, title: '  Todo  ', markdown: ' ' });
    const body = await create(server, { day: DAY, title: '   ', markdown: 'words' });

    const listed = await (await fetch(`${server.url}/api/notes?day=${DAY}`)).json();
    expect(listed.notes.map((note) => note.id)).toEqual([
      body.body.note.id,
      titled.body.note.id,
    ]);
    // The blank note is still a real saved note when read by id.
    const read = await fetch(itemUrl(server, blank.body.note.id));
    expect(read.status).toBe(200);
    await expect(read.json()).resolves.toMatchObject({ title: ' \t ', markdown: '\n', saved: true });
  });

  it('reads, updates with optimistic conflict detection, and preserves createdAt', async () => {
    const server = await boot();
    const created = await create(server, { day: DAY, title: 'Draft', markdown: 'one' });
    const id = created.body.note.id;
    const original = created.body.note;

    const read = await fetch(itemUrl(server, id));
    expect(read.status).toBe(200);
    await expect(read.json()).resolves.toEqual(original);

    const updatedResponse = await request(
      itemUrl(server, id),
      {
        title: 'Final',
        markdown: 'two',
        baseUpdatedAt: original.updatedAt,
      },
      'PUT',
    );
    expect(updatedResponse.status).toBe(200);
    const updated = await updatedResponse.json();
    expect(updated).toMatchObject({ id, title: 'Final', markdown: 'two', createdAt: original.createdAt });
    expect(updated.updatedAt > original.updatedAt).toBe(true);

    const stale = await request(
      itemUrl(server, id),
      { markdown: 'stale', baseUpdatedAt: original.updatedAt },
      'PUT',
    );
    expect(stale.status).toBe(409);
    await expect(stale.json()).resolves.toMatchObject({ error: 'note_conflict' });

    // A stale write leaves the log and the stored note untouched.
    const current = await (await fetch(itemUrl(server, id))).json();
    expect(current.markdown).toBe('two');
    const logged = server.db
      .prepare("SELECT type FROM events WHERE type LIKE 'note_%' ORDER BY rowid")
      .all()
      .map((row) => String(row.type));
    expect(logged).toEqual(['note_created', 'note_written']);

    // Title-only PATCH keeps the markdown.
    const patchedResponse = await request(
      itemUrl(server, id),
      { title: 'Renamed', baseUpdatedAt: updated.updatedAt },
      'PATCH',
    );
    expect(patchedResponse.status).toBe(200);
    const patched = await patchedResponse.json();
    expect(patched).toMatchObject({ title: 'Renamed', markdown: 'two' });

    const missing = await request(itemUrl(server, 'missing-id'), { markdown: 'x' }, 'PUT');
    expect(missing.status).toBe(404);
    const missingRead = await fetch(itemUrl(server, 'missing-id'));
    expect(missingRead.status).toBe(404);
  });

  it('keys checkbox ticks per note on the same day', async () => {
    const server = await boot();
    const a = await create(server, { day: DAY, title: 'A', markdown: '- [ ] one' });
    const b = await create(server, { day: DAY, title: 'B', markdown: '- [ ] one' });
    const aId = a.body.note.id;
    const bId = b.body.note.id;

    const tick = await request(
      `${itemUrl(server, aId)}/checks`,
      { key: 'aaa-0', checked: true },
      'POST',
    );
    expect(tick.status).toBe(200);
    await expect(tick.json()).resolves.toMatchObject({ id: aId, checks: { 'aaa-0': true } });

    const readB = await (await fetch(itemUrl(server, bId))).json();
    expect(readB.checks).toEqual({});
    const readA = await (await fetch(itemUrl(server, aId))).json();
    expect(readA.checks).toEqual({ 'aaa-0': true });

    const stored = server.db
      .prepare('SELECT note_id, check_key, checked FROM note_checks')
      .all();
    expect(stored).toEqual([{ note_id: aId, check_key: 'aaa-0', checked: 1 }]);

    const untick = await request(
      `${itemUrl(server, aId)}/checks`,
      { key: 'aaa-0', checked: false },
      'POST',
    );
    expect(untick.status).toBe(200);
    await expect(untick.json()).resolves.toMatchObject({ checks: {} });

    const missing = await request(
      `${itemUrl(server, 'missing-id')}/checks`,
      { key: 'aaa-0', checked: true },
      'POST',
    );
    expect(missing.status).toBe(404);
    const badKey = await request(
      `${itemUrl(server, aId)}/checks`,
      { key: 'Not A Key', checked: true },
      'POST',
    );
    expect(badKey.status).toBe(400);
  });

  it('deletes one note and its ticks while keeping its siblings and recording note_deleted', async () => {
    const server = await boot();
    const keep = await create(server, { day: DAY, title: 'Keep', markdown: 'stay' });
    const drop = await create(server, { day: DAY, title: 'Drop', markdown: 'bye' });
    const dropId = drop.body.note.id;
    await request(`${itemUrl(server, dropId)}/checks`, { key: 'bbb-1', checked: true }, 'POST');

    const removed = await request(itemUrl(server, dropId), undefined, 'DELETE');
    expect(removed.status).toBe(200);
    await expect(removed.json()).resolves.toEqual({ deleted: true, id: dropId });

    const gone = await fetch(itemUrl(server, dropId));
    expect(gone.status).toBe(404);
    const still = await (await fetch(itemUrl(server, keep.body.note.id))).json();
    expect(still).toMatchObject({ title: 'Keep', markdown: 'stay' });
    expect(
      server.db.prepare('SELECT COUNT(*) AS n FROM note_checks WHERE note_id = ?').get(dropId).n,
    ).toBe(0);

    const log = server.db
      .prepare("SELECT day, type, payload FROM events WHERE type = 'note_deleted'")
      .all()
      .map((row) => ({
        day: String(row.day),
        type: String(row.type),
        payload: JSON.parse(String(row.payload)),
      }));
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      day: DAY,
      type: 'note_deleted',
      payload: { noteId: dropId, day: DAY, title: 'Drop' },
    });

    const again = await request(itemUrl(server, dropId), undefined, 'DELETE');
    expect(again.status).toBe(404);
  });

  it('validates create and update bodies', async () => {
    const server = await boot();
    const missingDay = await create(server, { markdown: 'x' });
    expect(missingDay.response.status).toBe(400);
    expect(missingDay.body).toMatchObject({ error: 'invalid_date' });

    const badTitle = await create(server, { day: DAY, title: 42, markdown: 'x' });
    expect(badTitle.response.status).toBe(400);
    expect(badTitle.body.error).toBe('invalid_note');

    const badMarkdown = await create(server, { day: DAY, markdown: 42 });
    expect(badMarkdown.response.status).toBe(400);
    expect(badMarkdown.body.error).toBe('invalid_note');

    const ok = await create(server, { day: DAY, markdown: 'ok' });
    const id = ok.body.note.id;
    const emptyUpdate = await request(itemUrl(server, id), {}, 'PUT');
    expect(emptyUpdate.status).toBe(400);
    await expect(emptyUpdate.json()).resolves.toMatchObject({ error: 'invalid_note' });

    const badBase = await request(itemUrl(server, id), { markdown: 'x', baseUpdatedAt: 7 }, 'PUT');
    expect(badBase.status).toBe(400);
    await expect(badBase.json()).resolves.toMatchObject({ error: 'invalid_base' });
  });

  it('keeps legacy day reads and writes working with multiple notes present', async () => {
    const server = await boot();
    const first = await create(server, { day: DAY, title: 'First', markdown: 'first' });
    const second = await create(server, { day: DAY, title: 'Second', markdown: 'second' });

    const legacyRead = await readNote(server, DAY);
    expect(legacyRead).toEqual({
      date: DAY,
      markdown: 'second',
      checks: {},
      updatedAt: second.body.note.updatedAt,
      saved: true,
    });

    const legacyWrite = await writeNote(server, 'second edited', DAY);
    expect(legacyWrite.markdown).toBe('second edited');
    const count = server.db.prepare('SELECT COUNT(*) AS count FROM notes').get();
    expect(Number(count.count)).toBe(2);
    const newest = await (await fetch(itemUrl(server, second.body.note.id))).json();
    expect(newest).toMatchObject({ title: 'Second', markdown: 'second edited' });
    const firstStill = await (await fetch(itemUrl(server, first.body.note.id))).json();
    expect(firstStill.markdown).toBe('first');

    // A date with no row still creates a day-keyed note through the legacy PUT.
    const fresh = await writeNote(server, 'day keyed', '2026-12-09');
    expect(fresh).toMatchObject({ date: '2026-12-09', markdown: 'day keyed', saved: true });
    if (fresh.updatedAt === null) throw new Error('expected an updatedAt');
    const byId = readNoteByIdRecord(server.db, '2026-12-09');
    expect(byId).toMatchObject({ id: '2026-12-09', createdAt: fresh.updatedAt });
  });
});

describe('v8 migration to multiple notes per day', () => {
  it('preserves existing day-keyed notes and checkbox ticks on boot, idempotently', async () => {
    const legacyDir = await mkdtemp(join(tmpdir(), 'ppd-notes-migrate-'));
    const path = join(legacyDir, 'legacy.db');
    try {
      const legacy = new DatabaseSync(path);
      legacy.exec(`
        CREATE TABLE notes (
          day TEXT PRIMARY KEY,
          markdown TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE note_checks (
          day TEXT NOT NULL,
          check_key TEXT NOT NULL,
          checked INTEGER NOT NULL,
          PRIMARY KEY (day, check_key)
        );
        INSERT INTO notes (day, markdown, updated_at)
          VALUES ('2026-12-04', '# Old note\n- [ ] ship', '2026-12-04T10:00:00.000Z');
        INSERT INTO note_checks (day, check_key, checked)
          VALUES ('2026-12-04', 'aaa-0', 1);
      `);
      legacy.close();

      const db = openDb(path);
      try {
        expect(readSchemaVersion(db)).toBe('9');
        const note = readNoteByIdRecord(db, '2026-12-04');
        expect(note).toEqual({
          id: '2026-12-04',
          date: '2026-12-04',
          title: '',
          markdown: '# Old note\n- [ ] ship',
          checks: { 'aaa-0': true },
          createdAt: '2026-12-04T10:00:00.000Z',
          updatedAt: '2026-12-04T10:00:00.000Z',
          saved: true,
        });
        expect(listNotesRecord(db)).toEqual([
          {
            id: '2026-12-04',
            date: '2026-12-04',
            title: '',
            markdown: '# Old note\n- [ ] ship',
            createdAt: '2026-12-04T10:00:00.000Z',
            updatedAt: '2026-12-04T10:00:00.000Z',
          },
        ]);

        const columns = db
          .prepare('PRAGMA table_info(notes)')
          .all()
          .map((row) => String(row.name));
        expect(columns).toEqual(['id', 'day', 'title', 'markdown', 'created_at', 'updated_at']);
        const checkColumns = db
          .prepare('PRAGMA table_info(note_checks)')
          .all()
          .map((row) => String(row.name));
        expect(checkColumns).toEqual(['note_id', 'check_key', 'checked']);

        // A new note on the same day is independent of the migrated one.
        const created = createNoteRecord(
          db,
          '2026-12-04',
          { title: 'New', markdown: 'second' },
          new Date('2026-12-04T11:00:00.000Z'),
        );
        expect(created.ok).toBe(true);
        if (created.ok) {
          expect(created.note.date).toBe('2026-12-04');
          expect(created.note.id).not.toBe('2026-12-04');
        }
        expect(listNotesRecord(db, { day: '2026-12-04' })).toHaveLength(2);
        expect(readNoteByIdRecord(db, '2026-12-04')).toMatchObject({
          checks: { 'aaa-0': true },
        });
      } finally {
        closeDb(db);
      }

      // Booting the migrated file again changes nothing.
      const reopened = openDb(path);
      try {
        expect(readSchemaVersion(reopened)).toBe('9');
        expect(listNotesRecord(reopened)).toHaveLength(2);
        expect(readNoteByIdRecord(reopened, '2026-12-04')).toMatchObject({
          checks: { 'aaa-0': true },
        });
      } finally {
        closeDb(reopened);
      }
    } finally {
      await rm(legacyDir, { recursive: true, force: true });
    }
  });
});
