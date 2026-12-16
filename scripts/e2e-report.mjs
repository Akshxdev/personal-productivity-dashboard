#!/usr/bin/env node
/**
 * Print the latest E2E summary and the failing test titles, with absolute
 * paths to any screenshots or traces Playwright kept under test-results/.
 *
 * Usage: node scripts/e2e-report.mjs [--file <path>]
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const argv = process.argv.slice(2);
let file = join(root, 'test-results', 'gates-summary.json');
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index];
  if (arg === '--file') file = resolve(argv[++index] ?? '');
  else if (arg.startsWith('--file=')) file = resolve(arg.slice('--file='.length));
  else {
    console.error(`[e2e-report] unknown argument: ${arg}`);
    process.exit(2);
  }
}

if (!existsSync(file)) {
  console.error(`[e2e-report] summary not found: ${file}`);
  process.exit(1);
}

const summary = JSON.parse(readFileSync(file, 'utf8'));
const resultsFile = summary.resultsFile
  ? isAbsolute(summary.resultsFile)
    ? summary.resultsFile
    : resolve(root, summary.resultsFile)
  : null;

console.log(`summary: ${file}`);
console.log(`started: ${summary.startedAt ?? 'unknown'}`);
console.log(`finished: ${summary.finishedAt ?? 'unknown'}`);
console.log(`playwright exit: ${summary.playwrightExitCode ?? 'unknown'}`);
console.log(
  `engines run: ${
    Array.isArray(summary.enginesRun) && summary.enginesRun.length > 0
      ? summary.enginesRun.map((engine) => `${engine.name} ${engine.version}`).join(', ')
      : 'none'
  }`,
);
if (Array.isArray(summary.enginesSkipped) && summary.enginesSkipped.length > 0) {
  for (const engine of summary.enginesSkipped) {
    console.log(`engine skipped: ${engine.name} (${engine.reason})`);
  }
}
if (resultsFile) console.log(`results: ${resultsFile}`);

function absolute(attachmentPath) {
  if (!attachmentPath) return null;
  return isAbsolute(attachmentPath) ? attachmentPath : resolve(root, attachmentPath);
}

const failures = [];

function walkSuite(suite, parents) {
  const titles = suite.title ? [...parents, suite.title] : parents;
  for (const spec of suite.specs ?? []) {
    const results = (spec.tests ?? []).flatMap((test) => test.results ?? []);
    const failed = !spec.ok || results.some((result) => result.status && result.status !== 'passed' && result.status !== 'skipped');
    if (!failed) continue;
    const attachments = results
      .flatMap((result) => result.attachments ?? [])
      .filter((attachment) => attachment.path && /screenshot|trace|video/i.test(`${attachment.name ?? ''} ${attachment.contentType ?? ''}`))
      .map((attachment) => absolute(attachment.path))
      .filter(Boolean);
    const errors = results
      .flatMap((result) => result.errors ?? [])
      .map((error) => error.message ?? error.value ?? '')
      .filter(Boolean);
    failures.push({
      title: [...titles, spec.title].filter(Boolean).join(' > '),
      file: suite.file ?? parents.file,
      line: spec.line,
      attachments: [...new Set(attachments)],
      errors,
    });
  }
  for (const child of suite.suites ?? []) walkSuite(child, titles);
}

if (resultsFile && existsSync(resultsFile)) {
  try {
    const report = JSON.parse(readFileSync(resultsFile, 'utf8'));
    for (const suite of report.suites ?? []) walkSuite(suite, []);
  } catch (error) {
    console.error(`[e2e-report] could not read results file: ${error instanceof Error ? error.message : String(error)}`);
  }
}

if (failures.length === 0) {
  console.log('failures: none');
} else {
  console.log(`failures: ${failures.length}`);
  for (const failure of failures) {
    console.log(`- ${failure.title}`);
    if (failure.file) console.log(`  file: ${failure.file}${failure.line ? `:${failure.line}` : ''}`);
    for (const attachment of failure.attachments) console.log(`  artifact: ${attachment}`);
    for (const error of failure.errors.slice(0, 3)) {
      const firstLine = error.split('\n')[0]?.trim();
      if (firstLine) console.log(`  error: ${firstLine}`);
    }
  }
}

// Also list any artifacts under test-results/ that could not be attached to a
// parsed failure (for example a run that died before writing JSON).
const testResults = join(root, 'test-results');
if (existsSync(testResults)) {
  try {
    const stat = statSync(testResults);
    if (stat.isDirectory() && typeof summary.playwrightExitCode === 'number' && summary.playwrightExitCode !== 0) {
      console.log(`artifacts directory: ${testResults}`);
    }
  } catch {
    // best effort only
  }
}
