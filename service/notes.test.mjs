import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeNote as writeNoteRecord } from './notes.mjs';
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
    const response = await request(`${server.url}/api/notes`, { markdown: 'x' }, 'POST');
    expect(response.status).toBe(405);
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
