import { useState, useRef, useEffect } from 'react';
import type { ReactNode } from 'react';
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@ui-sdk/react/dialog';
import {
  Drawer,
  DrawerBackdrop,
  DrawerClose,
  DrawerContent,
  DrawerTitle,
  DrawerTrigger,
} from '@ui-sdk/react/drawer';
import { Resizable, ResizableHandle, ResizablePanel } from '@ui-sdk/react/resizable';
import { useShortcut, useShortcutHint } from '@ui-sdk/react/shortcuts';
import {
  BACKLOG_PANEL_SELECTOR,
  FIELD_ESCAPE_ATTR,
  GLOBAL_SHORTCUT_KEYS,
  HABITS_DISCLOSURE_SELECTOR,
  executeShellEscape,
  isEditableTarget,
  leaveEditableTarget,
  pageShortcutsAllowed,
  shortcutDescription,
} from './keyboard';
import { Tabs, TabsList, TabsPanel, TabsTab } from '@ui-sdk/react/tabs';
import { useWorkspace, type Workspace } from './useWorkspace';
import { computeScrollThumb, isNowOutOfView } from './nowScroll';
import { DisclosurePanel } from './DisclosurePanel';
import { useViewport } from './useViewport';
import { Manual, ManualButton, hasSeenManual } from '../manual/Manual';
import { DayGrid } from '../DayGrid';
import { NowLine } from '../NowLine';
import { CurrentStrip } from '../CurrentStrip';
import { QuickStart } from '../QuickStart';
import { AlertsBanner, AlertsControl } from '../alerts/AlertsBanner';
import { usePageAlerts } from '../alerts/useAlerts';
import {
  daySnapshot,
  downloadSnapshot,
  nextSequence,
  weekSnapshot,
} from '../alerts/ics';
import { MonthBoard } from '../MonthBoard';
import { WeekBoard } from '../WeekBoard';
import { HabitsPanel } from '../HabitsPanel';
import { BacklogPanel, type BacklogDragPreview } from '../BacklogPanel';
import { RadioPlayer } from '../radio/RadioPlayer';
import { ConnectAgentDialog } from '../webmcp/ConnectAgentDialog';
import { useStorage } from '../storage/useStorage';
import { StorageBanners, StoragePanel } from '../storage/StoragePanel';
import { NoteDrawer } from '../NoteDrawer';
import { Cadence } from '../Cadence';
import { LogDrawer } from '../LogDrawer';
import { InterruptSheet } from '../InterruptSheet';
import { addDays } from '../../service/day.mjs';
import { shiftWeek } from '../week';
import type { BacklogItem } from '../api';
import { Icon, type IconName } from '../ui/Icon';
import '../ui/tokens.css';
import '../ui/icon.css';
import '../ui/motion.css';
import './Shell.css';

/**
 * The shell: the app. One frame, three layout shapes, and the real surfaces in
 * every slot.
 *
 * Wide is three columns — the left rail (progress, month mini-calendar, habits,
 * streak), the centre view, the right rail (focus slot, backlog, radio, and the
 * minimal Notes/Log utility bar). Medium keeps the left rail and moves the
 * right one into a drawer whose handle sits on the shell's right edge. Narrow
 * is one column, and both rails become bottom sheets with a trigger each in a
 * bar that stays at the bottom of the screen.
 *
 * The data lives in `useWorkspace`: this file is the layout and the two things
 * a layout owns — which view is open and whether the manual is showing. The
 * tab list and the drawers are the UI SDK's, so the roving tab index, the focus
 * trap, Escape, the backdrop and the return of focus are its behaviour, not a
 * second implementation. The manual is a page, not a drawer: it is the landing
 * page on first run and it fills the screen.
 *
 * Every slot is labelled, and every surface writes its own empty, loading,
 * error and full states. A rail that cannot be wide enough scrolls inside
 * itself; the document never gains a horizontal scrollbar.
 *
 * The header also carries the two things that exist outside a surface: the
 * alerts control and `Export .ics` for the view that is open. The banner sits
 * above the views, because an alert is about the day's blocks, not about the
 * tab a person happens to be looking at. Both are the shell's, because they
 * act on the view rather than on a surface inside it.
 */

export type ShellView = 'day' | 'week' | 'cadence';

interface ViewDefinition {
  value: ShellView;
  label: string;
  /** The keys that reach this view, in the UI SDK's shortcut syntax. */
  keys: string;
  icon: IconName;
}

const VIEWS: readonly ViewDefinition[] = [
  { value: 'day', label: 'Day', keys: 'd', icon: 'day' },
  { value: 'week', label: 'Week', keys: 'w', icon: 'week' },
  { value: 'cadence', label: 'Cadence', keys: 'c', icon: 'cadence' },
];

const VIEW_TITLE: Record<ShellView, string> = {
  day: 'Day',
  week: 'Week',
  cadence: 'Cadence',
};

/** A day key (`YYYY-MM-DD`) as a local-noon date, or null when it is not a day key. Noon keeps DST edges off the label. */
function dateForDayKey(key: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!match) return null;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** The header's date for a day key, in the person's own locale; the key itself when it is not a date. */
export function headerDateLabel(dayKey: string): string {
  const date = dateForDayKey(dayKey);
  if (!date) return dayKey;
  return new Intl.DateTimeFormat(undefined, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  }).format(date);
}

/**
 * The header's date (ticket 52): the day being viewed, not the clock's day
 * dressed as it, so the date and the planned/worked figures under it always
 * describe the same day in the Day, Week and Month views. Today survives
 * only as the return chip beside a viewed day that is not today — one full
 * date on the header, never two competing ones.
 */
export function HeaderDate({
  viewedDay,
  today,
  onToday,
}: {
  viewedDay: string;
  today: string;
  onToday: () => void;
}) {
  const label = headerDateLabel(viewedDay);
  if (viewedDay === today) {
    return (
      <time className="shell-date" dateTime={viewedDay}>
        {label}
      </time>
    );
  }
  return (
    <span className="shell-date-line">
      <time className="shell-date" dateTime={viewedDay}>
        {label}
      </time>
      <button
        type="button"
        className="shell-today"
        aria-label="Back to today"
        title="Back to today"
        onClick={onToday}
      >
        Back to today
      </button>
    </span>
  );
}

function ViewTab({ value, label, keys, icon }: ViewDefinition) {
  // The shortcut stays in the accessibility tree as `aria-keyshortcuts`, but
  // the keycap glyph is not drawn inside the tab any more: three clean words.
  const hint = useShortcutHint(keys);

  return (
    <TabsTab
      className="shell-tab"
      value={value}
      aria-keyshortcuts={hint.ariaKeyshortcuts}
    >
      <Icon name={icon} size={16} />
      <span className="shell-tab-label">{label}</span>
    </TabsTab>
  );
}

interface PlacingBacklogItem {
  id: string;
  title: string;
  durationMinutes: number;
}

/** Compact return-to-now control shown when the present moment scrolls out of view. */
export function NowJumpButton({ onJump }: { onJump: () => void }) {
  return (
    <button
      type="button"
      className="shell-now-jump motion-press"
      aria-label="Scroll timeline to current time"
      title="Scroll timeline to current time"
      onClick={onJump}
    >
      <span className="shell-now-jump-dot" aria-hidden="true" />
      Now
    </button>
  );
}

/** Top-of-timeline navigation, block count summary, and Urgent / Schedule task actions. */
function TimelineBar({
  ws,
  onToday,
  onOpenUrgent,
  nowOutOfView,
}: {
  ws: Workspace;
  onToday: () => void;
  onOpenUrgent: () => void;
  nowOutOfView: boolean;
}) {
  const blockCount = ws.visiblePlan?.blocks.length ?? null;
  const blockCountLabel =
    blockCount === null
      ? '—'
      : blockCount === 0
        ? 'No blocks'
        : `${blockCount} ${blockCount === 1 ? 'block' : 'blocks'}`;

  return (
    <div className="shell-present shell-timeline-bar">
      <div className="shell-timeline-bar-left">
        <div className="shell-day-nav" role="group" aria-label="Change day">
          <button
            type="button"
            className="shell-day-nav-btn"
            aria-label="Previous day"
            title="Previous day"
            onClick={() => ws.openDay(addDays(ws.displayedDay, -1))}
          >
            ‹
          </button>
          <button
            type="button"
            className="shell-day-nav-btn"
            aria-label="Next day"
            title="Next day"
            onClick={() => ws.openDay(addDays(ws.displayedDay, 1))}
          >
            ›
          </button>
        </div>

        {!ws.isToday ? (
          <button
            type="button"
            className="shell-day-nav-today"
            aria-label="Go back to today"
            onClick={onToday}
          >
            ↩ Go back to today
          </button>
        ) : null}

        <span className="shell-timeline-day-meta mono">{blockCountLabel}</span>
      </div>

      <div className="shell-timeline-actions">
        {ws.isToday && nowOutOfView ? (
          <NowJumpButton onJump={() => ws.scrollToNow('smooth')} />
        ) : null}
        <button
          type="button"
          className="shell-urgent-btn motion-press"
          onClick={onOpenUrgent}
          disabled={ws.sealed || ws.quickBusy || ws.interrupt !== null}
          aria-label="Urgent"
          title={ws.sealed ? 'This day is sealed' : 'Start an urgent task right now'}
        >
          <Icon name="urgent" size={16} />
          <span>Urgent</span>
        </button>
        <button
          type="button"
          className="shell-add-block motion-press"
          onClick={ws.requestAddBlock}
          disabled={ws.sealed}
          aria-label="Schedule task"
          title={ws.sealed ? 'This day is sealed' : 'Schedule a task on the timeline'}
        >
          <span className="shell-add-block-plus" aria-hidden="true">
            +
          </span>
          <span className="shell-add-block-word">Schedule task</span>
        </button>
      </div>
    </div>
  );
}

/** Right-rail Focus Timer card (Start/Stop, status badge, active task and live clock). */
function RightRailFocusTimer({ ws }: { ws: Workspace }) {
  const timerState =
    ws.visiblePlan === null && ws.status === 'ok' ? 'loading' : ws.present.state;
  return (
    <section
      className="shell-panel shell-focus-timer"
      data-slot="focus-timer"
      aria-label="Focus timer"
    >
      <div className="shell-panel-head">
        <h2 className="shell-panel-title shell-kicker">Focus timer</h2>
      </div>
      <div
        className="focus-timer-card"
        data-state={timerState}
        data-urgent={ws.stripUrgent ? 'true' : undefined}
      >
        <CurrentStrip
          state={ws.present.state}
          loading={ws.visiblePlan === null && ws.status === 'ok'}
          title={ws.stripTitle}
          windowLabel={ws.stripWindow}
          note={ws.stripNote}
          urgent={ws.stripUrgent}
          queued={ws.present.state === 'current' ? ws.present.queued : null}
          elapsed={ws.present.state === 'current' ? ws.present.elapsed : null}
          busy={ws.sessionBusy}
          error={ws.sessionError}
          canStart={ws.canStart}
          onStart={() => {
            if (ws.present.named) ws.toggleSession(ws.present.named);
          }}
          onStop={() => {
            const running = ws.present.openSession?.blockId;
            if (running) ws.runSessionWrite('stop', running);
          }}
        />
      </div>
    </section>
  );
}

/** The centre's Day view: sleek top bar above the scrollable 24-hour timeline. */
function DaySurface({
  ws,
  onToday,
  externalDropPreview,
  placingItem,
  onPlaceItem,
  onCancelPlace,
}: {
  ws: Workspace;
  onToday: () => void;
  externalDropPreview: BacklogDragPreview | null;
  placingItem: PlacingBacklogItem | null;
  onPlaceItem: (startMin: number) => Promise<boolean | string>;
  onCancelPlace: () => void;
}) {
  const [urgentOpen, setUrgentOpen] = useState(false);
  const [urgentDuration, setUrgentDuration] = useState<number>(60);
  const wasUrgentBusy = useRef(false);
  const [nowOutOfView, setNowOutOfView] = useState(false);
  const [scrollThumb, setScrollThumb] = useState({ visible: false, top: 0, ratio: 1 });
  const [scrolling, setScrolling] = useState(false);
  const scrollEndTimer = useRef<number | null>(null);

  useEffect(() => {
    if (ws.interrupt !== null) {
      setUrgentOpen(false);
      setUrgentDuration(60);
      wasUrgentBusy.current = false;
      return;
    }
    const prevBusy = wasUrgentBusy.current;
    wasUrgentBusy.current = ws.quickBusy;
    if (prevBusy && !ws.quickBusy && !ws.quickError && ws.quickTitle === '') {
      setUrgentOpen(false);
      setUrgentDuration(60);
    }
  }, [ws.interrupt, ws.quickBusy, ws.quickError, ws.quickTitle]);

  useEffect(() => {
    return () => {
      if (scrollEndTimer.current !== null) {
        window.clearTimeout(scrollEndTimer.current);
        scrollEndTimer.current = null;
      }
    };
  }, []);

  // Passive scroll/resize tracking for the Now jump pill and the custom
  // timeline scrollbar. The measurements are rAF-throttled; the scrolling flag
  // clears shortly after the last scroll so the thumb settles quietly.
  useEffect(() => {
    const container = ws.scrollRef.current;
    if (!container) return;
    let frame = 0;

    const measure = () => {
      frame = 0;
      const { scrollTop, scrollHeight, clientHeight } = container;
      setScrollThumb(computeScrollThumb({ scrollTop, scrollHeight, clientHeight }));
      const line = container.querySelector<HTMLElement>('.now-line');
      if (!line || clientHeight <= 0) {
        setNowOutOfView(false);
        return;
      }
      const lineTop =
        line.getBoundingClientRect().top -
        container.getBoundingClientRect().top +
        container.scrollTop;
      setNowOutOfView(isNowOutOfView({ lineTop, scrollTop, clientHeight }));
    };
    const scheduleMeasure = () => {
      if (frame) return;
      frame = requestAnimationFrame(measure);
    };
    const onScroll = () => {
      scheduleMeasure();
      setScrolling(true);
      if (scrollEndTimer.current !== null) window.clearTimeout(scrollEndTimer.current);
      scrollEndTimer.current = window.setTimeout(() => {
        scrollEndTimer.current = null;
        setScrolling(false);
      }, 500);
    };

    measure();
    container.addEventListener('scroll', onScroll, { passive: true });
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(scheduleMeasure);
      observer.observe(container);
    } else {
      window.addEventListener('resize', scheduleMeasure);
    }
    return () => {
      if (frame) cancelAnimationFrame(frame);
      container.removeEventListener('scroll', onScroll);
      observer?.disconnect();
      window.removeEventListener('resize', scheduleMeasure);
    };
  }, [ws.scrollRef, ws.isToday, ws.displayedDay, ws.nowMinutes]);

  return (
    <div className="shell-day">
      <h2 className="visually-hidden">Day schedule</h2>
      <TimelineBar
        ws={ws}
        onToday={onToday}
        onOpenUrgent={() => setUrgentOpen(true)}
        nowOutOfView={nowOutOfView}
      />

      <Dialog
        open={urgentOpen}
        onOpenChange={(next) => {
          setUrgentOpen(next);
          if (!next) {
            setUrgentDuration(60);
            if (ws.quickError) ws.setQuickError(null);
          }
        }}
      >
        <DialogBackdrop className="habits-dialog-backdrop" />
        <DialogContent className="habits-dialog urgent-dialog">
          <div className="habits-dialog-head">
            <div className="urgent-dialog-title-row">
              <Icon name="urgent" size={16} className="urgent-dialog-icon" />
              <DialogTitle className="habits-dialog-title">Start urgent task</DialogTitle>
            </div>
            <DialogClose className="habits-dialog-close" aria-label="Close">
              ×
            </DialogClose>
          </div>
          <DialogDescription className="habits-dialog-desc">
            Starts right now at the current quarter hour. If a session is running, you can park or
            reschedule it next.
          </DialogDescription>
          <QuickStart
            title={ws.quickTitle}
            busy={ws.quickBusy || ws.interrupt !== null}
            error={ws.quickError}
            running={
              ws.present.state === 'current'
                ? {
                    title:
                      ws.present.named?.title ??
                      ws.present.openSession?.title ??
                      'This block',
                  }
                : null
            }
            inputRef={ws.quickInputRef}
            autoFocus
            placeholder="What needs attention right now?"
            submitLabel="Start now"
            durationMinutes={urgentDuration}
            onDurationChange={setUrgentDuration}
            onCancel={() => {
              setUrgentOpen(false);
              setUrgentDuration(60);
            }}
            onTitleChange={(value) => {
              ws.setQuickTitle(value);
              if (ws.quickError) ws.setQuickError(null);
            }}
            onStart={() => ws.handleQuickStart(urgentDuration)}
          />
        </DialogContent>
      </Dialog>

      <div
        className="shell-day-scroll-wrap"
        data-scrolling={scrolling ? 'true' : undefined}
      >
        <div className="shell-day-scroll" ref={ws.scrollRef}>
          <DayGrid
            day={ws.displayedDay}
            blocks={ws.visiblePlan?.blocks ?? []}
            nowMinutes={ws.nowMinutes}
            unsavedIds={ws.unsavedIds}
            pendingPatches={ws.pendingBlockPatches}
            runningId={ws.present.openSession?.blockId ?? null}
            elapsed={ws.present.elapsed}
            sealed={ws.sealed}
            onToggleSession={ws.toggleSession}
            onCreate={ws.handleCreate}
            onPatch={ws.handlePatch}
            onRemove={ws.handleRemoveBlock}
            onDuplicate={ws.handleDuplicateBlock}
            lastRemoved={ws.lastRemoved}
            onUndoRemove={ws.handleUndoRemove}
            onDismissRemoved={ws.dismissRemoved}
            onSendToBacklog={ws.handleSendToBacklog}
            onBacklogDropTargetChange={ws.setBacklogDropActive}
            externalDropPreview={externalDropPreview}
            placingItem={placingItem}
            onPlaceItem={onPlaceItem}
            onCancelPlace={onCancelPlace}
            createSignal={ws.addBlockSignal}
            onConsumeCreateSignal={ws.consumeAddBlockSignal}
          >
            {ws.isToday ? <NowLine minutes={ws.nowMinutes} /> : null}
            </DayGrid>
        </div>
        <div
          className="shell-scroll-rail"
          aria-hidden="true"
          data-visible={scrollThumb.visible ? 'true' : 'false'}
        >
          <div
            className="shell-scroll-thumb"
            style={{
              transform: `translateY(${scrollThumb.top}px) scaleY(${scrollThumb.ratio})`,
            }}
          />
        </div>
      </div>
    </div>
  );
}

/** The month grid, compacted for the rail. */
function RailMonth({ ws }: { ws: Workspace }) {
  return (
    <section className="shell-panel shell-panel-month" aria-label="Month">
      <MonthBoard
        month={ws.boardMonth}
        hasRead={ws.readMonth !== null}
        status={ws.monthStatus}
        today={ws.today}
        selectedDay={ws.displayedDay}
        onPrevMonth={ws.prevMonth}
        onNextMonth={ws.nextMonth}
        onThisMonth={ws.thisMonth}
        onBackToDay={() => ws.setView('day')}
        onRetry={() => ws.setMonthReload((count) => count + 1)}
        onOpenDay={ws.openDay}
        compact
        hideOfflineMark
      />
    </section>
  );
}

/** The streak is a fact about habits, pinned cleanly at the bottom-left. */
function RailStreak({ ws }: { ws: Workspace }) {
  const streak = ws.habits?.streak ?? null;
  const count = streak ? streak.current : null;

  return (
    <section
      className="shell-panel shell-streak"
      aria-label="Streak"
      title={streak ? `Best streak: ${streak.best} ${streak.best === 1 ? 'day' : 'days'}` : undefined}
    >
      <div className="shell-streak-row">
        <div className="shell-streak-copy">
          <div className="shell-panel-head">
            <h2 className="shell-panel-title shell-kicker">Streak</h2>
          </div>
          <p className="shell-streak-line">
            <span className="shell-streak-value">{count !== null ? count : '—'}</span>
            <span className="shell-streak-unit">
              {count === null ? '—' : count === 1 ? 'day' : 'days'}
            </span>
          </p>
        </div>
        <span
          className="shell-streak-dot"
          data-active={streak && streak.current > 0 ? 'true' : 'false'}
          role="status"
          aria-label={streak && streak.current > 0 ? 'Streak active' : 'Streak at zero'}
        />
      </div>
    </section>
  );
}

/** Stitch's progress summary at the top of the left rail: day or week. */
function ProgressSummary({ ws }: { ws: Workspace }) {
  const { progress } = ws;
  const percentLabel = progress.percent === null ? '—' : `${progress.percent}%`;

  return (
    <section
      className="shell-panel shell-progress-card"
      aria-label={progress.scope === 'week' ? 'Weekly progress' : 'Daily progress'}
    >
      <div className="shell-progress-head">
        <span className="shell-progress-date">
          {progress.scope === 'week'
            ? 'Week progress'
            : ws.isToday
              ? "Today's progress"
              : 'Day progress'}
        </span>
        <span className="shell-progress-pct">{percentLabel}</span>
      </div>
      <p className="shell-progress-figures">
        <span className="shell-progress-value">{progress.worked}</span>
        <span className="shell-progress-total">/ {progress.planned}</span>
      </p>
      <p className="shell-progress-caption">worked / planned</p>
      <div
        className="shell-progress-track"
        role="progressbar"
        aria-label="Worked against planned"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.min(100, progress.percent ?? 0)}
        aria-valuetext={`${progress.worked} of ${progress.planned}`}
      >
        <span
          className="shell-progress-fill"
          style={{ transform: `scaleX(${progress.ratio})` }}
        />
      </div>
    </section>
  );
}

/** The left rail: progress, the mini-calendar, the habits and the streak. */
function LeftRail({ ws }: { ws: Workspace }) {
  return (
    <>
      <ProgressSummary ws={ws} />
      <RailMonth ws={ws} />
      {/* `H` and the toggle are the same fact: the panel is only in the tree
          while the workspace says it is open, so the key is not a promise the
          shell forgets to keep. */}
      <DisclosurePanel
        title="Habits"
        className="shell-panel shell-panel-habits"
        open={ws.habitsOpen}
        onToggle={() => (ws.habitsOpen ? ws.closeHabits() : ws.setHabitsOpen(true))}
        toggleRef={ws.habitsToggleRef}
        shortcut="h"
        controls="habits-panel"
        compact
      >
        <HabitsPanel
          payload={ws.habits}
          status={ws.habitsStatus}
          unsavedDays={ws.unsavedHabitDays}
          busy={ws.habitsWriting}
          onTick={ws.handleHabitTick}
          onCreate={ws.handleCreateHabit}
          onRetire={ws.handleRetireHabit}
          onRetry={ws.retryHabits}
          compact
          hideHeading
          hideOfflineMark
        />
      </DisclosurePanel>
      <RailStreak ws={ws} />
    </>
  );
}

/** The right rail: Focus Timer card, scrollable draggable Backlog, Activity log, and Nightride FM radio. */
function RightRail({
  ws,
  onDragPreview,
  onPickOnTimeline,
}: {
  ws: Workspace;
  onDragPreview: (preview: BacklogDragPreview | null) => void;
  onPickOnTimeline: (item: BacklogItem) => void;
}) {
  return (
    <>
      <RightRailFocusTimer ws={ws} />
      <BacklogPanel
        items={ws.backlog}
        status={ws.backlogStatus}
        now={ws.now}
        today={ws.displayedDay}
        open={true}
        compact
        hideOfflineMark
        dropActive={ws.backlogDropActive}
        onToggle={() => ws.setBacklogOpen((open) => !open)}
        onNote={ws.handleBacklogNote}
        onReschedule={ws.handleBacklogReschedule}
        onDrop={ws.handleBacklogDrop}
        onRetry={ws.retryBacklog}
        onDragPreview={onDragPreview}
        onPickOnTimeline={onPickOnTimeline}
        focusNoteId={ws.backlogFocusId}
        onNoteFocused={ws.clearBacklogFocus}
      />
      <div className="shell-right-bottom">
        <button
          type="button"
          ref={ws.logToggleRef}
          className="shell-log-link motion-press"
          aria-keyshortcuts="l"
          aria-expanded={ws.logOpen}
          aria-controls={ws.logOpen ? 'log-drawer' : undefined}
          aria-label={ws.logOpen ? 'Close the log' : 'Open the log'}
          title="Activity log (L)"
          onClick={() => (ws.logOpen ? ws.closeLog() : ws.setLogOpen(true))}
        >
          <Icon name="log" size={16} />
          <span>Activity log</span>
          <kbd className="shell-log-shortcut mono" aria-hidden="true">
            L
          </kbd>
        </button>
        <RadioPlayer />
      </div>
    </>
  );
}

interface RailDrawerProps {
  side: 'end' | 'bottom';
  /** The sheet's own name, also used for the close button's label. */
  title: string;
  /** The trigger's accessible name, which may be shorter than `title`. */
  triggerLabel: string;
  triggerTitle?: string;
  triggerText: ReactNode;
  triggerClassName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Keep the content in the tree while closed, so the radio keeps playing. */
  keepMounted?: boolean;
  children: ReactNode;
}

/**
 * A rail presented as a sheet. The drawer supplies the focus trap, the Escape
 * and backdrop dismissal and the return of focus to the trigger; this file
 * supplies the grip, the title and where the rail's surfaces go.
 */
function RailDrawer({
  side,
  title,
  triggerLabel,
  triggerTitle,
  triggerText,
  triggerClassName,
  open,
  onOpenChange,
  keepMounted = false,
  children,
}: RailDrawerProps) {
  return (
    <Drawer side={side} open={open} onOpenChange={onOpenChange}>
      <DrawerTrigger className={triggerClassName} aria-label={triggerLabel} title={triggerTitle}>
        {triggerText}
      </DrawerTrigger>
      <DrawerBackdrop className="shell-scrim" />
      <DrawerContent className="shell-sheet" keepMounted={keepMounted}>
        <div className="shell-sheet-grip" aria-hidden="true" />
        <div className="shell-sheet-head">
          <DrawerTitle className="shell-sheet-title">{title}</DrawerTitle>
          <DrawerClose
            className="shell-sheet-close"
            aria-label={`Close ${title}`}
          >
            <span aria-hidden="true">×</span>
          </DrawerClose>
        </div>
        <div className="shell-sheet-body">{children}</div>
      </DrawerContent>
    </Drawer>
  );
}

export function Shell() {
  const ws = useWorkspace();
  const viewport = useViewport();
  // The day's blocks, the moment, and the one open session: the alert engine
  // reads the same payload the day surface draws, so it never disagrees with
  // what is on screen.
  const pageAlerts = usePageAlerts({
    blocks: ws.visiblePlan?.blocks,
    dayStart: ws.visiblePlan?.dayStart ?? null,
    session: ws.visiblePlan?.openSession ?? null,
    sealed: ws.sealed,
  });
  // The manual is the landing page until the person skips or closes it once.
  const [manualOpen, setManualOpen] = useState(() => !hasSeenManual());
  const [manualReopened, setManualReopened] = useState(false);
  // Closing the manual returns focus to the button that opened it. Without
  // that, the `?` press leaves focus on a node the close just unmounted — and
  // the focus call has to wait a frame, because the shell is `inert` until
  // this render commits, and an inert subtree refuses focus.
  const manualButtonRef = useRef<HTMLButtonElement | null>(null);
  const [manualArriving, setManualArriving] = useState(false);
  const wasManualOpenRef = useRef(manualOpen);
  useEffect(() => {
    const wasOpen = wasManualOpenRef.current;
    wasManualOpenRef.current = manualOpen;
    if (wasOpen && !manualOpen) {
      setManualArriving(true);
      const timer = window.setTimeout(() => setManualArriving(false), 400);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [manualOpen]);
  const closeManual = () => {
    setManualOpen(false);
    requestAnimationFrame(() => manualButtonRef.current?.focus());
  };
  // The log rows stagger in only on the genuine first arrival: the first
  // opening in this page session flips this ref after that mount commits,
  // so its stagger still plays, and every re-open mounts the LogDrawer
  // without the stagger. LogDrawer itself clears it on a filter or day change.
  const logFirstArrivalRef = useRef(true);
  useEffect(() => {
    if (ws.logOpen) logFirstArrivalRef.current = false;
  }, [ws.logOpen]);
  const [rightRailOpen, setRightRailOpen] = useState(false);
  const [leftRailOpen, setLeftRailOpen] = useState(false);
  const [storageOpen, setStorageOpen] = useState(false);

  // The note and log drawers are fixed panels; the rail sheets are popovers
  // in the top layer. A drawer opened from inside a sheet therefore sits
  // under the sheet's backdrop: visible through it, but unreachable by
  // pointer or touch, and its trigger is inert to focus. Opening either
  // drawer closes the sheets, so the drawer is the topmost surface and
  // closing it returns focus through the drawer's own opener capture.
  useEffect(() => {
    if (ws.noteDay || ws.logOpen) {
      setRightRailOpen(false);
      setLeftRailOpen(false);
    }
  }, [ws.noteDay, ws.logOpen]);

  // Storage needs the shell for three things a surface inside a drawer cannot
  // do: a banner above the views, a line in the header, and a check on load.
  // Its log facts are only read once the drawer is open, so a new tab whose
  // owner never looks at Storage pays nothing for it.
  const storage = useStorage({ open: storageOpen, sealedToday: ws.sealed });

  // `?` is the manual; the workspace binds the rest of the global keys,
  // because they act on its state. The when guard keeps `?` out of fields
  // and from behind an open dialog, like every other global key.
  useShortcut(GLOBAL_SHORTCUT_KEYS.manual, () => {
    setManualReopened(true);
    setManualOpen(true);
  }, {
    when: () => pageShortcutsAllowed(),
    description: shortcutDescription('manual'),
  });

  const blurredPanelRef = useRef<'backlog' | 'habits' | null>(null);
  const [backlogDragPreview, setBacklogDragPreview] = useState<BacklogDragPreview | null>(null);
  const [placingBacklog, setPlacingBacklog] = useState<PlacingBacklogItem | null>(null);

  const handlePickOnTimeline = (item: BacklogItem) => {
    setRightRailOpen(false);
    ws.setView('day');
    setPlacingBacklog({
      id: item.id,
      title: item.title,
      durationMinutes: Math.max(15, item.endMin - item.startMin),
    });
  };

  // Escape, stage one: leave a plain field. Capture phase, so it runs
  // before any sheet, menu or drawer can claim the press; a field whose
  // own handler owns Escape (marked FIELD_ESCAPE_ATTR) keeps its step.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (target.closest('[' + FIELD_ESCAPE_ATTR + ']')) return;
      if (!isEditableTarget(target)) return;
      event.preventDefault();
      event.stopPropagation();
      const left = leaveEditableTarget(target);
      blurredPanelRef.current = left === 'backlog' || left === 'habits' ? left : null;
    };
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (blurredPanelRef.current === 'habits' && !target.closest(HABITS_DISCLOSURE_SELECTOR)) {
        blurredPanelRef.current = null;
      } else if (blurredPanelRef.current === 'backlog' && !target.closest(BACKLOG_PANEL_SELECTOR)) {
        blurredPanelRef.current = null;
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('focusin', onFocusIn, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('focusin', onFocusIn, true);
    };
  }, []);

  const wide = viewport === 'wide';
  const narrow = viewport === 'narrow';

  // Escape, stages two and three: close the open hand-rolled drawer or
  // desktop panel, then return to the Day. ui-sdk sheets and dialogs close
  // themselves and pause this page shortcut while open, so they are never
  // double-closed.
  useShortcut('escape', (event) => {
    if (
      placingBacklog !== null &&
      ws.noteDay === null &&
      !ws.logOpen &&
      !manualOpen
    ) {
      setPlacingBacklog(null);
      return;
    }
    const target = event.target instanceof HTMLElement ? event.target : null;
    executeShellEscape({
      target,
      narrow,
      manualOpen,
      noteOpen: ws.noteDay !== null,
      logOpen: ws.logOpen,
      habitsOpen: ws.habitsOpen,
      backlogOpen: ws.backlogOpen,
      blurredPanel: blurredPanelRef.current,
      view: ws.view,
      onBlurredPanel: (panel) => {
        blurredPanelRef.current = panel;
      },
      closeManual,
      closeNote: () => ws.setNoteDay(null),
      closeLog: ws.closeLog,
      closeHabits: ws.closeHabits,
      closeBacklog: () => ws.setBacklogOpen(false),
      returnToDay: () => ws.setView('day'),
    });
  }, { allowInInput: true, description: shortcutDescription('escape') });

  // `Export .ics` writes the view's own snapshot: the Day on the day surface,
  // the Week on the week board. Cadence has no snapshot, so it offers none
  // rather than exporting something the label did not name.
  const snapshotScope = ws.view === 'week' ? 'week' : ws.view === 'day' ? 'day' : null;
  const canExport =
    snapshotScope === 'week'
      ? ws.readWeek !== null
      : snapshotScope === 'day'
        ? ws.visiblePlan !== null
        : false;

  // The header's Today chip (ticket 52): return the day being viewed to
  // today, the week on show with it, and the rail mini-calendar to today's month.
  const backToToday = () => {
    ws.setSelectedDay(null);
    if (ws.view === 'week') ws.setWeekAnchor(ws.today);
    ws.setMonthAnchor(ws.today);
    if (ws.view === 'day') {
      requestAnimationFrame(() => ws.scrollToNow('smooth'));
    }
  };

  const exportSnapshot = () => {
    if (snapshotScope === 'week') {
      const week = ws.readWeek;
      if (!week) return;
      const snapshot = weekSnapshot(week, { sequence: nextSequence() });
      downloadSnapshot(snapshot.text, snapshot.filename);
      return;
    }
    if (snapshotScope === 'day') {
      const plan = ws.visiblePlan;
      if (!plan) return;
      const snapshot = daySnapshot(
        { day: plan.date, blocks: plan.blocks },
        { sequence: nextSequence() },
      );
      downloadSnapshot(snapshot.text, snapshot.filename);
    }
  };

  const mainContent = (
    <>
      <h1 className="visually-hidden">
        {VIEW_TITLE[ws.view]} — {headerDateLabel(ws.displayedDay)}
      </h1>
      {/* A backup that stopped happening outranks today's blocks: the
          banner is above the alerts for exactly that reason. */}
      <StorageBanners storage={storage} />
      {/* An alert is about the day's blocks, not about which view is
          open. It stays mounted above all three, so planning the week
          never swallows one. */}
      <AlertsBanner
        alert={pageAlerts.alert}
        pending={pageAlerts.pending}
        onDismiss={pageAlerts.dismiss}
      />
      <TabsPanel className="shell-view" value="day">
        <DaySurface
          ws={ws}
          onToday={backToToday}
          externalDropPreview={backlogDragPreview}
          placingItem={placingBacklog}
          onPlaceItem={async (startMin) => {
            if (!placingBacklog) return false;
            const result = await ws.handleBacklogReschedule(
              placingBacklog.id,
              ws.displayedDay,
              startMin,
            );
            if (result.ok) {
              setPlacingBacklog(null);
              return true;
            }
            return result.detail;
          }}
          onCancelPlace={() => setPlacingBacklog(null)}
        />
      </TabsPanel>
      <TabsPanel className="shell-view" value="week">
        <WeekBoard
          boardRef={ws.weekRef}
          week={ws.boardWeek}
          hasRead={ws.readWeek !== null}
          status={ws.weekStatus}
          today={ws.today}
          now={ws.now}
          ideas={ws.ideas}
          ideasStatus={ws.ideasStatus}
          backlog={ws.backlog}
          backlogStatus={ws.backlogStatus}
          onBackToDay={() => ws.setView('day')}
          onOpenDay={ws.openDay}
          onPrevWeek={() => ws.setWeekAnchor((anchor) => shiftWeek(anchor, -1))}
          onNextWeek={() => ws.setWeekAnchor((anchor) => shiftWeek(anchor, 1))}
          onThisWeek={() => ws.setWeekAnchor(ws.today)}
          onRetry={ws.retryWeek}
          onMoveBlock={ws.handleWeekMove}
          onCopyPlan={ws.handleWeekCopy}
          onRescheduleBacklog={ws.handleWeekReschedule}
          onRetryBacklog={ws.retryBacklog}
          onPickIdea={ws.handleWeekPickIdea}
        />
      </TabsPanel>
      <TabsPanel className="shell-view" value="cadence">
        {/* The archive reads the whole log, so it waits for the page to
            be open. Opening an entry's day puts its note beside it. */}
        <Cadence
          ideas={ws.ideas}
          ideasStatus={ws.ideasStatus}
          unsavedIds={ws.unsavedIdeaIds}
          active={ws.view === 'cadence'}
          revision={ws.logRevision}
          searchRef={ws.cadenceSearchRef}
          sectionRef={ws.cadenceRef}
          onOpenDay={ws.openNote}
          onCreateIdea={ws.handleCreateIdea}
          onRetryIdeas={ws.retryIdeas}
        />
      </TabsPanel>
    </>
  );

  return (
    <>
      {/* The manual is a dialog over the page, so the page behind it is inert:
          nothing under the overlay can be reached by Tab, a pointer or an
          accessibility tree reader while it is open. */}
      <div
        className="shell"
        data-viewport={viewport}
        data-view={ws.view}
        inert={manualOpen ? true : undefined}
        data-arriving={manualArriving ? 'true' : undefined}
      >
        <Tabs
          className="shell-frame"
          inert={ws.noteDay || ws.logOpen ? true : undefined}
          value={ws.view}
          onValueChange={(next) => {
            if (next !== null) ws.setView(next as ShellView);
          }}
        >
          <header className="shell-head">
            <div className="shell-head-date">
              <HeaderDate viewedDay={ws.displayedDay} today={ws.today} onToday={backToToday} />
            </div>

            <TabsList className="shell-tabs" aria-label="View" ref={ws.viewTabsRef}>
              {VIEWS.map((definition) => (
                <ViewTab key={definition.value} {...definition} />
              ))}
            </TabsList>

            <div className="shell-head-right">
              {(() => {
                const statuses = [ws.status, ws.monthStatus, ws.habitsStatus, ws.backlogStatus];
                const anyOffline = statuses.includes('offline');
                const anyBadAnswer = !anyOffline && statuses.includes('bad-answer');
                const anyNotCached =
                  !anyOffline && !anyBadAnswer && statuses.includes('not-cached');
                const hasAnyCache = Boolean(
                  ws.visiblePlan || ws.backlog || ws.habits || ws.readMonth,
                );
                const unifiedStatus = anyOffline
                  ? hasAnyCache
                    ? 'offline · cached'
                    : 'offline · read only'
                  : anyBadAnswer
                    ? 'sync issue'
                    : anyNotCached
                      ? 'not cached'
                      : null;
                if (!ws.sealed && !unifiedStatus) return null;
                return (
                  <div className="shell-marks">
                    {ws.sealed ? (
                      <p className="shell-mark" role="status">
                        <span className="shell-mark-dot" aria-hidden="true" />
                        sealed · read only
                      </p>
                    ) : null}
                    {unifiedStatus ? (
                      <p className="shell-mark" role="status">
                        <span className="shell-mark-dot" aria-hidden="true" />
                        <span>{unifiedStatus}</span>
                        {anyOffline || anyBadAnswer ? (
                          <button
                            type="button"
                            className="shell-mark-retry"
                            onClick={() => {
                              if (!(window as unknown as { __ppdWorker?: unknown }).__ppdWorker) {
                                window.location.reload();
                                return;
                              }
                              ws.retryDay();
                              ws.retryBacklog();
                              ws.retryHabits();
                              ws.retryIdeas();
                              ws.setMonthReload((count) => count + 1);
                            }}
                          >
                            Retry
                          </button>
                        ) : null}
                      </p>
                    ) : null}
                  </div>
                );
              })()}
              <div className="shell-head-controls">
                <AlertsControl
                  enabled={pageAlerts.enabled}
                  sound={pageAlerts.sound}
                  permission={pageAlerts.permission}
                  onEnabledChange={pageAlerts.setEnabled}
                  onSoundChange={pageAlerts.setSound}
                  onRequestNotifications={pageAlerts.requestNotifications}
                  onTestAlert={pageAlerts.sendTestAlert}
                />
                <ManualButton
                  buttonRef={manualButtonRef}
                  label="Guide"
                  onOpen={() => {
                    setManualReopened(true);
                    setManualOpen(true);
                  }}
                />
                <ConnectAgentDialog />
                <RailDrawer
                  side="end"
                  title="Storage"
                  triggerLabel={`Storage, last export ${storage.lastExportLabel}`}
                  triggerTitle={`Storage, last export ${storage.lastExportLabel}`}
                  triggerText={
                    <>
                      <Icon name="storage" size={16} />
                      <span className="shell-tool-label">Storage</span>
                    </>
                  }
                  triggerClassName="shell-tool shell-storage-trigger"
                  open={storageOpen}
                  onOpenChange={setStorageOpen}
                >
                  <StoragePanel storage={storage} />
                </RailDrawer>
                {snapshotScope !== null ? (
                  <button
                    type="button"
                    className="shell-tool shell-more-trigger motion-press"
                    onClick={exportSnapshot}
                    disabled={!canExport}
                    aria-label="Export calendar (.ics)"
                    title="One-way calendar snapshot (.ics) for Google, Apple, or Outlook Calendar"
                  >
                    <Icon name="download" size={16} />
                    <span className="shell-tool-label">Export .ics</span>
                  </button>
                ) : null}
              </div>
            </div>
          </header>

          {wide ? (
            <Resizable className="shell-body shell-body-resizable" autoSaveId="ppd.rails">
              <ResizablePanel
                id="left-rail"
                defaultSize="272px"
                minSize="220px"
                maxSize="380px"
                render={
                  <aside
                    className="shell-rail shell-rail-left"
                    aria-label="Progress, calendar, habits and streak"
                  />
                }
              >
                <LeftRail ws={ws} />
              </ResizablePanel>
              <ResizableHandle className="shell-rail-resizer" aria-label="Resize left rail" />
              <ResizablePanel id="main-workspace" minSize={35} render={<main className="shell-main" />}>
                {mainContent}
              </ResizablePanel>
              <ResizableHandle className="shell-rail-resizer" aria-label="Resize right rail" />
              <ResizablePanel
                id="right-rail"
                defaultSize="316px"
                minSize="260px"
                maxSize="440px"
                render={
                  <aside
                    className="shell-rail shell-rail-right"
                    aria-label="Backlog, radio, notes and log"
                  />
                }
              >
                <RightRail
                  ws={ws}
                  onDragPreview={setBacklogDragPreview}
                  onPickOnTimeline={handlePickOnTimeline}
                />
              </ResizablePanel>
            </Resizable>
          ) : (
            <div className="shell-body">
              {narrow ? null : (
                <aside
                  className="shell-rail shell-rail-left"
                  aria-label="Progress, calendar, habits and streak"
                >
                  <LeftRail ws={ws} />
                </aside>
              )}

              <main className="shell-main">{mainContent}</main>

              {viewport === 'medium' ? (
                <RailDrawer
                  side="end"
                  title="Backlog, activity log and radio"
                  triggerLabel="Open backlog, activity log and radio"
                  triggerText="Backlog · Log · Radio"
                  triggerClassName="shell-handle"
                  open={rightRailOpen}
                  onOpenChange={setRightRailOpen}
                  keepMounted
                >
                  <RightRail
                    ws={ws}
                    onDragPreview={setBacklogDragPreview}
                    onPickOnTimeline={handlePickOnTimeline}
                  />
                </RailDrawer>
              ) : null}
            </div>
          )}

          {narrow ? (
            <div className="shell-sheets">
              <RailDrawer
                side="bottom"
                title="Calendar, habits and streak"
                triggerLabel="Open the calendar, habits and streak"
                triggerText="Plan"
                triggerClassName="shell-sheet-trigger"
                open={leftRailOpen}
                onOpenChange={setLeftRailOpen}
              >
                <LeftRail ws={ws} />
              </RailDrawer>
              <RailDrawer
                side="bottom"
                title="Backlog, activity log and radio"
                triggerLabel="Open backlog, activity log and radio"
                triggerText="Panels"
                triggerClassName="shell-sheet-trigger"
                open={rightRailOpen}
                onOpenChange={setRightRailOpen}
                keepMounted
              >
                <RightRail
                  ws={ws}
                  onDragPreview={setBacklogDragPreview}
                  onPickOnTimeline={handlePickOnTimeline}
                />
              </RailDrawer>
            </div>
          ) : null}
        </Tabs>

        {ws.noteDay || ws.logOpen ? (
          <div
            className="shell-drawer-scrim"
            aria-hidden="true"
            onClick={() => {
              if (ws.logOpen) ws.closeLog();
              if (ws.noteDay) ws.setNoteDay(null);
            }}
          />
        ) : null}
        {ws.noteDay ? (
          <NoteDrawer
            key={ws.noteDay}
            day={ws.noteDay}
            revision={ws.logRevision}
            onClose={() => ws.setNoteDay(null)}
          />
        ) : null}
        {ws.logOpen ? (
          <LogDrawer
            key={ws.displayedDay}
            day={ws.displayedDay}
            onClose={ws.closeLog}
            firstArrival={logFirstArrivalRef.current}
          />
        ) : null}
        {ws.interrupt ? (
          <InterruptSheet
            prompt={ws.interrupt}
            busy={ws.interruptBusy}
            error={ws.interruptError}
            onResolve={ws.resolveInterruption}
            onCancel={ws.cancelInterruption}
          />
        ) : null}
      </div>

      {manualOpen ? (
        <Manual onDone={closeManual} reopened={manualReopened} />
      ) : null}
    </>
  );
}
