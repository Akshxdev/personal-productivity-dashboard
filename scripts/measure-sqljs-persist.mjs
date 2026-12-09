/**
 * What per-write persistence costs on the sql.js driver.
 *
 * The transport writes the exported database back to the file after every write
 * transaction. That is simplest to reason about, but the export copies the whole
 * database each time, so the cost grows with it. This script measures the number
 * that decides whether it is acceptable: one write, at three database sizes.
 *
 * Usage: `node scripts/measure-sqljs-persist.mjs [samples]`
 * It writes only to a temporary directory and prints a table.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqlJsDriver } from '../service/driver-sqljs.mjs';

const SAMPLES = Number(process.argv[2] ?? 20);

/** The real schema: a new database is already its size, so it is the baseline. */
const SCHEMA = readFileSync(new URL('../service/schema.sql', import.meta.url), 'utf8');

/** A payload the size of a real event, so the rows are not best-case tiny. */
const PAYLOAD = JSON.stringify({
  blockId: 'b0e3f0c2-8c1a-4d4a-9f5c-1a2b3c4d5e6f',
  title: 'Deep work on the transport',
  startMin: 540,
  endMin: 600,
  cause: 'missed',
  note: 'A sentence of the length a person actually writes in a note field.',
});

const SIZES = [0, 1_000, 10_000];

/**
 * @param {number[]} values
 * @returns {{ median: number, p95: number }}
 */
function summarise(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const nearestRank = (fraction) =>
    sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)] ?? 0;
  return { median: nearestRank(0.5), p95: nearestRank(0.95) };
}

/**
 * @param {number} time
 * @returns {string}
 */
function ms(time) {
  return time.toFixed(2);
}

const dir = mkdtempSync(join(tmpdir(), 'ppd-sqljs-cost-'));
const results = [];

try {
  for (const size of SIZES) {
    const path = join(dir, `size-${size}.db`);

    /** A database with persistence attached, seeded to `size` events. */
    const persistent = openSqlJsDriver();
    persistent.exec(SCHEMA);
    const insert = 'INSERT INTO events (id, at, day, type, payload) VALUES (?, ?, ?, ?, ?)';
    persistent.exec('BEGIN IMMEDIATE');
    for (let index = 0; index < size; index += 1) {
      persistent.prepare(insert).run(`seed-${index}`, '2026-12-04T09:00:00.000Z', '2026-12-04', 'event_annotated', PAYLOAD);
    }
    persistent.exec('COMMIT');
    const bytes = persistent.export();
    writeFileSync(path, bytes);

    /** @type {number[]} */
    const exportTimes = [];
    /** @type {number[]} */
    const writeTimes = [];
    /** @type {number[]} */
    const commitTimes = [];
    /** @type {number[]} */
    const bareCommitTimes = [];

    persistent.setPersistence((exported) => {
      const start = performance.now();
      writeFileSync(path, exported);
      writeTimes.push(performance.now() - start);
    });

    const transaction = (db, id) => {
      const start = performance.now();
      db.exec('BEGIN IMMEDIATE');
      db.prepare(insert).run(id, '2026-12-04T09:05:00.000Z', '2026-12-04', 'event_annotated', PAYLOAD);
      db.exec('COMMIT');
      return performance.now() - start;
    };

    for (let sample = 0; sample < SAMPLES; sample += 1) {
      const exportStart = performance.now();
      persistent.export();
      exportTimes.push(performance.now() - exportStart);

      commitTimes.push(transaction(persistent, `write-${size}-${sample}`));
    }

    // The same writes with no file attached: the export and the write are the
    // difference, which is the cost per action the file adds.
    persistent.setPersistence(() => {});
    for (let sample = 0; sample < SAMPLES; sample += 1) {
      bareCommitTimes.push(0);
      const start = performance.now();
      persistent.exec('BEGIN IMMEDIATE');
      persistent.prepare(insert).run(`bare-${size}-${sample}`, '2026-12-04T09:05:00.000Z', '2026-12-04', 'event_annotated', PAYLOAD);
      persistent.exec('COMMIT');
      bareCommitTimes[bareCommitTimes.length - 1] = performance.now() - start;
    }

    const exported = summarise(exportTimes);
    const written = summarise(writeTimes);
    const committed = summarise(commitTimes);
    const bare = summarise(bareCommitTimes);

    results.push({
      size,
      fileBytes: bytes.length,
      exportMedian: exported.median,
      exportP95: exported.p95,
      writeMedian: written.median,
      writeP95: written.p95,
      commitMedian: committed.median,
      commitP95: committed.p95,
      bareMedian: bare.median,
      overheadMedian: committed.median - bare.median,
    });

    persistent.close();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`sql.js ${SAMPLES} samples per size, Node ${process.version}`);
console.log('events | file     | export ms | write ms | commit ms (bare) | added ms');
for (const row of results) {
  console.log(
    `${String(row.size).padStart(6)} | ${String(Math.round(row.fileBytes / 1024)).padStart(6)} KB` +
      ` | ${ms(row.exportMedian).padStart(9)} | ${ms(row.writeMedian).padStart(8)}` +
      ` | ${ms(row.commitMedian).padStart(7)} (${ms(row.bareMedian).padStart(5)})` +
      ` | ${ms(row.overheadMedian).padStart(8)}`,
  );
}
console.log(
  `p95: export ${results.map((r) => ms(r.exportP95)).join(' / ')} ms; ` +
    `write ${results.map((r) => ms(r.writeP95)).join(' / ')} ms; ` +
    `commit ${results.map((r) => ms(r.commitP95)).join(' / ')} ms`,
);
