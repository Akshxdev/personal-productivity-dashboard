import { useState } from 'react';
import type { ReactNode } from 'react';
import {
  Drawer,
  DrawerBackdrop,
  DrawerClose,
  DrawerContent,
  DrawerTitle,
  DrawerTrigger,
} from '@ui-sdk/react/drawer';
import { useShortcut, useShortcutHint } from '@ui-sdk/react/shortcuts';
import { Tabs, TabsList, TabsPanel, TabsTab } from '@ui-sdk/react/tabs';
import { PanelSlot } from './PanelSlot';
import { useViewport } from './useViewport';
import '../ui/tokens.css';
import './Shell.css';

/**
 * The shell: the frame every surface lives in.
 *
 * Wide is three columns — the left rail (month, habits, backlog, streak), the
 * centre view, the right rail (notes, ideas, log). Medium keeps the left rail
 * and moves the right one into a drawer whose handle sits on the shell's right
 * edge. Narrow is one column, and both rails become bottom sheets with a
 * trigger each in a bar that stays at the bottom of the screen.
 *
 * The frame owns three facts and no data:
 *
 * - which view the centre shows: Day, Week or Month;
 * - which drawer or sheet is open;
 * - the keyboard: `d`, `w`, `m` reach the three views, `?` opens the manual,
 *   and Escape closes a drawer.
 *
 * The tab list is the UI SDK's: it gives the roving tab index, the arrow keys
 * and the ARIA wiring, so this file draws the tabs and does not reimplement
 * them. The drawers are the SDK's too: focus moves in and is trapped, Escape
 * and the backdrop dismiss, focus returns to the trigger. The manual is a
 * drawer rather than a special page so it is dismissed the same way as every
 * other sheet. Nothing here binds Escape by hand.
 *
 * Every slot is empty in this ticket on purpose. `PanelSlot` takes the loading
 * and ready states now so the surfaces can replace an empty line with a read
 * without touching the frame, and every slot is labelled either way.
 */

export type ShellView = 'day' | 'week' | 'month';

interface ViewDefinition {
  value: ShellView;
  label: string;
  /** The keys that reach this view, in the UI SDK's shortcut syntax. */
  keys: string;
}

const VIEWS: readonly ViewDefinition[] = [
  { value: 'day', label: 'Day', keys: 'd' },
  { value: 'week', label: 'Week', keys: 'w' },
  { value: 'month', label: 'Month', keys: 'm' },
];

/** The day key (`YYYY-MM-DD`) for a date, in the person's own timezone. */
function dayKey(date: Date): string {
  const month = `${date.getMonth() + 1}`.padStart(2, '0');
  const day = `${date.getDate()}`.padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

/** The header's date, in the person's own locale and timezone. */
function dayLabel(date: Date): string {
  return new Intl.DateTimeFormat(undefined, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  }).format(date);
}

function ViewTab({ value, label, keys }: ViewDefinition) {
  const hint = useShortcutHint(keys);

  return (
    <TabsTab
      className="shell-tab"
      value={value}
      aria-keyshortcuts={hint.ariaKeyshortcuts}
    >
      {label}
      <kbd className="shell-tab-key" aria-hidden="true">
        {hint.text}
      </kbd>
    </TabsTab>
  );
}

/**
 * The left rail's slots. The month grid, the habits and the backlog count are
 * surfaces of their own; this is their place, with the count and the streak
 * visible from the frame.
 */
function LeftRail() {
  return (
    <>
      <PanelSlot
        id="rail-month"
        title="Month"
        empty="No month is drawn yet. The grid arrives with the Month surface."
      />
      <PanelSlot
        id="rail-habits"
        title="Habits"
        empty="No habits yet. A habit is a standing commitment, ticked on a day."
      />
      <PanelSlot
        id="rail-backlog"
        title="Backlog"
        meta="0"
        empty="Nothing is waiting in the backlog."
      />
      <PanelSlot
        id="rail-streak"
        title="Streak"
        meta="0"
        empty="A clean day starts a run. An off day leaves it alone."
      />
    </>
  );
}

/**
 * The right rail's slots. Notes, ideas and the log are their own surfaces; the
 * frame holds one labelled place for each.
 */
function RightRail() {
  return (
    <>
      <PanelSlot
        id="rail-notes"
        title="Notes"
        empty="No note for today yet."
      />
      <PanelSlot id="rail-ideas" title="Ideas" empty="Nothing to pick from yet." />
      <PanelSlot
        id="rail-log"
        title="Log"
        empty="Nothing has happened yet today. The log records facts, not plans."
      />
    </>
  );
}

interface RailDrawerProps {
  side: 'end' | 'bottom';
  /** The sheet's own name, also used for the close button's label. */
  title: string;
  /** The trigger's accessible name, which may be shorter than `title`. */
  triggerLabel: string;
  triggerText: ReactNode;
  triggerClassName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}

/**
 * A rail presented as a sheet. The drawer supplies the focus trap, the Escape
 * and backdrop dismissal and the return of focus to the trigger; this file
 * supplies the grip, the title and where the rail's slots go.
 */
function RailDrawer({
  side,
  title,
  triggerLabel,
  triggerText,
  triggerClassName,
  open,
  onOpenChange,
  children,
}: RailDrawerProps) {
  return (
    <Drawer side={side} open={open} onOpenChange={onOpenChange}>
      <DrawerTrigger className={triggerClassName} aria-label={triggerLabel}>
        {triggerText}
      </DrawerTrigger>
      <DrawerBackdrop className="shell-scrim" />
      <DrawerContent className="shell-sheet">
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

interface ManualProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  side: 'end' | 'bottom';
}

/**
 * The `?` sheet. It holds the frame's keyboard map because that is what a
 * manual is for and because the keys are already live; the Manual surface's
 * own pages arrive in a later ticket.
 */
function Manual({ open, onOpenChange, side }: ManualProps) {
  const hint = useShortcutHint('?');

  return (
    <Drawer side={side} open={open} onOpenChange={onOpenChange}>
      <DrawerTrigger
        className="shell-manual"
        aria-label="Manual"
        aria-keyshortcuts={hint.ariaKeyshortcuts}
      >
        <span aria-hidden="true">?</span>
      </DrawerTrigger>
      <DrawerBackdrop className="shell-scrim" />
      <DrawerContent className="shell-sheet">
        <div className="shell-sheet-grip" aria-hidden="true" />
        <div className="shell-sheet-head">
          <DrawerTitle className="shell-sheet-title">Manual</DrawerTitle>
          <DrawerClose className="shell-sheet-close" aria-label="Close the manual">
            <span aria-hidden="true">×</span>
          </DrawerClose>
        </div>
        <div className="shell-sheet-body">
          <p className="shell-manual-lead">
            One person, one screen, opened many times a day. A plan for the day,
            a backlog of what slipped, notes and ideas, and a log of what
            actually happened.
          </p>
          <h3 className="shell-sheet-heading">Keys</h3>
          <dl className="shell-keys">
            <div className="shell-key">
              <dt>Day</dt>
              <dd>
                <kbd>d</kbd>
              </dd>
            </div>
            <div className="shell-key">
              <dt>Week</dt>
              <dd>
                <kbd>w</kbd>
              </dd>
            </div>
            <div className="shell-key">
              <dt>Month</dt>
              <dd>
                <kbd>m</kbd>
              </dd>
            </div>
            <div className="shell-key">
              <dt>Manual</dt>
              <dd>
                <kbd>?</kbd>
              </dd>
            </div>
            <div className="shell-key">
              <dt>Close a sheet</dt>
              <dd>
                <kbd>Esc</kbd>
              </dd>
            </div>
          </dl>
          <p className="shell-slot-note">
            The manual&rsquo;s own pages arrive with the Manual surface. This
            sheet holds its place, and the keys above already work.
          </p>
        </div>
      </DrawerContent>
    </Drawer>
  );
}

export function Shell() {
  const viewport = useViewport();
  const [view, setView] = useState<ShellView>('day');
  const [manualOpen, setManualOpen] = useState(false);
  const [rightRailOpen, setRightRailOpen] = useState(false);
  const [leftRailOpen, setLeftRailOpen] = useState(false);

  // The person's keys, not the components'. `useShortcut` leaves a text field
  // alone for plain letters, and a modal sheet pauses the page's shortcuts, so
  // typing in the manual never switches the view underneath it.
  useShortcut('d', () => setView('day'), { description: 'Open the Day' });
  useShortcut('w', () => setView('week'), { description: 'Open the Week' });
  useShortcut('m', () => setView('month'), { description: 'Open the Month' });
  useShortcut('?', () => setManualOpen(true), {
    description: 'Open the manual',
  });

  const today = new Date();
  const wide = viewport === 'wide';
  const narrow = viewport === 'narrow';

  return (
    <div className="shell" data-viewport={viewport} data-view={view}>
      <Tabs
        className="shell-frame"
        value={view}
        onValueChange={(next) => {
          if (next !== null) setView(next);
        }}
      >
        <header className="shell-head">
          <div className="shell-head-date">
            <time className="shell-date" dateTime={dayKey(today)}>
              {dayLabel(today)}
            </time>
            {/*
              The frame reads no projection yet, so both totals are zero and
              the day slot says it is empty. A later ticket feeds these from
              the day's plan and sessions; they are placeholders, not a claim.
            */}
            <div className="shell-stats">
              <span className="shell-stat">
                <span className="shell-stat-label">planned</span>
                <span className="shell-stat-value">0m</span>
              </span>
              <span className="shell-stat">
                <span className="shell-stat-label">worked</span>
                <span className="shell-stat-value">0m</span>
              </span>
            </div>
          </div>

          <div className="shell-head-actions">
            <TabsList className="shell-tabs" aria-label="View">
              {VIEWS.map((definition) => (
                <ViewTab key={definition.value} {...definition} />
              ))}
            </TabsList>
            <Manual
              open={manualOpen}
              onOpenChange={setManualOpen}
              side={narrow ? 'bottom' : 'end'}
            />
          </div>
        </header>

        <div className="shell-body">
          {narrow ? null : (
            <aside
              className="shell-rail shell-rail-left"
              aria-label="Month, habits, backlog and streak"
            >
              <LeftRail />
            </aside>
          )}

          <main className="shell-main">
            <TabsPanel className="shell-view" value="day">
              <PanelSlot
                id="view-day"
                title="Day timeline"
                className="shell-slot-fill"
                empty="Nothing is planned for today. The timeline runs 00:00 to 24:00 and is drawn here."
              />
            </TabsPanel>
            <TabsPanel className="shell-view" value="week">
              <PanelSlot
                id="view-week"
                title="Week"
                className="shell-slot-fill"
                empty="No plan for this week yet. Seven days, Monday to Sunday, are drawn here."
              />
            </TabsPanel>
            <TabsPanel className="shell-view" value="month">
              <PanelSlot
                id="view-month"
                title="Month"
                className="shell-slot-fill"
                empty="No month is drawn yet. The grid, with its cells opening their note, lands here."
              />
            </TabsPanel>
          </main>

          {wide ? (
            <aside
              className="shell-rail shell-rail-right"
              aria-label="Notes, ideas and log"
            >
              <RightRail />
            </aside>
          ) : null}

          {viewport === 'medium' ? (
            <RailDrawer
              side="end"
              title="Notes, ideas and log"
              triggerLabel="Open notes, ideas and log"
              triggerText="Notes · Ideas · Log"
              triggerClassName="shell-handle"
              open={rightRailOpen}
              onOpenChange={setRightRailOpen}
            >
              <RightRail />
            </RailDrawer>
          ) : null}
        </div>

        {narrow ? (
          <div className="shell-sheets">
            <RailDrawer
              side="bottom"
              title="Month, habits, backlog and streak"
              triggerLabel="Open the calendar, habits, backlog and streak"
              triggerText="Plan"
              triggerClassName="shell-sheet-trigger"
              open={leftRailOpen}
              onOpenChange={setLeftRailOpen}
            >
              <LeftRail />
            </RailDrawer>
            <RailDrawer
              side="bottom"
              title="Notes, ideas and log"
              triggerLabel="Open notes, ideas and log"
              triggerText="Panels"
              triggerClassName="shell-sheet-trigger"
              open={rightRailOpen}
              onOpenChange={setRightRailOpen}
            >
              <RightRail />
            </RailDrawer>
          </div>
        ) : null}
      </Tabs>
    </div>
  );
}
