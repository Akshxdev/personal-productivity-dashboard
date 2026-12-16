#!/usr/bin/env node
/**
 * `npm run e2e`: build once, serve `dist/` on a free loopback port, run the
 * browser gates on every engine that can actually launch here, and report an
 * engine that cannot as skipped rather than passed.
 *
 * The engine probe is deliberately separate from Playwright's projects. A
 * browser that installed but is missing a host library must not turn four
 * green tests into four red ones, and must not disappear from the report
 * either: a skipped engine is printed with the reason it was skipped.
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, firefox, webkit } from '@playwright/test';
import { repoRoot, serveDist } from './serve.mjs';

const ENGINES = { chromium, firefox, webkit };
const requested = (process.env.PPD_E2E_ENGINES ?? 'chromium,firefox,webkit')
  .split(',')
  .map((name) => name.trim())
  .filter(Boolean);
const args = process.argv.slice(2);
const skipBuild = args.includes('--no-build');
const forwarded = args.filter((arg) => arg !== '--no-build');

function npmCommand() {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm';
}

async function canLaunch(type) {
  let browser = null;
  try {
    browser = await type.launch({ headless: true });
    return { ok: true, version: browser.version() };
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    const lines = text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '');
    const useful = lines.find((line) =>
      /missing dependencies|shared libraries|cannot open shared object|Executable doesn.t exist|Host system|could not launch/i.test(
        line,
      ),
    );
    return {
      ok: false,
      reason: (useful ?? lines[1] ?? lines[0] ?? text).replace(/^browserType\.launch:\s*/, ''),
    };
  } finally {
    await browser?.close().catch(() => undefined);
  }
}

async function main() {
  if (!skipBuild) {
    console.log('[e2e] npm run build');
    execFileSync(npmCommand(), ['run', 'build'], {
      cwd: repoRoot,
      stdio: 'inherit',
    });
  }

  const run = [];
  const skipped = [];
  for (const name of requested) {
    const type = ENGINES[name];
    if (!type) {
      skipped.push({ name, reason: 'unknown engine name' });
      continue;
    }
    const result = await canLaunch(type);
    if (result.ok) run.push({ name, version: result.version });
    else skipped.push({ name, reason: result.reason });
  }

  console.log(
    `[e2e] engines run: ${run.length === 0 ? 'none' : run.map((engine) => `${engine.name} ${engine.version}`).join(', ')}`,
  );
  if (skipped.length > 0) {
    console.log('[e2e] engines skipped:');
    for (const engine of skipped) console.log(`[e2e]   ${engine.name}: ${engine.reason}`);
  }
  if (run.length === 0) {
    console.error('[e2e] no browser engine could launch; nothing to test');
    process.exitCode = 1;
    return;
  }

  const { server, url } = await serveDist();
  console.log(`[e2e] serving ${url} (no 127.0.0.1:4317 service)`);

  const resultsDir = join(repoRoot, 'test-results');
  mkdirSync(resultsDir, { recursive: true });
  const startedAt = new Date().toISOString();
  const jsonPath = join(resultsDir, `gates-${startedAt.replace(/[:.]/g, '-')}.json`);

  const cli = join(repoRoot, 'node_modules', '@playwright', 'test', 'cli.js');
  const child = spawn(
    process.execPath,
    [
      cli,
      'test',
      '--config',
      join(repoRoot, 'tests', 'e2e', 'playwright.config.ts'),
      ...forwarded,
    ],
    {
      cwd: repoRoot,
      stdio: 'inherit',
      env: {
        ...process.env,
        PPD_E2E_BASE_URL: url,
        PPD_E2E_ENGINES: run.map((engine) => engine.name).join(','),
        PPD_E2E_JSON: jsonPath,
      },
    },
  );
  const status = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve(code));
  });
  server.close();

  const summary = {
    startedAt,
    finishedAt: new Date().toISOString(),
    enginesRun: run,
    enginesSkipped: skipped,
    playwrightExitCode: status ?? 1,
    resultsFile: jsonPath,
    args: forwarded,
  };
  writeFileSync(join(resultsDir, 'gates-summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  console.log(`[e2e] results: ${jsonPath}`);
  console.log(`[e2e] summary: ${JSON.stringify(summary, null, 2)}`);
  process.exitCode = status ?? 1;
}

main().catch((error) => {
  console.error(`[e2e] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
