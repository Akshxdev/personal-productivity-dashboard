#!/usr/bin/env node
/**
 * Install the repository's git hooks by pointing core.hooksPath at `.githooks`.
 *
 * Runs from npm's `prepare` script: in a Docker image or CI tarball there is no
 * `.git`, and in CI hooks are not wanted anyway. Both cases exit 0 without
 * noise so an install or build never fails because this is not a checkout.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

if (process.env.CI) {
  console.log('[install-hooks] CI detected; skipping git hooks.');
  process.exit(0);
}

if (!existsSync(join(root, '.git'))) {
  console.log('[install-hooks] no .git directory; skipping git hooks.');
  process.exit(0);
}

try {
  execFileSync('git', ['rev-parse', '--git-dir'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: root, stdio: 'ignore' });
  console.log('[install-hooks] core.hooksPath = .githooks');
} catch (error) {
  console.warn(
    `[install-hooks] skipped: ${error instanceof Error ? error.message : String(error)}`,
  );
}
