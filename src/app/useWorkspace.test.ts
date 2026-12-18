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

  it('registers the global shortcuts with the ui-sdk, guarded by the open-dialog rule', () => {
    // The SDK owns key matching and keeps plain letters for typing; the
    // workspace's when guard adds the hand-rolled modal dialogs (manual,
    // note, log) that are not SDK layers, and focused selects. No global
    // key is dispatched by a hand-rolled window listener any more.
    for (const id of ['day', 'week', 'cadence', 'backlog', 'habits', 'log', 'note', 'session']) {
      expect(workspaceSource).toContain(`GLOBAL_SHORTCUT_KEYS.${id}`);
      expect(workspaceSource).toContain(`shortcutDescription('${id}')`);
    }
    expect(workspaceSource).not.toContain('GLOBAL_SHORTCUT_KEYS.month');
    expect(workspaceSource).toContain("import { useShortcut } from '@ui-sdk/react/shortcuts'");
    expect(workspaceSource).toContain('pageShortcutsAllowed');
    expect(workspaceSource).toContain("allowOpenDialogId: 'log-drawer'");
    expect(workspaceSource).not.toContain("window.addEventListener('keydown', onKeyDown)");
  });

  it('exposes the Add block request signal and keeps the backlog open by default', () => {
    expect(workspaceSource).toContain('const [backlogOpen, setBacklogOpen] = useState(true)');
    expect(workspaceSource).toContain('const [addBlockSignal, setAddBlockSignal] = useState(0)');
    expect(workspaceSource).toContain('const requestAddBlock = useCallback');
    expect(workspaceSource).toContain("setView('day')");
    expect(workspaceSource).toContain('addBlockSignal');
    expect(workspaceSource).toContain('requestAddBlock');
    expect(workspaceSource).toContain('progress');
  });

  it('gives initial reads worker cold-start headroom and exposes a day retry', () => {
    expect(workspaceSource).toContain('const [dayReload, setDayReload] = useState(0)');
    expect(workspaceSource).toContain('const retryDay = useCallback');
    expect(workspaceSource).toContain('retryDay,');
    expect(workspaceSource).not.toContain('REQUEST_TIMEOUT_MS');
  });

  it('parks an interrupted urgent item in the backlog without forcing open its modal', () => {
    const start = workspaceSource.indexOf('const applyUrgent = useCallback');
    const end = workspaceSource.indexOf('const runUrgent = useCallback', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = workspaceSource.slice(start, end);
    expect(body).toContain("if (result.interruption.resolution === 'backlog')");
    expect(body).toContain('setBacklogOpen(true)');
    expect(body).not.toContain('setBacklogFocusId');
  });

  it('derives the rail progress summary from existing day/week payloads', () => {
    const start = workspaceSource.indexOf('const progress = useMemo');
    expect(start).toBeGreaterThanOrEqual(0);
    const body = workspaceSource.slice(start, workspaceSource.indexOf('return {', start));
    expect(body).toContain('readWeek?.stats');
    expect(body).toContain('visiblePlan?.stats');
    expect(body).toContain('weekRangeLabel');
    expect(body).toContain('formatDuration');
    expect(body).not.toContain('fetch');
  });
});
