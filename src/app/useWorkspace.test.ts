import { describe, expect, it } from 'vitest';

/**
 * The other tab's write, read out of the source the way writes.test.ts
 * reads the workspace handlers: the hook needs a DOM this suite does not
 * have, so the broadcast handler's wiring is asserted where it lives. A
 * remote write must refresh every surface that projects the same log, or
 * the stale copy is the one a later local write overwrites.
 */
const workspaceSource =
  (import.meta.glob('./useWorkspace.ts', {
    query: '?raw',
    import: 'default',
    eager: true,
  }) as Record<string, string>)['./useWorkspace.ts'] ?? '';

describe('a write in another tab', () => {
  it('refreshes habits, ideas and the backlog as well as day, week and month', () => {
    const start = workspaceSource.indexOf('remoteReadTimer.current = window.setTimeout');
    expect(start).toBeGreaterThanOrEqual(0);
    const body = workspaceSource.slice(start, workspaceSource.indexOf('}, 50);', start));

    expect(body).toContain('reload()');
    expect(body).toContain('setWeekReload');
    expect(body).toContain('setMonthReload');
    expect(body).toContain('setHabitsReload');
    expect(body).toContain('setIdeasReload');
    expect(body).toContain('setBacklogReload');
  });

  it('swallows shortcuts only behind a real dialog, not a complementary drawer', () => {
    // The note drawer is role=complementary above 768px (see
    // NoteDrawer.test.tsx), so keying the guard off [role="dialog"] is
    // what lets b/h/l/d/w/m/s work beside it there, while a modal sheet
    // still owns the keyboard.
    expect(workspaceSource).toContain("target.closest('[role=\"dialog\"]') !== null");
  });
});
