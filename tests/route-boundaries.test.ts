import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Route boundaries, enforced mechanically:
 * - Landing motion dependencies stay in the Landing/Manual entry only, never
 *   in the Dashboard, engine or service.
 * - No shipped route or backend file reads or writes document.cookie.
 */

const root = fileURLToPath(new URL('..', import.meta.url));

function walk(directory: string, extensions: string[]): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory)) {
    const full = join(directory, entry);
    if (statSync(full).isDirectory()) {
      files.push(...walk(full, extensions));
    } else if (extensions.some((extension) => entry.endsWith(extension))) {
      files.push(full);
    }
  }
  return files;
}

function isTestFile(file: string): boolean {
  return /\.test\.(?:ts|tsx|mjs)$/.test(file);
}

function rel(file: string): string {
  return relative(root, file).replace(/\\/g, '/');
}

function offenders(files: string[], pattern: RegExp): string[] {
  const hits: string[] = [];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const [index, line] of source.split('\n').entries()) {
      if (pattern.test(line)) hits.push(`${rel(file)}:${index + 1}: ${line.trim()}`);
    }
  }
  return hits;
}

const srcFiles = walk(join(root, 'src'), ['.ts', '.tsx']).filter((file) => !isTestFile(file));
const engineFiles = walk(join(root, 'engine'), ['.ts', '.mjs']).filter((file) => !isTestFile(file));
const serviceFiles = walk(join(root, 'service'), ['.mjs']).filter((file) => !isTestFile(file));
const routeGate = join(root, 'public', 'route-gate.js');

const MOTION_PACKAGES = String.raw`(?:gsap|@gsap\/react|animejs)`;
const MOTION_IMPORT = new RegExp(
  String.raw`(?:\b(?:import|export)\b[^'"]*\bfrom\s*|\bimport\s*|\b(?:import|require)\s*\(\s*)['"]${MOTION_PACKAGES}(?:\/[^'"]*)?['"]`,
);

const COOKIE_REFERENCE = /\bdocument\s*(?:\.\s*cookie\b|\[\s*['"]cookie['"]\s*\])/;

const motionBoundaryFiles = [...srcFiles, ...engineFiles, ...serviceFiles].filter((file) => {
  const path = rel(file);
  return !path.startsWith('src/landing/') && !path.startsWith('src/manual/');
});

describe('route boundaries', () => {
  it('keeps third-party motion packages out of Dashboard, engine and service', () => {
    expect(motionBoundaryFiles.map(rel)).toContain('src/main.tsx');
    expect(offenders(motionBoundaryFiles, MOTION_IMPORT)).toEqual([]);
  });

  it('never references document.cookie in src, route-gate, engine or service', () => {
    const files = [...srcFiles, ...engineFiles, ...serviceFiles, routeGate];
    expect(files).toContain(routeGate);
    expect(offenders(files, COOKIE_REFERENCE)).toEqual([]);
  });
});
