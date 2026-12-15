import { useState, useRef, useEffect } from 'react';
import type { ReactNode } from 'react';
import {
  Drawer,
  DrawerBackdrop,
  DrawerClose,
  DrawerContent,
  DrawerTitle,
  DrawerTrigger,
} from '@ui-sdk/react/drawer';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@ui-sdk/react/menu';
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
import { DisclosurePanel } from './DisclosurePanel';
import { useViewport } from './useViewport';
import { STATUS_MARK } from './dayStatus';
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
import { BacklogPanel } from '../BacklogPanel';
import { RadioPlayer } from '../radio/RadioPlayer';
import { useStorage } from '../storage/useStorage';
import { StorageBanners, StoragePanel } from '../storage/StoragePanel';
import { NoteDrawer } from '../NoteDrawer';
import { Cadence } from '../Cadence';
import { LogDrawer } from '../LogDrawer';
import { InterruptSheet } from '../InterruptSheet';
import { fetchNote } from '../api';
import { plainNoteText } from '../cadence';
import { sortIdeas } from '../ideas';
import { shiftWeek } from '../week';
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
        Today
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

/** Top-of-timeline status strip and inline quick-start bar. */
function FocusTimerCard({ ws }: { ws: Workspace }) {
  return (
    <div
      className="shell-present shell-timeline-bar"
      data-slot="focus-timer"
    >
      <CurrentStrip
        state={ws.present.state}
        loading={ws.visiblePlan === null && ws.status === 'ok'}
        title={ws.stripTitle}
        windowLabel={ws.stripWindow}
        note={ws.stripNote}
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
        onTitleChange={(value) => {
          ws.setQuickTitle(value);
          if (ws.quickError) ws.setQuickError(null);
        }}
        onStart={ws.handleQuickStart}
      />
    </div>
  );
}

/** The centre's Day view: sleek top bar above the scrollable 24-hour timeline. */
function DaySurface({ ws }: { ws: Workspace }) {
  return (
    <div className="shell-day">
      <h2 className="visually-hidden">Day schedule</h2>
      <FocusTimerCard ws={ws} />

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
          createSignal={ws.addBlockSignal}
          onConsumeCreateSignal={ws.consumeAddBlockSignal}
        >
          {ws.isToday ? <NowLine minutes={ws.nowMinutes} /> : null}
        </DayGrid>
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
        <span className="shell-progress-date">{progress.label}</span>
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
        />
      </DisclosurePanel>
      <RailStreak ws={ws} />
    </>
  );
}

/** Bounded right-rail Day Note preview: click opens the day note drawer, `All` jumps to Cadence. */
function RailNotesCard({ ws }: { ws: Workspace }) {
  const [excerpt, setExcerpt] = useState<string>('');
  const [loadedDay, setLoadedDay] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchNote(ws.displayedDay)
      .then((note) => {
        if (cancelled) return;
        setExcerpt(plainNoteText(note.markdown));
        setLoadedDay(ws.displayedDay);
      })
      .catch(() => {
        if (cancelled) return;
        setExcerpt('');
        setLoadedDay(ws.displayedDay);
      });
    return () => {
      cancelled = true;
    };
  }, [ws.displayedDay, ws.logRevision]);

  const reading = loadedDay !== ws.displayedDay && excerpt.length === 0;
  const hasNote = excerpt.trim().length > 0;

  return (
    <section className="rail-card rail-notes-card" aria-label="Day notes preview">
      <header className="rail-card-head">
        <h2 className="rail-card-kicker">Notes</h2>
        <button
          type="button"
          className="rail-card-all motion-press"
          onClick={() => ws.setView('cadence')}
          aria-label="Open all notes in Cadence"
        >
          All →
        </button>
      </header>
      <button
        type="button"
        className="rail-note-preview motion-press"
        aria-keyshortcuts="/"
        aria-label={`Notes · Open the note for ${ws.displayedDay} (/)`}
        title="Open note (/)"
        onClick={() => ws.openNote(ws.displayedDay)}
      >
        <span className={hasNote ? 'rail-note-excerpt' : 'rail-note-excerpt rail-note-empty'}>
          {reading
            ? 'Loading note…'
            : hasNote
              ? excerpt
              : 'No note for this day yet. Click to write…'}
        </span>
      </button>
    </section>
  );
}

/** Bounded right-rail Ideas queue preview: max 2 single-line items, click opens Cadence. */
function RailIdeasCard({ ws }: { ws: Workspace }) {
  const sorted = ws.ideas ? sortIdeas(ws.ideas) : null;
  const preview = sorted ? sorted.slice(0, 2) : [];

  return (
    <section className="rail-card rail-ideas-card" aria-label="Ideas queue preview">
      <header className="rail-card-head">
        <h2 className="rail-card-kicker">Ideas</h2>
        <span className="rail-card-count mono">
          {sorted ? String(sorted.length) : '—'}
        </span>
        <button
          type="button"
          className="rail-card-all motion-press"
          onClick={() => ws.setView('cadence')}
          aria-label="Open all ideas in Cadence"
        >
          All →
        </button>
      </header>
      {sorted === null ? (
        <p className="rail-card-muted">
          {ws.ideasStatus === 'offline' ? 'Offline' : 'Reading ideas…'}
        </p>
      ) : preview.length === 0 ? (
        <button
          type="button"
          className="rail-idea-empty motion-press"
          onClick={() => ws.setView('cadence')}
        >
          No ideas queued yet. Capture in Cadence →
        </button>
      ) : (
        <ul className="rail-ideas-list">
          {preview.map((idea, index) => (
            <li key={idea.id}>
              <button
                type="button"
                className="rail-idea-row motion-press"
                onClick={() => ws.setView('cadence')}
              >
                <span className="rail-idea-q mono">Q{index + 1}</span>
                <span className="rail-idea-title">{idea.title}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** The right rail: standalone Backlog card, Notes & Ideas previews, and bottom Log + FluxFM radio. */
function RightRail({ ws }: { ws: Workspace }) {
  return (
    <>
      <BacklogPanel
        items={ws.backlog}
        status={ws.backlogStatus}
        now={ws.now}
        today={ws.displayedDay}
        open={true}
        compact
        dropActive={ws.backlogDropActive}
        onToggle={() => ws.setBacklogOpen((open) => !open)}
        onNote={ws.handleBacklogNote}
        onReschedule={ws.handleBacklogReschedule}
        onDrop={ws.handleBacklogDrop}
        onRetry={ws.retryBacklog}
        focusNoteId={ws.backlogFocusId}
        onNoteFocused={ws.clearBacklogFocus}
      />
      <RailNotesCard ws={ws} />
      <RailIdeasCard ws={ws} />
      <div className="shell-right-bottom">
        <button
          type="button"
          ref={ws.logToggleRef}
          className="shell-log-link motion-press"
          aria-keyshortcuts="l"
          aria-expanded={ws.logOpen}
          aria-controls={ws.logOpen ? 'log-drawer' : undefined}
          aria-label={ws.logOpen ? 'Close the log' : 'Open the log'}
          title="Log (L)"
          onClick={() => (ws.logOpen ? ws.closeLog() : ws.setLogOpen(true))}
        >
          <Icon name="log" size={16} />
          <span>Event log</span>
          <span className="shell-log-shortcut mono" aria-hidden="true">
            L
          </span>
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
        <DaySurface ws={ws} />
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
              {ws.sealed || ws.status !== 'ok' ? (
                <div className="shell-marks">
                  {ws.sealed ? (
                    <p className="shell-mark" role="status">
                      <span className="shell-mark-dot" aria-hidden="true" />
                      sealed · read only
                    </p>
                  ) : null}
                  {ws.status !== 'ok' ? (
                    <p className="shell-mark" role="status">
                      <span className="shell-mark-dot" aria-hidden="true" />
                      {STATUS_MARK[ws.status]}
                    </p>
                  ) : null}
                </div>
              ) : null}
              <div className="shell-head-controls">
                <button
                  type="button"
                  className="shell-add-block motion-press"
                  onClick={ws.requestAddBlock}
                  disabled={ws.sealed}
                  aria-label="Add block"
                  title={ws.sealed ? 'This day is sealed' : 'Add a block to the day on screen'}
                >
                  <span className="shell-add-block-plus" aria-hidden="true">
                    +
                  </span>
                  <span className="shell-add-block-word">Add block</span>
                </button>
                <span className="shell-head-divider" aria-hidden="true" />
                <AlertsControl
                  enabled={pageAlerts.enabled}
                  sound={pageAlerts.sound}
                  permission={pageAlerts.permission}
                  onEnabledChange={pageAlerts.setEnabled}
                  onSoundChange={pageAlerts.setSound}
                  onRequestNotifications={pageAlerts.requestNotifications}
                />
                <ManualButton
                  buttonRef={manualButtonRef}
                  onOpen={() => {
                    setManualReopened(true);
                    setManualOpen(true);
                  }}
                />
                <RailDrawer
                  side="end"
                  title="Storage"
                  triggerLabel={`Storage, last export ${storage.lastExportLabel}`}
                  triggerTitle={`Storage, last export ${storage.lastExportLabel}`}
                  triggerText={
                    <>
                      <Icon name="storage" size={16} />
                      <span className="visually-hidden">Storage</span>
                    </>
                  }
                  triggerClassName="shell-tool shell-icon-btn shell-storage-trigger"
                  open={storageOpen}
                  onOpenChange={setStorageOpen}
                >
                  <StoragePanel storage={storage} />
                </RailDrawer>
                {snapshotScope !== null ? (
                  <Menu
                    onAction={(value) => {
                      if (value === 'export') exportSnapshot();
                    }}
                  >
                    <MenuTrigger
                      className="shell-tool shell-icon-btn shell-more-trigger"
                      aria-label="More actions"
                      title="More actions"
                    >
                      <Icon name="more" size={16} />
                      <span className="visually-hidden">More actions</span>
                    </MenuTrigger>
                    <MenuContent className="shell-menu" align="end" aria-label="More actions">
                      <MenuItem value="export" disabled={!canExport}>
                        Export .ics (static snapshot)
                      </MenuItem>
                    </MenuContent>
                  </Menu>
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
                <RightRail ws={ws} />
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
                  title="Backlog, notes, ideas, log and radio"
                  triggerLabel="Open backlog, notes, ideas, log and radio"
                  triggerText="Backlog · Notes · Log"
                  triggerClassName="shell-handle"
                  open={rightRailOpen}
                  onOpenChange={setRightRailOpen}
                  keepMounted
                >
                  <RightRail ws={ws} />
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
                title="Backlog, notes, ideas, log and radio"
                triggerLabel="Open backlog, notes, ideas, log and radio"
                triggerText="Panels"
                triggerClassName="shell-sheet-trigger"
                open={rightRailOpen}
                onOpenChange={setRightRailOpen}
                keepMounted
              >
                <RightRail ws={ws} />
              </RailDrawer>
            </div>
          ) : null}
        </Tabs>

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
