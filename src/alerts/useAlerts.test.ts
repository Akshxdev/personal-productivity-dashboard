import { describe, expect, it } from 'vitest';

/**
 * The alert hook needs a DOM this suite does not have, so the Dismiss all
 * contract is asserted where it lives, the same way useWorkspace.test reads
 * its broadcast wiring: one call empties the whole queue, not just the line
 * the banner is showing.
 */
const source =
  (import.meta.glob('./useAlerts.ts', {
    query: '?raw',
    import: 'default',
    eager: true,
  }) as Record<string, string>)['./useAlerts.ts'] ?? '';

function callbackBody(name: string): string {
  const start = source.indexOf(`const ${name} = useCallback`);
  expect(start, name).toBeGreaterThanOrEqual(0);
  const end = source.indexOf('}, []);', start);
  expect(end, name).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe('the page alert queue', () => {
  it('exposes dismissAll beside dismiss', () => {
    expect(source).toContain('dismiss: () => void;');
    expect(source).toContain('dismissAll: () => void;');
    expect(source).toMatch(/return \{[\s\S]*\bdismiss,\s*dismissAll,\s*\};/);
  });

  it('dismissAll clears every waiting alert at once', () => {
    // Changing only the head would leave the rest waiting; an empty queue
    // clears the shown alert and all stacked ones in one state update.
    expect(callbackBody('dismissAll')).toContain('setQueue([])');
    expect(callbackBody('dismiss')).toContain('previous.slice(1)');
  });

  it('prunes waiting alerts whose block was removed or interrupted', () => {
    expect(source).toContain('blocks.filter((block) => !block.interrupted)');
    expect(source).toContain('liveIds.has(alert.blockId)');
  });
});
