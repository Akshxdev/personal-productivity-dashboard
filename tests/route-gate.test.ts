import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const source = readFileSync(
  fileURLToPath(new URL('../public/route-gate.js', import.meta.url)),
  'utf8',
);

function runGate(args: {
  search?: string;
  protocol?: string;
  storage?: Record<string, string>;
  throwOnRead?: boolean;
}): string | null {
  let replaced: string | null = null;
  const windowMock = {
    location: {
      search: args.search ?? '',
      protocol: args.protocol ?? 'https:',
      replace(target: string) {
        replaced = target;
      },
    },
    localStorage: {
      getItem(key: string): string | null {
        if (args.throwOnRead) throw new Error('storage refused');
        return args.storage?.[key] ?? null;
      },
    },
  };
  const run = new Function('window', 'URLSearchParams', source) as (
    windowValue: typeof windowMock,
    params: typeof URLSearchParams,
  ) => void;
  run(windowMock, URLSearchParams);
  return replaced;
}

describe('the pre-paint route gate', () => {
  it('never reads or writes document.cookie', () => {
    expect(source).not.toMatch(/document\s*\.\s*cookie/);
    expect(source).not.toMatch(/\bcookie\s*=/);
  });

  it('leaves a first visit on the landing page', () => {
    expect(runGate({})).toBeNull();
  });

  it('sends a returning HTTP visitor to /dashboard', () => {
    expect(runGate({ storage: { 'ppd.returning': '1' } })).toBe('/dashboard');
  });

  it('sends a returning file:// visitor to ./dashboard.html', () => {
    expect(
      runGate({ protocol: 'file:', storage: { 'ppd.returning': '1' } }),
    ).toBe('./dashboard.html');
  });

  it('lets ?landing=1 win over the returning flag', () => {
    expect(
      runGate({ search: '?landing=1', storage: { 'ppd.returning': '1' } }),
    ).toBeNull();
  });

  it('stays on the landing page when storage throws', () => {
    expect(runGate({ throwOnRead: true })).toBeNull();
  });
});
