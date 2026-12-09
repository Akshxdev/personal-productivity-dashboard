/**
 * Run the service suite on both drivers and compare the counts.
 *
 * The point of the transport ticket is that the same modules pass on
 * `node:sqlite` and on sql.js. A run that quietly skipped half its tests, or a
 * driver that surfaced one test fewer, would still be green; this script is
 * what makes the two runs declare themselves.
 *
 * Usage: `node scripts/check-two-drivers.mjs`
 * Exit code 0 only when both runs pass and report the same number of tests.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const VITEST = fileURLToPath(new URL('../node_modules/vitest/vitest.mjs', import.meta.url));
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIR = mkdtempSync(join(tmpdir(), 'ppd-drivers-'));

/**
 * @param {string} driver
 * @returns {{ driver: string, status: number | null, files: number, total: number, passed: number, failed: number }}
 */
function run(driver) {
  const report = join(DIR, `${driver}.json`);
  const result = spawnSync(
    process.execPath,
    [VITEST, 'run', 'service/', '--reporter=json', `--outputFile=${report}`],
    {
      cwd: ROOT,
      env: { ...process.env, PPD_DRIVER: driver },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let summary = { files: 0, total: 0, passed: 0, failed: 0 };
  try {
    const json = JSON.parse(readFileSync(report, 'utf8'));
    summary = {
      files: Number(json.numTotalTestSuites),
      total: Number(json.numTotalTests),
      passed: Number(json.numPassedTests),
      failed: Number(json.numFailedTests),
    };
  } catch {
    // No report: the run died before it could write one, and its own output is
    // the useful thing to show.
    process.stderr.write(result.stdout ?? '');
    process.stderr.write(result.stderr ?? '');
  }

  return { driver, status: result.status, ...summary };
}

try {
  const node = run('node');
  const sqljs = run('sqljs');

  console.log('driver | suites | tests | passed | failed | exit');
  for (const result of [node, sqljs]) {
    console.log(
      `${result.driver.padEnd(6)} | ${String(result.files).padStart(5)} | ${String(result.total).padStart(5)} | ` +
        `${String(result.passed).padStart(6)} | ${String(result.failed).padStart(6)} | ${result.status}`,
    );
  }

  const failures = [];
  for (const result of [node, sqljs]) {
    if (result.status !== 0) failures.push(`${result.driver} exited ${result.status}`);
    if (result.failed > 0) failures.push(`${result.driver} failed ${result.failed} tests`);
    if (result.total === 0) failures.push(`${result.driver} ran no tests`);
  }
  if (node.total !== sqljs.total) {
    failures.push(`counts differ: node ${node.total}, sqljs ${sqljs.total}`);
  }

  if (failures.length > 0) {
    console.error(`\nFAIL: ${failures.join('; ')}`);
    process.exitCode = 1;
  } else {
    console.log(`\nOK: ${node.total} tests on both drivers.`);
  }
} finally {
  rmSync(DIR, { recursive: true, force: true });
}
