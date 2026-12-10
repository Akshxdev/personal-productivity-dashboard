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
    const start = workspaceSource.indexOf('const notice = createRemoteNotice({');
    expect(start).toBeGreaterThanOrEqual(0);
    const body = workspaceSource.slice(start, workspaceSource.indexOf('});', start));

    expect(body).toContain('reloadDay: reload');
    expect(body).toContain('setWeekReload');
    expect(body).toContain('setMonthReload');
    expect(body).toContain('setHabitsReload');
    expect(body).toContain('setIdeasReload');
    expect(body).toContain('setBacklogReload');
  });

  it('moves the month anchor by day key and draws only the anchor month', () => {
    // Previous/Next normalize the day-key anchor through its month key;
    // This month returns it to today. The board read is selected by
    // `readMonthFor`, which drops any payload for another month.
    expect(workspaceSource).toContain('shiftMonthAnchor(anchor, -1)');
    expect(workspaceSource).toContain('shiftMonthAnchor(anchor, 1)');
    expect(workspaceSource).toContain('setMonthAnchor(today)');
    expect(workspaceSource).toContain('readMonthFor(monthKey, month, cachedMonth)');
  });

  it('swallows shortcuts only behind a real dialog, not a complementary drawer', () => {
    // The note drawer is role=complementary above 768px (see
    // NoteDrawer.test.tsx), so keying the guard off [role="dialog"] is
    // what lets b/h/l/d/w/m/s work beside it there, while a modal sheet
    // still owns the keyboard.
    expect(workspaceSource).toContain("target.closest('[role=\"dialog\"]') !== null");
  });
});
