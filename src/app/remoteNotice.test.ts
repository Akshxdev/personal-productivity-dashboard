import { describe, expect, it } from 'vitest';
import { createRemoteNotice, type RemoteNoticeActions } from './remoteNotice';

/**
 * Another tab's write, as this tab hears it. The defects these tests hold:
 * the backlog was never refreshed, and a notice whose seq sat below this tab's
 * own high-water mark was dropped as "probably mine" even though it came from
 * another tab. There is no high-water mark here to drop it: every notice
 * refreshes, and the burst is debounced.
 */

function manualClock(): {
  schedule(callback: () => void, ms: number): number;
  cancel(handle: number): void;
  run(): void;
  pending(): number;
} {
  let next = 1;
  const tasks = new Map<number, () => void>();
  return {
    schedule(callback) {
      const handle = next++;
      tasks.set(handle, callback);
      return handle;
    },
    cancel(handle) {
      tasks.delete(handle);
    },
    run() {
      const due = [...tasks.values()];
      tasks.clear();
      for (const callback of due) callback();
    },
    pending: () => tasks.size,
  };
}

function surfaces(): { calls: string[]; actions: RemoteNoticeActions } {
  const calls: string[] = [];
  return {
    calls,
    actions: {
      refreshLog: () => calls.push('log'),
      reloadDay: () => calls.push('day'),
      refreshWeek: () => calls.push('week'),
      refreshMonth: () => calls.push('month'),
      refreshBacklog: () => calls.push('backlog'),
      refreshHabits: () => calls.push('habits'),
      refreshIdeas: () => calls.push('ideas'),
    },
  };
}

describe('the remote notice', () => {
  it('refreshes every surface once for a burst, the backlog included', () => {
    const clock = manualClock();
    const { calls, actions } = surfaces();
    const notice = createRemoteNotice(actions, clock.schedule, clock.cancel);

    notice.notice(5);
    notice.notice(8);
    notice.notice(6);

    expect(clock.pending()).toBe(1);
    clock.run();
    expect(calls).toEqual(['log', 'day', 'week', 'month', 'backlog', 'habits', 'ideas']);
  });

  it('a later notice with a lower seq is still a new fact', () => {
    const clock = manualClock();
    const { calls, actions } = surfaces();
    const notice = createRemoteNotice(actions, clock.schedule, clock.cancel);

    notice.notice(8);
    clock.run();
    notice.notice(5);
    clock.run();

    expect(calls).toEqual([
      'log', 'day', 'week', 'month', 'backlog', 'habits', 'ideas',
      'log', 'day', 'week', 'month', 'backlog', 'habits', 'ideas',
    ]);
  });

  it('drops a pending refresh when the channel closes', () => {
    const clock = manualClock();
    const { calls, actions } = surfaces();
    const notice = createRemoteNotice(actions, clock.schedule, clock.cancel);

    notice.notice(1);
    notice.dispose();
    clock.run();

    expect(calls).toEqual([]);
  });
});
