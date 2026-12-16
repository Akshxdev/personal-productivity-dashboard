#!/usr/bin/env node
/**
 * Point a git worktree's `node_modules` at the primary checkout's install.
 *
 * `npm install` in every worktree duplicates hundreds of megabytes. A symlink
 * shares one install while keeping the worktree independent. Running this from
 * the primary checkout, or when `node_modules` already exists (including a
 * symlink), is a clean no-op.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

function worktrees() {
  const output = execFileSync('git', ['worktree', 'list', '--porcelain'], {
    cwd: root,
    encoding: 'utf8',
  });
  const paths = [];
  for (const line of output.split('\n')) {
    if (line.startsWith('worktree ')) paths.push(resolve(line.slice('worktree '.length).trim()));
  }
  return paths;
}

function exists() {
  try {
    lstatSync(join(root, 'node_modules'));
    return true;
  } catch {
    return false;
  }
}

try {
  const list = worktrees();
  const primary = list[0] ?? root;
  if (primary === root) {
    console.log('[setup-worktree] primary checkout; nothing to do.');
    process.exit(0);
  }
  if (exists()) {
    console.log('[setup-worktree] node_modules already present; nothing to do.');
    process.exit(0);
  }
  const target = join(primary, 'node_modules');
  if (!existsSync(target)) {
    console.warn(`[setup-worktree] primary node_modules not found at ${target}; run npm install in the primary checkout first.`);
    process.exit(0);
  }
  symlinkSync(target, join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  console.log(`[setup-worktree] linked node_modules -> ${target}`);
} catch (error) {
  console.warn(
    `[setup-worktree] skipped: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(0);
}
