/**
 * Another tab wrote. The `ppd` BroadcastChannel notice is a fact this tab has
 * not drawn yet, and it is debounced so a burst of writes costs one refresh.
 *
 * What a notice may not do is decide it is "probably mine": a tab's own
 * high-water mark records the highest seq its worker has *seen*, not the seqs
 * it *wrote*, so a remote write below it would be skipped forever. The channel
 * does not echo to its sender, so every notice that arrives here is another
 * tab's write; it refreshes, whatever seq it carries, and the debounce is the
 * only thing it remembers between notices.
 */

export interface RemoteNoticeActions {
  /** The log drawer's list grew. */
  refreshLog(): void;
  /** Re-read the day on screen. */
  reloadDay(): void;
  /** Re-read the week board and mark it unconfirmed until it answers. */
  refreshWeek(): void;
  /** Re-read the month rail. */
  refreshMonth(): void;
  /** Re-read the backlog queue. */
  refreshBacklog(): void;
  /** Re-read the habits rail: another tab ticked a habit. */
  refreshHabits(): void;
  /** Re-read the ideas panel: another tab edited or picked an idea. */
  refreshIdeas(): void;
}

export interface RemoteNotice {
  /** A notice arrived with this lastSeq. */
  notice(lastSeq: number): void;
  /** Drop a pending refresh; the channel is closing. */
  dispose(): void;
}

export function createRemoteNotice(
  actions: RemoteNoticeActions,
  schedule: (callback: () => void, ms: number) => number = (callback, ms) =>
    setTimeout(callback, ms) as unknown as number,
  cancel: (handle: number) => void = (handle) => clearTimeout(handle),
): RemoteNotice {
  let timer: number | null = null;

  return {
    notice(_lastSeq) {
      if (timer !== null) return;
      timer = schedule(() => {
        timer = null;
        actions.refreshLog();
        actions.reloadDay();
        actions.refreshWeek();
        actions.refreshMonth();
        actions.refreshBacklog();
        actions.refreshHabits();
        actions.refreshIdeas();
      }, 50);
    },
    dispose() {
      if (timer !== null) cancel(timer);
      timer = null;
    },
  };
}
