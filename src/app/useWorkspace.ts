/**
 * The workspace: every fact and every write the shell's surfaces share.
 *
 * This is the controller the shell's surfaces share. It owns the day, the
 * week, the month, habits, the backlog, ideas, sessions and the drawers' open
 * state; the shell is the one layout over this object. Nothing here renders.
 */

import type { DayStatus } from './dayStatus';
import { createRemoteNotice } from './remoteNotice';
import type { IdeasStatus } from '../IdeasPanel';
import type { HabitsStatus } from '../HabitsPanel';
import type { BacklogFeedStatus } from '../BacklogPanel';
import type { SessionBusy } from '../CurrentStrip';
import type { WeekStatus } from '../WeekBoard';
import type { MonthStatus } from '../MonthBoard';
import { formatDayMinutes } from '../time';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DayRequestError,
  isRefused,
  copyDayPlan as copyDayPlanRequest,
  createBlock,
  duplicateBlock as duplicateBlockRequest,
  createHabit,
  createIdea,
  createNote,
  dropBacklogItem,
  fetchBacklog,
  fetchDay,
  fetchHabits,
  fetchIdeas,
  fetchMonth,
  fetchWeek,
  interruptBlock,
  moveBlockToDay as moveBlockToDayRequest,
  patchBlock,
  patchHabit as patchHabitRequest,
  patchIdea as patchIdeaRequest,
  pickIdea as pickIdeaRequest,
  removeBlock as removeBlockRequest,
  restoreBlock as restoreBlockRequest,
  reorderIdeas as reorderIdeasRequest,
  rescheduleBacklogItem,
  saveBacklogNote,
  setDayOff as setDayOffRequest,
  startSession,
  startUrgent,
  stopSession,
  sweepBacklog,
  tickHabit,
  type BacklogItem,
  type BlockPatch,
  type DayBlock,
  type DayPayload,
  type Idea,
  type IdeaPatch,
  type HabitsPayload,
  type IdeasPayload,
  type InterruptResolution,
  type InterruptionPrompt,
  type MonthPayload,
  type NoteItem,
  type QueuedStart,
  type UrgentResult,
  type WeekPayload,
} from '../api';
import {
  clearSnapshots,
  readBacklogSnapshot,
  readHabitsSnapshot,
  readIdeasSnapshot,
  readMonthSnapshot,
  readSnapshot,
  readWeekSnapshot,
  writeBacklogSnapshot,
  writeHabitsSnapshot,
  writeIdeasSnapshot,
  writeMonthSnapshot,
  writeSnapshot,
  writeWeekSnapshot,
  type HabitsSnapshot,
  type IdeasSnapshot,
  type Snapshot,
} from '../cache';
import { applyTick, replaceHabit, type HabitWriteResult } from '../habits';
import { newInterruptId } from '../interrupt';
import type { MinuteRange } from '../blocks';
import {
  pickSlotForToday,
  replaceIdea,
  sortIdeas,
  type IdeaListWriteResult,
  type IdeaWriteResult,
} from '../ideas';
import {
  backlogPayload,
  replaceBacklogItem,
  sortBacklog,
  type BacklogDropResult,
  type BacklogWriteResult,
} from '../backlog';
import { formatDuration } from '../coverage';
import {
  applyBlockMove,
  applyCopiedBlocks,
  dayMonthLabel,
  emptyWeek,
  mondayOf,
  weekRangeLabel,
  weekdayLabel,
  type WeekWriteResult,
} from '../week';
import {
  emptyMonth,
  monthKeyOf,
  readMonthFor,
  shiftMonthAnchor,
  withUnknownCells,
} from '../month';
import {
  elapsedSeconds,
  formatElapsed,
  mergeSessionWrite,
  resolveCurrentState,
} from '../sessions';
import { dayBounds, dayOf, minutesSinceDayStart } from '../../service/day.mjs';
import { focusForView } from './focus';
import { computeNowScrollTop } from './nowScroll';
import {
  GLOBAL_SHORTCUT_KEYS,
  pageShortcutsAllowed,
  shortcutDescription,
} from './keyboard';
import { useShortcut } from '@ui-sdk/react/shortcuts';
import {
  ideaPatchAfterWrite,
  keyedWriteQueue,
  showAfterWrite,
  withPendingPatches,
  type BlockActionResult,
} from './writes';

const WEEKDAY = new Intl.DateTimeFormat('en-GB', { weekday: 'long' });
const DAY_MONTH = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long' });


/** The service's own sentence when it gave one; a plain fallback otherwise. */
function failureDetail(error: unknown, fallback: string): string {
  if (error instanceof DayRequestError && error.detail) return error.detail;
  return fallback;
}

/**
 * What a refused block action says. A 4xx is the record refusing, in the
 * service's own words when it gave them; anything else is the service not
 * answering, and the two facts are told apart like everywhere else.
 */
function blockActionFailure(error: unknown, refused: string, offline: string): string {
  if (isRefused(error)) return failureDetail(error, refused);
  return offline;
}

/**
 * How a failed idea write is marked. A 4xx is a refusal; any other answer from
 * the service is a bad answer; only a failed fetch is offline.
 */
function ideaFailureStatus(error: unknown): 'rejected' | 'bad-answer' | 'offline' {
  if (isRefused(error)) return 'rejected';
  if (error instanceof DayRequestError) return 'bad-answer';
  return 'offline';
}

/**
 * What the strip says when queued work could not start as the session ended.
 * The service said why; the page repeats it rather than pretending the work
 * became current.
 */
function queuedNotStarted(start: QueuedStart): string {
  if (start.reason === 'day_sealed') return 'queued work not started · its day is sealed';
  if (start.reason === 'block_missing') return 'queued work not started · its block is gone';
  return 'queued work not started';
}

/** The result of toggling a day's explicit Off state. */
export type DayOffWriteResult =
  | { ok: true; movedToBacklog: number }
  | { ok: false; error: string | null; detail: string; blockCount: number | null };

/** The result of creating a note from the day notes sidebar. */
export type NoteCreateResult =
  | { ok: true; value: NoteItem }
  | { ok: false; detail: string };

/** A day with no blocks, for the first write before any read has answered. */
function emptyPlan(day: string): DayPayload {
  const { start, end } = dayBounds(day);
  return {
    date: day,
    dayStart: start.toISOString(),
    dayEnd: end.toISOString(),
    blocks: [],
    sessions: [],
    openSession: null,
    sealed: false,
    markedOff: false,
    stats: { plannedMinutes: 0, workedMinutes: 0 },
    generatedAt: new Date().toISOString(),
  };
}

function withBlocks(plan: DayPayload, blocks: DayBlock[]): DayPayload {
  const plannedMinutes = blocks.reduce(
    (total, block) =>
      total + (block.interrupted ? 0 : Math.max(0, block.endMin - block.startMin)),
    0,
  );
  return {
    ...plan,
    blocks,
    stats: { ...plan.stats, plannedMinutes },
    generatedAt: new Date().toISOString(),
  };
}

export function useWorkspace() {
  // Read both snapshots in the state initializers: they run during the first
  // render, so the grid and the ideas list are painted before the service has
  // answered. With the service down, this is the whole page.
  const [snapshot] = useState<Snapshot | null>(() => readSnapshot());
  const [ideasSnapshot] = useState<IdeasSnapshot | null>(() => readIdeasSnapshot());
  const [plan, setPlan] = useState<DayPayload | null>(null);
  const [status, setStatus] = useState<DayStatus>('ok');
  const [dayReload, setDayReload] = useState(0);
  // Blocks whose last write was refused. Each keeps the change on screen and
  // carries a mark until a later write for that block succeeds.
  const [unsavedIds, setUnsavedIds] = useState<ReadonlySet<string>>(() => new Set());
  // Blocks whose patch the service has not answered yet. The block is drawn
  // where the person put it, marked "saving"; the committed plan is untouched
  // until the answer arrives, so an uncommitted move is never cached as saved.
  const [pendingBlockPatches, setPendingBlockPatches] = useState<
    ReadonlyMap<string, BlockPatch>
  >(() => new Map());
  // The last block the service confirmed removed, kept so its removal can be
  // undone. One level only: a second removal replaces it, and changing the
  // day clears it, because the notice belongs to the day it happened on.
  const [lastRemoved, setLastRemoved] = useState<DayBlock | null>(null);
  const [ideas, setIdeas] = useState<Idea[] | null>(() =>
    ideasSnapshot ? sortIdeas(ideasSnapshot.payload.ideas) : null,
  );
  const [ideasStatus, setIdeasStatus] = useState<IdeasStatus>('loading');
  const [unsavedIdeaIds, setUnsavedIdeaIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [ideasReload, setIdeasReload] = useState(0);
  // Habits are standing like ideas, and the streak is a history, so the panel
  // has its own cached surface and its own read. The window follows the day on
  // screen; a cached window for another day is still shown, marked as old.
  const [habitsSnapshot] = useState<HabitsSnapshot | null>(() => readHabitsSnapshot());
  const [habits, setHabits] = useState<HabitsPayload | null>(() =>
    habitsSnapshot ? habitsSnapshot.payload : null,
  );
  const [habitsStatus, setHabitsStatus] = useState<HabitsStatus>('loading');
  // A tick or a habit write is on screen but unconfirmed. The cells wait for
  // the answer, so one press cannot become two contradictory facts.
  const [habitsWriting, setHabitsWriting] = useState(false);
  const [habitsOpen, setHabitsOpen] = useState(true);
  const [habitsReload, setHabitsReload] = useState(0);
  // Ticks on screen the service has not confirmed. The snapshot must not
  // remember them, and each carries a "not saved" mark until it does.
  const [unsavedHabitDays, setUnsavedHabitDays] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  // The backlog is standing and cached like the ideas list, so the collapsed
  // pill can state a real count with the service down. It is collapsed to a
  // count and the oldest age, and it stays that way until asked.
  const [backlogSnapshot] = useState(() => readBacklogSnapshot());
  const [backlog, setBacklog] = useState<BacklogItem[] | null>(() =>
    backlogSnapshot ? sortBacklog(backlogSnapshot.payload.items) : null,
  );
  const [backlogStatus, setBacklogStatus] = useState<BacklogFeedStatus>('loading');
  // The queue is flat and immediately scannable in the right rail. `B` and
  // the panel's own Hide button still collapse it when the person asks.
  const [backlogOpen, setBacklogOpen] = useState(true);
  const [backlogReload, setBacklogReload] = useState(0);
  // A block is over the backlog: the panel lights up so the target is a
  // visible fact before the pointer is released.
  const [backlogDropActive, setBacklogDropActive] = useState(false);
  // Writes on screen but not yet confirmed. The snapshot must not remember
  // them: a refused change would come back after a reload as if it were true.
  const [pendingIdeaWrites, setPendingIdeaWrites] = useState(0);
  const [now, setNow] = useState<Date>(() => new Date());
  const [sessionBusy, setSessionBusy] = useState<SessionBusy>(null);
  // The Off-day toggle is one write with one answer: while it is in flight the
  // pill waits, so a double click cannot send two marks.
  const [offBusy, setOffBusy] = useState(false);
  // The quick-start line: its text survives a refusal, so the person does not
  // retype what they were interrupted by. The sheet is the service's question,
  // never the page's guess.
  const [quickTitle, setQuickTitle] = useState('');
  const [quickBusy, setQuickBusy] = useState(false);
  const [quickError, setQuickError] = useState<string | null>(null);
  const [interrupt, setInterrupt] = useState<InterruptionPrompt | null>(null);
  const [interruptBusy, setInterruptBusy] = useState(false);
  const [interruptError, setInterruptError] = useState<string | null>(null);
  // The start the sheet is answering: the same title and idempotency key, so a
  // double submit is answered from the record rather than starting twice.
  const [pendingUrgent, setPendingUrgent] = useState<{
    title: string;
    interruptId: string;
    durationMinutes?: number;
  } | null>(null);
  // The queue item whose note the page should open after an interruption.
  const [backlogFocusId, setBacklogFocusId] = useState<string | null>(null);
  // One urgent start at a time, checked synchronously: two Enter presses in
  // the same tick must not send two requests before the busy state renders.
  const urgentInFlight = useRef(false);
  const quickInputRef = useRef<HTMLInputElement | null>(null);
  // The last start or stop that the service refused, cleared by the next one
  // that works. The strip says it once and keeps the state it had.
  const [sessionError, setSessionError] = useState<string | null>(null);
  // The date whose note is open in the drawer, or null when it is closed. The
  // month grid (ticket 09) opens a cell's note through `openNote(day)`, so the
  // drawer is not tied to the day on screen.
  const [noteDay, setNoteDay] = useState<string | null>(null);
  // The individual note open in the centered modal, with the day it belongs
  // to so the header can name it before the item read answers.
  const [noteModal, setNoteModal] = useState<{ id: string; day: string | null } | null>(
    null,
  );
  // The log is a disclosure, closed by default: the day is the work surface.
  const [logOpen, setLogOpen] = useState(false);
  // The week is a second view of the same facts, never a second store: it reads
  // seven day projections and draws them side by side. It reads only when the
  // tab is open, so the page's first paint never waits on seven days. The month
  // stays a rail calendar (the mini-calendar), always reading day projections.
  // Cadence is the archive view over the log and the ideas list; it reads the
  // log only while it is open.
  const [view, setView] = useState<'day' | 'week' | 'cadence'>('day');
  // A click on the header's `+ Add block` asks the Day grid to open a fresh
  // block draft. A counter, so asking twice in a row is two distinct signals.
  const [addBlockSignal, setAddBlockSignal] = useState(0);
  // The day the Day surface shows. It defaults to today, and a Month cell or
  // a week column heading sets it: opening either must open that day's
  // schedule, not just its note beside today's. `today` below stays the
  // real day, for the clock, the now line and every "this week" mark.
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [weekAnchor, setWeekAnchor] = useState<string>(() => dayOf(new Date()));
  const [weekSnapshot] = useState(() => readWeekSnapshot());
  const [week, setWeek] = useState<WeekPayload | null>(null);
  const [weekStatus, setWeekStatus] = useState<WeekStatus>('loading');
  // Seq of the write the week is showing but the worker has not confirmed
  // by re-read yet. `-1` means the columns on screen are confirmed. While a
  // write is unconfirmed the status is 'unconfirmed' and the optimistic
  // payload is neither shown as ok nor cached: only the `fetchWeek` answer
  // in the read effect — or a newer write's own re-read — clears it.
  const weekUnconfirmedSeq = useRef(-1);
  const [weekReload, setWeekReload] = useState(0);
  // Every week write bumps this. A week read that started before a write
  // answers with older state than the board holds, so its answer is dropped.
  const weekSeq = useRef(0);
  // The month is a read like the week: one month of day projections, cached as
  // a whole. A payload for another month is never drawn under this header.
  const [monthAnchor, setMonthAnchor] = useState<string>(() => dayOf(new Date()));
  const [monthSnapshot] = useState(() => readMonthSnapshot());
  const [month, setMonth] = useState<MonthPayload | null>(null);
  const [monthStatus, setMonthStatus] = useState<MonthStatus>('loading');
  const [monthReload, setMonthReload] = useState(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const weekRef = useRef<HTMLElement | null>(null);
  const monthRef = useRef<HTMLElement | null>(null);
  // The view that had focus before a switch, so the day returns to the tab that
  // asked for it rather than to the top of the document.
  const viewTabsRef = useRef<HTMLDivElement | null>(null);
  // Cadence's search box, registered by the archive itself. The `c` shortcut
  // focuses it once the archive is already open; arriving by the tab strip's
  // arrows must not, or roving tab focus is ripped out of the tablist on every
  // arrow key.
  const cadenceSearchRef = useRef<HTMLInputElement | null>(null);
  // The archive's own section, so a first arrival can land focus inside the
  // panel that just replaced the one that had it.
  const cadenceRef = useRef<HTMLElement | null>(null);
  const habitsToggleRef = useRef<HTMLButtonElement | null>(null);
  const logToggleRef = useRef<HTMLButtonElement | null>(null);
  // Whether a full list has ever been read. A write that succeeds before that
  // happens must not leave a one-item screen marked as the whole list.
  const ideasRead = useRef(false);
  // A full habits surface has been read: a tick that lands before one must not
  // cache a one-row grid as the whole history.
  const habitsRead = useRef(false);
  const habitsWrites = useRef(0);
  // The backlog's write sequence: every verb bumps it, and a sweep that started
  // before the bump answers with older state than the page holds. A monotonic
  // number, not an in-flight count: a count returns to zero and then a stale
  // answer cannot tell itself apart from a fresh one.
  const backlogRead = useRef(false);
  const backlogSeq = useRef(0);
  // One sequence per idea: two fast writes must not let the older answer win.
  const ideaWriteSeq = useRef(new Map<string, number>());
  // One sequence per block: two fast patches must not let the older answer
  // revert a newer committed edit.
  const blockWriteSeq = useRef(new Map<string, number>());
  // One queue per block: the second patch is not sent until the first settles,
  // so the record commits them in the order they were made.
  const blockWriteQueue = useRef(keyedWriteQueue<DayBlock | null>());
  // Once this render's day has been touched, a slow read must not overwrite it.
  const mutated = useRef(false);
  // Every local write bumps this counter. A read that started before a write
  // answers with older state than the page holds, so its answer is dropped.
  const writeSeq = useRef(0);
  // The reload in flight, so a newer one can abort it and the day can drop it.
  const reloadRef = useRef<AbortController | null>(null);
  // The view as of the last render, mirrored for the broadcast listener: it
  // must refresh the board that is open without re-subscribing (and losing a
  // pending timer) on every view change.
  const viewRef = useRef<'day' | 'week' | 'cadence'>('day');
  // Bumped whenever the record grows, by this tab or another one. Surfaces that
  // read the log (the archive, an open note) follow it instead of polling.
  const [logRevision, setLogRevision] = useState(0);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  /**
   * Bring the current-time line about a third of the way down the Day
   * timeline. `behavior` is `'auto'` for initial positioning (no motion on
   * load) and `'smooth'` for a person-initiated jump (Today / Jump to now).
   * Reduced motion always resolves to an instant jump.
   */
  const scrollToNow = useCallback((behavior: 'auto' | 'smooth' = 'auto') => {
    const container = scrollRef.current;
    if (!container) return;
    const line = container.querySelector<HTMLElement>('.now-line');
    if (!line) return;

    const gridTop = parseFloat(getComputedStyle(container).paddingTop) || 0;
    const lineTop =
      line.getBoundingClientRect().top -
      container.getBoundingClientRect().top +
      container.scrollTop;
    const target = computeNowScrollTop({
      gridTop,
      lineTop,
      clientHeight: container.clientHeight,
      scrollHeight: container.scrollHeight,
    });
    const reducedMotion =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const resolved: 'auto' | 'smooth' = behavior === 'smooth' && !reducedMotion ? 'smooth' : 'auto';
    if (resolved === 'auto' || typeof container.scrollTo !== 'function') {
      container.scrollTop = target;
      return;
    }
    container.scrollTo({ top: target, behavior: resolved });
  }, []);

  const today = dayOf(now);
  // What the Day surface draws and writes to. Today unless a Month cell (or a
  // future control) chose another day; the selection is a day key, never a
  // second cache of the plan itself.
  const displayedDay = selectedDay ?? today;
  // The real current week: the Monday of today, whoever the Week tab is
  // showing. Month marks "this week" from this, never from the navigated week.
  const currentWeekStart = mondayOf(today);

  // The selected week is always Monday to Sunday, and every column is a day key
  // from the same midnight rule as the day view. At midnight the day rolls,
  // so the board follows it back to the current week.
  const weekStartKey = mondayOf(weekAnchor);
  const cachedWeek =
    weekSnapshot && weekSnapshot.payload.start === weekStartKey
      ? weekSnapshot.payload
      : null;
  const readWeek = week && week.start === weekStartKey ? week : cachedWeek;
  // Before any read the board still draws seven empty columns, but it says the
  // week was not read instead of claiming a week with nothing planned.
  const boardWeek = readWeek ?? emptyWeek(weekStartKey);

  // The month grid follows the day on screen the same way, and every cell is a
  // day key from the same midnight rule.
  const monthKey = monthKeyOf(monthAnchor);
  const cachedMonth =
    monthSnapshot && monthSnapshot.payload.month === monthKey
      ? monthSnapshot.payload
      : null;
  // Only a payload for the anchor month may be drawn: `readMonthFor` drops a
  // live or cached read for another month, so a failed or in-flight read
  // shows this month unknown (`emptyMonth`) rather than the last month.
  const readMonth = readMonthFor(monthKey, month, cachedMonth);
  // A cached or live read fills the cells it knows; the rest stay unknown, so
  // a month the service answered for only in part never claims the rest was
  // quiet. With nothing read at all, every cell is unknown.
  const boardMonth = readMonth
    ? withUnknownCells(readMonth)
    : emptyMonth(monthKey);

  // The week and month anchors follow the real day: at midnight the boards
  // return to the current week and month, whatever was being looked at.
  useEffect(() => {
    setWeekAnchor(today);
    setMonthAnchor(today);
  }, [today]);

  // Switching views is a change the person made, so focus follows it: the
  // board's own element when the week opens, the archive's section when it
  // opens, and a tab when the day comes back. `w`, `c` and the header tabs
  // share this path. The refs are attached in
  // `Shell.tsx`; `focusForView` owns the decision, including the fallback for
  // a view that is not mounted.
  // Focus follows a deliberate view change, never a re-render. If the keyboard
  // is already inside the tab list, the tab button keeps focus: moving it to
  // the panel would be a jump the user did not ask for. Comparing the previous
  // view also survives StrictMode's double effect, which a firstRender flag
  // does not.
  useEffect(() => {
    viewRef.current = view;
  }, [view]);

  const previousView = useRef(view);
  useEffect(() => {
    if (previousView.current === view) return;
    previousView.current = view;
    const active = document.activeElement;
    if (active && viewTabsRef.current?.contains(active)) return;
    focusForView(view, {
      day: viewTabsRef.current?.querySelector<HTMLElement>('button') ?? null,
      week: weekRef.current,
      month: monthRef.current,
      cadence: cadenceRef.current,
    });
  }, [view]);

  const openNote = useCallback((day: string) => {
    setNoteDay(day);
  }, []);

  const openNoteModal = useCallback((id: string, day?: string) => {
    setNoteModal({ id, day: day ?? null });
  }, []);

  const closeNoteModal = useCallback(() => {
    setNoteModal(null);
  }, []);

  const bumpRevision = useCallback(() => {
    setLogRevision((revision) => revision + 1);
  }, []);

  const openNewNote = useCallback(async (day: string): Promise<NoteCreateResult> => {
    try {
      const created = await createNote({ day, title: '', markdown: '' });
      setLogRevision((revision) => revision + 1);
      setNoteModal({ id: created.id, day });
      return { ok: true, value: created };
    } catch (error) {
      return {
        ok: false,
        detail: isRefused(error)
          ? failureDetail(error, 'The note could not be created.')
          : 'The service did not answer. The note was not created.',
      };
    }
  }, []);

  // The header's primary action: land on the Day (if the Week or Cadence is
  // open) and ask the grid to start a new block on the displayed day.
  const requestAddBlock = useCallback(() => {
    setView('day');
    setAddBlockSignal((count) => count + 1);
  }, []);

  const consumeAddBlockSignal = useCallback(() => {
    setAddBlockSignal(0);
  }, []);

  // Selecting a day in the calendar or week opens that day on the Day surface
  // without popping open a side note drawer (Notes live in Cadence).
  const openDay = useCallback((day: string) => {
    setSelectedDay(day);
    setView('day');
  }, []);

  // Closing the habits rail by the key, the button or the header puts focus
  // back on the control that opened it, the same way the log does.
  const closeHabits = useCallback(() => {
    setHabitsOpen(false);
    habitsToggleRef.current?.focus();
  }, []);

  // Closing the log puts focus back on the button that opened it, whether the
  // close came from the button, the x, or Escape.
  const closeLog = useCallback(() => {
    setLogOpen(false);
    requestAnimationFrame(() => logToggleRef.current?.focus());
  }, []);

  // Quantized to 30 seconds: the line moves every half minute, not every tick.
  // The strip and the now line belong to today; on any other day there is no
  // "current minute", so both rest instead of naming a block by today's clock.
  const isToday = displayedDay === today;
  const nowMinutes = isToday ? Math.floor(minutesSinceDayStart(now) * 2) / 2 : null;

  // The day is 1296px tall, so the present moment is usually below the fold.
  // Bring it about a third of the way down on mount/refresh, then once more on
  // the next frame in case async panel sizing or banners moved the grid after
  // first paint. A manual gesture (or a script moving the scroll port) cancels
  // that follow-up so the page never fights a person reading the morning.
  useEffect(() => {
    if (view !== 'day' || !isToday) return;
    const container = scrollRef.current;
    if (!container) return;

    let cancelled = false;
    let expectedTop: number | null = null;
    const cancel = () => {
      cancelled = true;
    };
    const manualEvents = ['pointerdown', 'wheel', 'touchstart'] as const;
    for (const type of manualEvents) {
      container.addEventListener(type, cancel, { passive: true });
    }
    const onScroll = () => {
      if (expectedTop === null) return;
      if (Math.abs(container.scrollTop - expectedTop) > 1) cancelled = true;
    };
    container.addEventListener('scroll', onScroll, { passive: true });

    scrollToNow('auto');
    expectedTop = container.scrollTop;

    const frame = requestAnimationFrame(() => {
      if (cancelled) return;
      scrollToNow('auto');
      expectedTop = container.scrollTop;
    });

    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      for (const type of manualEvents) {
        container.removeEventListener(type, cancel);
      }
      container.removeEventListener('scroll', onScroll);
    };
    // Mount/refresh positioning only: later view returns are handled below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollToNow]);

  // Switching back to the Day on today (tab, shortcut, or a day cell) should
  // land on the present moment when the timeline was still at its top. An
  // explicit Today click scrolls smoothly through `backToToday` instead.
  const scrollDayActive = view === 'day' && isToday;
  const previousScrollDayActive = useRef(scrollDayActive);
  useEffect(() => {
    const wasActive = previousScrollDayActive.current;
    previousScrollDayActive.current = scrollDayActive;
    if (!scrollDayActive || wasActive) return;
    const container = scrollRef.current;
    if (container && container.scrollTop === 0) scrollToNow('auto');
  }, [scrollDayActive, scrollToNow]);

  // A snapshot from a previous day must never render under today's header.
  const cachedPlan =
    snapshot && snapshot.payload.date === displayedDay ? snapshot.payload : null;
  const visiblePlan = plan && plan.date === displayedDay ? plan : cachedPlan;

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    mutated.current = false;

    fetchDay(displayedDay, {
      signal: controller.signal,
    })
      .then((payload) => {
        if (!active) return;
        // A write landed while the read was in flight; its result is newer.
        if (mutated.current) return;
        setPlan(payload);
        setStatus('ok');
      })
      .catch(() => {
        if (!active) return;
        // Keep the cached view. The grid stays; only the header gains a mark.
        setStatus('offline');
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [displayedDay, dayReload]);

  // Persist every confirmed plan (read or write) so the next cold start paints
  // the real blocks. An offline plan holds optimistic rows; never store those.
  useEffect(() => {
    if (!plan || plan.date !== displayedDay) return;
    if (status === 'offline' || status === 'rejected') return;
    if (unsavedIds.size > 0) return;

    if (writeSnapshot(plan)) {
      if (status === 'not-saved') setStatus('ok');
    } else if (status !== 'not-saved') {
      setStatus('not-saved');
    }
  }, [displayedDay, plan, status, unsavedIds]);

  // The habits read follows the day on screen, because its window ends there.
  // It is cached like the ideas list, so a cold start with the service down
  // still paints the grid, the ticks and the streak it last confirmed.
  useEffect(() => {
    let active = true;
    const controller = new AbortController();

    fetchHabits(displayedDay, {
      signal: controller.signal,
    })
      .then((payload) => {
        if (!active) return;
        // A tick landed while the read was in flight; its answer is newer.
        if (habitsWrites.current > 0) return;
        habitsRead.current = true;
        setHabits(payload);
        setHabitsStatus('ok');
      })
      .catch((error) => {
        if (!active) return;
        setHabitsStatus(error instanceof DayRequestError ? 'bad-answer' : 'offline');
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [displayedDay, habitsReload]);

  // Persist the confirmed surface, ticks and streak together. A tick still in
  // flight is not cached: it might be refused.
  useEffect(() => {
    if (!habits || !habitsRead.current) return;
    if (habitsStatus !== 'ok' || unsavedHabitDays.size > 0) return;
    if (!writeHabitsSnapshot(habits)) setHabitsStatus('not-cached');
  }, [habits, habitsStatus, unsavedHabitDays]);

  // The ideas list is not tied to a day. It reads once on mount, and again
  // only when the person asks, so an idle page does not poll.
  useEffect(() => {
    let active = true;
    const controller = new AbortController();

    fetchIdeas({ signal: controller.signal })
      .then((payload) => {
        if (!active) return;
        ideasRead.current = true;
        setIdeas(sortIdeas(payload.ideas));
        setIdeasStatus('ok');
      })
      .catch((error) => {
        if (!active) return;
        // The service answering with something unreadable is not the service
        // being away. The cached list, if there is one, stays on screen.
        setIdeasStatus(error instanceof DayRequestError ? 'bad-answer' : 'offline');
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [ideasReload]);

  // Persist the confirmed list so the next cold start paints it with the
  // service down. Optimistic and failed writes are never stored.
  useEffect(() => {
    // A full read is the only list worth caching. A write that landed before
    // one would persist a one-item screen as the whole list.
    if (!ideas || !ideasRead.current) return;
    if (ideasStatus !== 'ok' || pendingIdeaWrites > 0) return;

    const payload: IdeasPayload = { ideas, generatedAt: new Date().toISOString() };
    if (!writeIdeasSnapshot(payload)) setIdeasStatus('not-cached');
  }, [ideas, ideasStatus, pendingIdeaWrites]);

  // The sweep is also the read: entering missed blocks is a fact, and the
  // answer is the queue the panel draws. It runs once per displayed day (and
  // again when someone asks), so an idle page does not poll. Running it
  // twice enters nothing new.
  useEffect(() => {
    // The sweep enters blocks whose window already ended unstarted. Only
    // today has a window that can have ended; sweeping a chosen past or
    // future day would re-derive the backlog from a day nobody is living.
    if (!isToday) return;
    let active = true;
    const controller = new AbortController();
    const seq = backlogSeq.current;

    sweepBacklog(displayedDay, {
      signal: controller.signal,
    })
      .then((payload) => {
        if (!active) return;
        // A verb landed while the sweep was in flight; its answer is newer.
        if (seq !== backlogSeq.current) return;
        backlogRead.current = true;
        setBacklog(sortBacklog(payload.items));
        setBacklogStatus('ok');
      })
      .catch((error) => {
        if (!active) return;
        setBacklogStatus(error instanceof DayRequestError ? 'bad-answer' : 'offline');
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [backlogReload, displayedDay, isToday]);

  // Persist the queue for the next cold start, service down or not. Only a
  // confirmed read or write is stored; a refusal never is.
  useEffect(() => {
    if (!backlog || !backlogRead.current) return;
    if (backlogStatus !== 'ok') return;
    if (!writeBacklogSnapshot(backlogPayload(backlog, new Date()))) {
      setBacklogStatus('not-cached');
    }
  }, [backlog, backlogStatus]);

  // The week reads when its tab is open, and again when the week changes. One
  // read for seven days: the columns are day projections, so nothing here
  // polls and nothing is stored as a total.
  useEffect(() => {
    if (view !== 'week') return;
    let active = true;
    const controller = new AbortController();
    const seq = weekSeq.current;
    setWeekStatus('loading');

    fetchWeek(weekStartKey, {
      signal: controller.signal,
    })
      .then((payload) => {
        if (!active) return;
        // A write landed while the read was in flight; its result is newer.
        if (seq !== weekSeq.current) return;
        // The re-read is the confirmation the write was waiting for. Clearing
        // the pending seq here — and only here — is what lets the week be
        // shown as ok and cached.
        weekUnconfirmedSeq.current = -1;
        setWeek(payload);
        setWeekStatus('ok');
      })
      .catch((error) => {
        if (!active) return;
        // The cached week stays on screen; only the board's mark changes.
        setWeekStatus(error instanceof DayRequestError ? 'bad-answer' : 'offline');
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [view, weekStartKey, weekReload]);

  // The week is cached as a whole, so the next open draws it with the service
  // down. A week for another range is never written under this one's key, and
  // an unconfirmed week is never written at all: its columns are a local
  // guess until the re-read answers.
  useEffect(() => {
    if (!week || week.start !== weekStartKey) return;
    if (weekStatus !== 'ok' || weekUnconfirmedSeq.current !== -1) return;
    if (!writeWeekSnapshot(week)) setWeekStatus('not-cached');
  }, [week, weekStartKey, weekStatus]);

  // The month reads once per month for the rail mini-calendar, and again
  // whenever the view changes: the grid is read-only, so a write can only have
  // happened in the day or the week that was open before it. Without this a
  // plan made minutes ago would be missing from the calendar when it changes.
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setMonthStatus('loading');

    fetchMonth(monthKey, {
      signal: controller.signal,
    })
      .then((payload) => {
        if (!active) return;
        setMonth(payload);
        setMonthStatus('ok');
      })
      .catch((error) => {
        if (!active) return;
        setMonthStatus(error instanceof DayRequestError ? 'bad-answer' : 'offline');
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [monthKey, monthReload, view]);

  // A month is cached whole, keyed by its own month, so a cold start draws it.
  useEffect(() => {
    if (!month || month.month !== monthKey) return;
    if (monthStatus !== 'ok') return;
    if (!writeMonthSnapshot(month)) setMonthStatus('not-cached');
  }, [month, monthKey, monthStatus]);

  // Previous, Next and This month move the anchor — a day key, so the press
  // goes through `shiftMonthAnchor`, which normalizes it to its month key
  // first. The board then draws the anchor month at once: the new month's
  // cells are unknown until its read answers, and a failed read is marked
  // offline by the board, never replaced with another month's facts.
  const prevMonth = useCallback(() => {
    setMonthAnchor((anchor) => shiftMonthAnchor(anchor, -1));
  }, []);
  const nextMonth = useCallback(() => {
    setMonthAnchor((anchor) => shiftMonthAnchor(anchor, 1));
  }, []);
  const thisMonth = useCallback(() => {
    setMonthAnchor(today);
  }, [today]);

  const updateBlocks = useCallback(
    (update: (blocks: DayBlock[]) => DayBlock[]) => {
      setPlan((previous) => {
        const base =
          previous && previous.date === displayedDay
            ? previous
            : (cachedPlan ?? emptyPlan(displayedDay));
        return withBlocks(base, update([...base.blocks]));
      });
    },
    [cachedPlan, displayedDay],
  );

  // A refusal means the service knows something this page does not, such as a
  // session running on another day. Ask again instead of guessing, but never
  // let that answer land on top of a newer write: it was read before it.
  const reload = useCallback(() => {
    reloadRef.current?.abort();
    const controller = new AbortController();
    reloadRef.current = controller;
    const seq = writeSeq.current;

    fetchDay(displayedDay, { signal: controller.signal })
      .then((payload) => {
        if (seq !== writeSeq.current) return;
        setPlan(payload);
        setStatus('ok');
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setStatus('offline');
      })
      .finally(() => {
        if (reloadRef.current === controller) reloadRef.current = null;
      });
  }, [displayedDay]);

  // The header's Retry re-reads the day through its own effect, just as it
  // re-reads the other standing surfaces. A rejected reload is not a retry.
  const retryDay = useCallback(() => {
    setDayReload((count) => count + 1);
  }, []);

  // A reload must not outlive the day it was asking about, or the page.
  useEffect(() => {
    return () => {
      reloadRef.current?.abort();
      reloadRef.current = null;
    };
  }, [displayedDay]);

  // Every commit this tab makes is also pushed to the page, after the worker
  // has applied it. The log grew; whoever reads it (the archive, an open note)
  // re-reads.
  useEffect(() => {
    const worker = window.__ppdWorker as
      | (NonNullable<typeof window.__ppdWorker> & {
          removeEventListener?: (
            type: 'message',
            listener: (event: MessageEvent) => void,
          ) => void;
        })
      | undefined;
    if (!worker) return;

    const onMessage = (event: MessageEvent): void => {
      const message = event.data as { type?: unknown; lastSeq?: unknown } | null;
      if (message?.type !== 'events-appended' || typeof message.lastSeq !== 'number') return;
      setLogRevision((revision) => revision + 1);
    };
    worker.addEventListener('message', onMessage);
    return () => worker.removeEventListener?.('message', onMessage);
  }, []);

  // The other half of a multi-tab page: another tab's committed write reaches
  // the journal and the `ppd` channel, but this tab's view has not replayed it
  // and its reads do not catch up on their own. Refresh every surface once for
  // a burst of notices: the day, the week's unconfirmed copy, the month rail and
  // the backlog (the queue is a projection of the same log).
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    let channel: BroadcastChannel;
    try {
      channel = new BroadcastChannel('ppd');
    } catch {
      return;
    }

    const notice = createRemoteNotice({
      refreshLog: () => setLogRevision((revision) => revision + 1),
      reloadDay: reload,
      refreshWeek: () => {
        // Mark the week unconfirmed until that re-read answers, so a local
        // guess is never shown or cached as the service's answer.
        weekSeq.current += 1;
        weekUnconfirmedSeq.current = weekSeq.current;
        setWeekStatus('unconfirmed');
        setWeekReload((count) => count + 1);
      },
      refreshMonth: () => setMonthReload((count) => count + 1),
      refreshBacklog: () => setBacklogReload((count) => count + 1),
      // The standing rails project the same log, so they refresh on the same
      // notice: habits (a tick elsewhere) and ideas (an edit or a pick
      // elsewhere). Without these, another tab's tick or idea edit stayed
      // stale here, and a write made from the stale copy could overwrite it.
      refreshHabits: () => setHabitsReload((count) => count + 1),
      refreshIdeas: () => setIdeasReload((count) => count + 1),
    });

    const onMessage = (event: MessageEvent): void => {
      const message = event.data as { type?: unknown; lastSeq?: unknown } | null;
      if (message?.type !== 'events-appended' || typeof message.lastSeq !== 'number') return;
      notice.notice(message.lastSeq);
    };

    // A wipe or an import in another tab does not replay a tail: those swap
    // or erase the whole record, so this tab's view and its cached snapshots
    // describe a log that no longer exists. The engine posts them on the
    // `ppd` channel at commit time — before the importing tab's main thread
    // replies, and even if that tab then closes — so handling them here is
    // what keeps a closed-tab race from stranding this tab on the old
    // record. Reload the page itself, snapshots cleared first, exactly as
    // the importing tab reloads; a day re-read would draw the old grid.
    const onReplaced = (event: MessageEvent): void => {
      const message = event.data as { type?: unknown } | null;
      if (message?.type !== 'wiped' && message?.type !== 'replaced') return;
      clearSnapshots();
      globalThis.location?.reload();
    };

    channel.addEventListener('message', onMessage);
    channel.addEventListener('message', onReplaced);
    return () => {
      channel.removeEventListener('message', onMessage);
      channel.removeEventListener('message', onReplaced);
      channel.close();
      notice.dispose();
    };
  }, [reload]);

  const runSessionWrite = useCallback(
    (action: 'start' | 'stop', blockId: string) => {
      setSessionBusy(action);
      setSessionError(null);
      mutated.current = true;
      writeSeq.current += 1;

      const write = action === 'start' ? startSession(blockId) : stopSession(blockId);
      return write
        .then((payload) => {
          // A stop answers for the day the session began, which may not be the
          // day on screen. Adopting that payload would replace today's grid with
          // yesterday's; merge the one fact that crosses days instead.
          setPlan((previous) => {
            const base =
              previous && previous.date === displayedDay
                ? previous
                : (cachedPlan ?? emptyPlan(displayedDay));
            return mergeSessionWrite(base, payload);
          });
          setStatus('ok');
          // A stop may also start the urgent work that was waiting. When it
          // could not, the strip says so instead of leaving it implicit.
          const queuedStart = payload.queuedStart;
          setSessionError(
            queuedStart && !queuedStart.started ? queuedNotStarted(queuedStart) : null,
          );
          setMonthReload((count) => count + 1);
          return true;
        })
        .catch((error) => {
          setStatus(isRefused(error) ? 'rejected' : 'offline');
          // The service says why: a session already running, nothing to stop.
          const detail =
            error instanceof DayRequestError && error.detail ? ` · ${error.detail}` : '';
          setSessionError(`${action === 'start' ? 'not started' : 'not stopped'}${detail}`);
          if (isRefused(error)) reload();
          return false;
        })
        .finally(() => setSessionBusy(null));
    },
    [cachedPlan, displayedDay, reload],
  );

  /**
   * Adopt an urgent start the service recorded: the day it produced, and the
   * queue entry an interruption wrote. The note field opens only for the
   * `backlog` answer, because that is the answer that asks for a reason.
   */
  const applyUrgent = useCallback(
    (result: UrgentResult) => {
      setPlan((previous) => {
        const base =
          previous && previous.date === displayedDay
            ? previous
            : (cachedPlan ?? emptyPlan(displayedDay));
        return mergeSessionWrite(base, result.day);
      });
      setStatus('ok');

      const item = result.interruption.backlogItem;
      if (item) {
        backlogSeq.current += 1;
        setBacklog((previous) => replaceBacklogItem(previous ?? [], item));
        if (result.interruption.resolution === 'backlog') {
          setBacklogOpen(true);
          setBacklogFocusId(item.id);
        }
      }

      setQuickTitle('');
      setQuickError(null);
      setInterrupt(null);
      setInterruptError(null);
      setPendingUrgent(null);
      requestAnimationFrame(() => quickInputRef.current?.focus());
    },
    [cachedPlan, displayedDay],
  );

  /** One place for both quick-start outcomes, so the sheet and the line agree. */
  const runUrgent = useCallback(
    (
      request: { title: string; interruptId: string; durationMinutes?: number },
      answer?: { resolution: InterruptResolution; startMin?: number },
    ) => {
      if (urgentInFlight.current) return;
      urgentInFlight.current = true;
      const fromSheet = answer !== undefined;
      if (fromSheet) {
        setInterruptBusy(true);
        setInterruptError(null);
        backlogSeq.current += 1;
      } else {
        setQuickBusy(true);
        setQuickError(null);
        backlogSeq.current += 1;
      }
      mutated.current = true;
      writeSeq.current += 1;

      startUrgent({
        title: request.title,
        interruptId: request.interruptId,
        ...(request.durationMinutes !== undefined
          ? { durationMinutes: request.durationMinutes }
          : {}),
        ...(answer?.resolution ? { answer: answer.resolution } : {}),
        ...(answer?.startMin !== undefined ? { startMin: answer.startMin } : {}),
      })
        .then((result) => {
          applyUrgent(result);
        })
        .catch((error) => {
          // The first answer may be the question, which is not a failure: the
          // page asks and writes nothing. Cancelling it changes nothing.
          if (error instanceof DayRequestError && error.prompt) {
            setInterrupt(error.prompt);
            setInterruptError(null);
            setPendingUrgent(request);
            setQuickError(null);
            return;
          }

          const detail = isRefused(error)
            ? failureDetail(
                error,
                fromSheet
                  ? 'The answer was refused. Nothing was recorded.'
                  : 'The start was refused. Nothing was started.',
              )
            : fromSheet
              ? 'The service did not answer. Nothing was recorded.'
              : 'The service did not answer. Nothing was started.';

          if (fromSheet) setInterruptError(detail);
          else setQuickError(detail);
          setStatus(isRefused(error) ? 'rejected' : 'offline');
          // A refusal means the service knows something this page does not.
          if (isRefused(error)) reload();
        })
        .finally(() => {
          urgentInFlight.current = false;
          setQuickBusy(false);
          setInterruptBusy(false);
        });
    },
    [applyUrgent, reload],
  );

  /**
   * Enter on the quick-start line. One id per submit: the same key sent twice
   * is answered from the record, so a double submit cannot start the work
   * twice or queue the displaced block twice.
   */
  const markedOff = visiblePlan?.markedOff === true;

  const handleQuickStart = useCallback(
    (durationMinutes?: number) => {
      if (markedOff) {
        setQuickError('Resume the day before scheduling blocks on it.');
        return;
      }
      const title = quickTitle.trim();
      if (title.length === 0 || quickBusy || interrupt !== null) return;
      runUrgent({
        title,
        interruptId: newInterruptId(),
        ...(durationMinutes !== undefined ? { durationMinutes } : {}),
      });
    },
    [interrupt, markedOff, quickBusy, quickTitle, runUrgent],
  );

  const resolveInterruption = useCallback(
    (resolution: InterruptResolution, startMin?: number) => {
      if (!pendingUrgent || interruptBusy) return;
      runUrgent(pendingUrgent, { resolution, ...(startMin !== undefined ? { startMin } : {}) });
    },
    [interruptBusy, pendingUrgent, runUrgent],
  );

  // Cancel is not a mutation: nothing is sent, so no event and no state change.
  const cancelInterruption = useCallback(() => {
    setInterrupt(null);
    setInterruptError(null);
    setPendingUrgent(null);
    requestAnimationFrame(() => quickInputRef.current?.focus());
  }, []);

  const clearBacklogFocus = useCallback(() => setBacklogFocusId(null), []);

  // The strip's whole world: the state and the one block it names. Derived
  // every tick from the plan the page shows, so the sentence cannot go stale
  // between reads.
  const present = useMemo(() => {
    const blocks = visiblePlan?.blocks ?? [];
    const openSession = visiblePlan?.openSession ?? null;
    // No plan and no cache, or an open session the service sent that failed
    // validation: the page cannot answer, and says so instead of guessing.
    const known = visiblePlan !== null && visiblePlan.openSessionInvalid !== true;
    const resolved = resolveCurrentState(blocks, openSession, nowMinutes ?? -1, known);
    const named = blocks.find((block) => block.id === resolved.blockId) ?? null;

    return {
      state: resolved.state,
      openSession,
      named,
      // The banner belongs to the open session: it is what the queued work is
      // waiting for. A cached read carries it too, so a reload still says so.
      queued: openSession ? (visiblePlan?.queuedUrgent ?? null) : null,
      elapsed: openSession
        ? formatElapsed(elapsedSeconds(openSession.startedAt, now))
        : null,
    };
  }, [now, nowMinutes, visiblePlan]);

  const toggleSession = useCallback(
    (block: DayBlock) => {
      if (sessionBusy !== null) return Promise.resolve(false);
      // One current item: a second start is answered by the service with a
      // refusal, which the strip shows. The quick-start line is the way to take
      // over deliberately; this page never resolves it silently.
      const isRunning = present.openSession?.blockId === block.id;
      return runSessionWrite(isRunning ? 'stop' : 'start', block.id);
    },
    [runSessionWrite, present.openSession, sessionBusy],
  );

  // The strip's keyboard path: stop what is running, or start the block that
  // covers this moment. It says nothing about a block it cannot name.
  const toggleCurrent = useCallback(() => {
    if (sessionBusy !== null) return;
    // S acts on the present moment. On a chosen day there is no moment to act
    // on, so the key does nothing rather than starting a block by today's clock.
    if (!isToday) return;
    if (present.openSession) {
      runSessionWrite('stop', present.openSession.blockId);
      return;
    }
    if (present.named) runSessionWrite('start', present.named.id);
  }, [present.named, present.openSession, runSessionWrite, sessionBusy]);

  // The global shortcuts, registered with the ui-sdk: it owns the key
  // matching, the rule that plain letters stay with typing, and pausing
  // page shortcuts behind its own modals. The when guard adds what the SDK
  // cannot see: the hand-rolled drawers and manual are modal dialogs that
  // are not SDK layers, and a focused select owns its keys like a field.
  const globalAllowed = () => pageShortcutsAllowed();

  useShortcut(GLOBAL_SHORTCUT_KEYS.day, () => setView('day'), {
    when: globalAllowed,
    description: shortcutDescription('day'),
  });
  useShortcut(
    GLOBAL_SHORTCUT_KEYS.week,
    () => setView((current) => (current === 'week' ? 'day' : 'week')),
    { when: globalAllowed, description: shortcutDescription('week') },
  );
  // Arriving in Cadence lands focus on its section (the view-change effect),
  // not in the search box. Pressing C again, with the archive open and no
  // field focused, puts the cursor in that box.
  useShortcut(
    GLOBAL_SHORTCUT_KEYS.cadence,
    () => {
      if (view === 'cadence') cadenceSearchRef.current?.focus();
      else setView('cadence');
    },
    { when: globalAllowed, description: shortcutDescription('cadence') },
  );
  useShortcut(
    GLOBAL_SHORTCUT_KEYS.backlog,
    () => setBacklogOpen((open) => !open),
    { when: globalAllowed, description: shortcutDescription('backlog') },
  );
  useShortcut(
    GLOBAL_SHORTCUT_KEYS.habits,
    () => (habitsOpen ? closeHabits() : setHabitsOpen(true)),
    { when: globalAllowed, description: shortcutDescription('habits') },
  );
  // L opens the log anywhere on the page, and closes it again while the log
  // is the topmost modal dialog (and nothing editable holds focus).
  useShortcut(
    GLOBAL_SHORTCUT_KEYS.log,
    () => (logOpen ? closeLog() : setLogOpen(true)),
    {
      when: () =>
        pageShortcutsAllowed(
          typeof document === 'undefined' ? undefined : document,
          logOpen ? { allowOpenDialogId: 'log-drawer' } : undefined,
        ),
      description: shortcutDescription('log'),
    },
  );
  useShortcut(GLOBAL_SHORTCUT_KEYS.note, () => openNote(displayedDay), {
    when: globalAllowed,
    description: shortcutDescription('note'),
  });
  // A focused block handles S itself and marks the press handled before the
  // page shortcut sees it; anywhere else S acts on the present moment.
  useShortcut(GLOBAL_SHORTCUT_KEYS.session, toggleCurrent, {
    when: globalAllowed,
    description: shortcutDescription('session'),
  });
  const handleCreate = useCallback(
    async (range: MinuteRange, title: string): Promise<DayBlock | null> => {
      mutated.current = true;
      writeSeq.current += 1;
      try {
        const created = await createBlock({
          day: displayedDay,
          startMin: range.startMin,
          endMin: range.endMin,
          title,
        });
        updateBlocks((blocks) => [...blocks, created]);
        setStatus('ok');
        setMonthReload((count) => count + 1);
        return created;
      } catch (error) {
        // The grid keeps its local draft; the block stays on screen.
        setStatus(isRefused(error) ? 'rejected' : 'offline');
        return null;
      }
    },
    [displayedDay, updateBlocks],
  );

  /**
   * Re-read the backlog after an edited or moved block confirms, so an open
   * Backlog panel reflects updated titles/windows, future resolutions, or newly
   * missed blocks on today.
   */
  const syncBacklogAfterBlockEdit = useCallback(
    (blockId: string) => {
      if (isToday) {
        setBacklogReload((count) => count + 1);
        return;
      }
      const tracked = backlog === null || backlog.some((item) => item.blockId === blockId);
      if (!tracked) return;
      const seq = ++backlogSeq.current;
      fetchBacklog()
        .then((payload) => {
          if (seq !== backlogSeq.current) return;
          backlogRead.current = true;
          setBacklog(sortBacklog(payload.items));
          setBacklogStatus('ok');
        })
        .catch((error) => {
          if (seq !== backlogSeq.current) return;
          setBacklogStatus(error instanceof DayRequestError ? 'bad-answer' : 'offline');
        });
    },
    [backlog, isToday],
  );

  /**
   * A move, a resize or a rename. The block is marked pending and drawn where
   * the person put it, but the plan on screen is not changed: only the
   * service's answer replaces the row. A refusal is an answer too, so the change
   * then stays where it was put, marked "not saved".
   */
  const handlePatch = useCallback(
    (id: string, patch: BlockPatch) => {
      mutated.current = true;
      writeSeq.current += 1;
      const seq = (blockWriteSeq.current.get(id) ?? 0) + 1;
      blockWriteSeq.current.set(id, seq);

      return blockWriteQueue.current(id, () =>
        showAfterWrite<DayBlock>({
          write: () => patchBlock(id, patch),
          onStart: () => {
            // The newest patch for a block is the one drawn: it is what the person
            // last asked for, and each patch object is its own mark.
            setPendingBlockPatches((previous) => new Map(previous).set(id, patch));
          },
          onAnswer: (updated) => {
            if (blockWriteSeq.current.get(id) !== seq) return;
            updateBlocks((blocks) =>
              blocks.map((block) => (block.id === updated.id ? updated : block)),
            );
            setUnsavedIds((previous) => {
              if (!previous.has(id)) return previous;
              const next = new Set(previous);
              next.delete(id);
              return next;
            });
            setStatus('ok');
            setMonthReload((count) => count + 1);
            syncBacklogAfterBlockEdit(id);
          },
          onRefusal: (error) => {
            if (blockWriteSeq.current.get(id) !== seq) return;
            // The service answered, so the change may now be drawn on screen —
            // marked, never as saved.
            updateBlocks((blocks) => withPendingPatches(blocks, new Map([[id, patch]])));
            // The change stays where the person put it, marked on the block.
            setUnsavedIds((previous) => new Set(previous).add(id));
            setStatus(isRefused(error) ? 'rejected' : 'offline');
          },
          onSettled: () => {
            // Only the mark this write added comes off: a newer patch for the same
            // block is still waiting for its own answer.
            setPendingBlockPatches((previous) => {
              if (previous.get(id) !== patch) return previous;
              const next = new Map(previous);
              next.delete(id);
              return next;
            });
          },
        }),
      ).then((answer) => answer !== null);
    },
    [syncBacklogAfterBlockEdit, updateBlocks],
  );

  /**
   * Remove a block through the ordered write: the block stays on screen until
   * the service answers, and only the answer drops it from the plan and
   * offers the undo. A refusal changes nothing on screen and says why. The
   * removal itself is the service's `block_removed` event, never a delete
   * here: the log keeps the fact, and the undo is one restore away.
   */
  const handleRemoveBlock = useCallback(
    async (block: DayBlock): Promise<BlockActionResult> => {
      mutated.current = true;
      writeSeq.current += 1;
      let failure = 'The block was not removed. Nothing was recorded.';
      const answer = await blockWriteQueue.current(block.id, () =>
        showAfterWrite<DayBlock>({
          write: () => removeBlockRequest(block.id),
          onStart: () => undefined,
          onAnswer: (removed) => {
            updateBlocks((blocks) => blocks.filter((candidate) => candidate.id !== removed.id));
            setLastRemoved(removed);
            setUnsavedIds((previous) => {
              if (!previous.has(removed.id)) return previous;
              const next = new Set(previous);
              next.delete(removed.id);
              return next;
            });
            setStatus('ok');
            setMonthReload((count) => count + 1);
          },
          onRefusal: (error) => {
            failure = blockActionFailure(
              error,
              'The service refused to remove this block. Nothing was recorded.',
              'The service did not answer. The block was not removed.',
            );
            setStatus(isRefused(error) ? 'rejected' : 'offline');
          },
          onSettled: () => undefined,
        }),
      );
      return answer ? { ok: true, block: answer } : { ok: false, detail: failure };
    },
    [updateBlocks],
  );

  /**
   * Undo the last removal, through the same ordered write. The restored block
   * joins the plan only when the service answers with it; a refusal keeps the
   * undo on offer, so the person can try again rather than lose the fact that
   * it can be brought back.
   */
  const handleUndoRemove = useCallback(async (): Promise<BlockActionResult> => {
    const removed = lastRemoved;
    if (!removed) return { ok: false, detail: 'There is no removal to undo.' };
    mutated.current = true;
    writeSeq.current += 1;
    let failure = 'The removal was not undone. The block stays removed.';
    const answer = await blockWriteQueue.current(removed.id, () =>
      showAfterWrite<DayBlock>({
        write: () => restoreBlockRequest(removed.id),
        onStart: () => undefined,
        onAnswer: (restored) => {
          updateBlocks((blocks) => [
            ...blocks.filter((candidate) => candidate.id !== restored.id),
            restored,
          ]);
          setLastRemoved(null);
          setStatus('ok');
          setMonthReload((count) => count + 1);
        },
        onRefusal: (error) => {
          failure = blockActionFailure(
            error,
            'The service refused to restore this block. It stays removed.',
            'The service did not answer. The block stays removed.',
          );
          setStatus(isRefused(error) ? 'rejected' : 'offline');
        },
        onSettled: () => undefined,
      }),
    );
    return answer ? { ok: true, block: answer } : { ok: false, detail: failure };
  }, [lastRemoved, updateBlocks]);

  /** Let the removal stand: the undo offer goes away, the log keeps the fact. */
  const dismissRemoved = useCallback(() => {
    setLastRemoved(null);
  }, []);

  /**
   * Duplicate a block through the ordered write. The copy is on screen only
   * when the service answers with it; a refusal adds nothing and says why.
   */
  const handleDuplicateBlock = useCallback(
    async (block: DayBlock): Promise<BlockActionResult> => {
      mutated.current = true;
      writeSeq.current += 1;
      let failure = 'The block was not duplicated. Nothing was recorded.';
      const answer = await blockWriteQueue.current(block.id, () =>
        showAfterWrite<DayBlock>({
          write: () => duplicateBlockRequest(block.id),
          onStart: () => undefined,
          onAnswer: (created) => {
            updateBlocks((blocks) => [...blocks, created]);
            setStatus('ok');
            setMonthReload((count) => count + 1);
          },
          onRefusal: (error) => {
            failure = blockActionFailure(
              error,
              'The service refused to duplicate this block. Nothing was recorded.',
              'The service did not answer. The block was not duplicated.',
            );
            setStatus(isRefused(error) ? 'rejected' : 'offline');
          },
          onSettled: () => undefined,
        }),
      );
      return answer ? { ok: true, block: answer } : { ok: false, detail: failure };
    },
    [updateBlocks],
  );

  // The undo offer belongs to the day the removal happened on.
  useEffect(() => {
    setLastRemoved(null);
  }, [displayedDay]);

  /**
   * One tick at a time in appearance, but each cell is independent. The cell
   * does not flip until the service answers: a tick is a fact about the day, and
   * a fact the record refused is not shown as ticked. A refusal is drawn, marked,
   * exactly like a refused block move; while the write is out, the day is marked
   * as unconfirmed and the cells wait.
   */
  const handleHabitTick = useCallback((habitId: string, day: string, ticked: boolean) => {
    void showAfterWrite<HabitsPayload>({
      write: () => tickHabit({ habitId, day, ticked }),
      onStart: () => {
        habitsWrites.current += 1;
        setHabitsWriting(true);
        setUnsavedHabitDays((previous) => new Set(previous).add(day));
      },
      onAnswer: (payload) => {
        setHabits(payload);
        setHabitsStatus('ok');
        setUnsavedHabitDays((previous) => {
          if (!previous.has(day)) return previous;
          const next = new Set(previous);
          next.delete(day);
          return next;
        });
      },
      onRefusal: (error) => {
        setHabits((previous) =>
          previous ? applyTick(previous, habitId, day, ticked) : previous,
        );
        setHabitsStatus(ideaFailureStatus(error));
        // The flip stays on screen, marked: the service refused or did not
        // answer, and pretending it saved would be a lie about the record.
      },
      onSettled: () => {
        habitsWrites.current = Math.max(0, habitsWrites.current - 1);
        setHabitsWriting(false);
      },
    });
  }, []);

  const handleCreateHabit = useCallback(
    async (title: string): Promise<HabitWriteResult> => {
      setHabitsWriting(true);
      try {
        const created = await createHabit({ title });
        setHabits((previous) =>
          previous
            ? { ...previous, habits: replaceHabit(previous.habits, created) }
            : previous,
        );
        setHabitsStatus('ok');
        return { ok: true, value: created };
      } catch (error) {
        setHabitsStatus(ideaFailureStatus(error));
        return {
          ok: false,
          detail: isRefused(error)
            ? failureDetail(error, 'The habit was refused.')
            : 'The service did not answer. Nothing was saved.',
        };
      } finally {
        setHabitsWriting(false);
      }
    },
    [],
  );

  const handleRetireHabit = useCallback(async (id: string): Promise<HabitWriteResult> => {
    setHabitsWriting(true);
    try {
      const retired = await patchHabitRequest(id, { retire: true });
      setHabits((previous) =>
        previous
          ? { ...previous, habits: replaceHabit(previous.habits, retired) }
          : previous,
      );
      setHabitsStatus('ok');
      return { ok: true, value: retired };
    } catch (error) {
      setHabitsStatus(ideaFailureStatus(error));
      return {
        ok: false,
        detail: isRefused(error)
          ? failureDetail(error, 'The habit was not retired.')
          : 'The service did not answer. Nothing changed.',
      };
    } finally {
      setHabitsWriting(false);
    }
  }, []);

  const retryHabits = useCallback(() => {
    habitsRead.current = false;
    setHabitsStatus('loading');
    setHabitsReload((count) => count + 1);
  }, []);

  const retryIdeas = useCallback(() => {
    ideasRead.current = false;
    setIdeasStatus('loading');
    setIdeasReload((count) => count + 1);
  }, []);

  const ensureIdeasRead = useCallback(() => {
    if (!ideasRead.current) setIdeasReload((count) => count + 1);
  }, []);

  const handleCreateIdea = useCallback(
    async (input: {
      title: string;
      body: string;
      tags?: string[];
    }): Promise<IdeaWriteResult> => {
      try {
        const created = await createIdea(input);
        setIdeas((previous) => replaceIdea(previous ?? [], created));
        setIdeasStatus('ok');
        ensureIdeasRead();
        return { ok: true, value: created };
      } catch (error) {
        setIdeasStatus(ideaFailureStatus(error));
        return {
          ok: false,
          detail: isRefused(error)
            ? failureDetail(error, 'The change was refused.')
            : 'The service did not answer. Nothing was saved.',
        };
      }
    },
    [ensureIdeasRead],
  );

  const handlePatchIdea = useCallback(
    async (id: string, patch: IdeaPatch): Promise<IdeaWriteResult> => {
      // Only the newest request for this idea may touch the screen. Two fast
      // clicks would otherwise converge on whichever answer landed last.
      const seq = (ideaWriteSeq.current.get(id) ?? 0) + 1;
      ideaWriteSeq.current.set(id, seq);
      let refusal: unknown = null;

      // One order for the write: nothing on the card before the answer; on a
      // refusal, the one pure patch rule draws the change marked not saved.
      const updated = await ideaPatchAfterWrite(patch, {
        write: () => patchIdeaRequest(id, patch),
        previous: () => (ideas ?? []).find((idea) => idea.id === id),
        isCurrent: () => ideaWriteSeq.current.get(id) === seq,
        onStart: () => setPendingIdeaWrites((count) => count + 1),
        onAnswer: (answer) => {
          setIdeas((previous) => replaceIdea(previous ?? [], answer));
          setUnsavedIdeaIds((previous) => {
            if (!previous.has(id)) return previous;
            const next = new Set(previous);
            next.delete(id);
            return next;
          });
          setIdeasStatus('ok');
          ensureIdeasRead();
        },
        onRefused: (idea, error) => {
          refusal = error;
          setIdeas((previous) => {
            const current = previous ?? [];
            return current.some((entry) => entry.id === idea.id)
              ? replaceIdea(current, idea)
              : current;
          });
          setUnsavedIdeaIds((previous) => new Set(previous).add(id));
          setIdeasStatus(ideaFailureStatus(error));
        },
        onSettled: () => setPendingIdeaWrites((count) => Math.max(0, count - 1)),
      });

      if (updated !== null) return { ok: true, value: updated };
      const gone = refusal instanceof DayRequestError && refusal.status === 404;
      return {
        ok: false,
        detail: gone
          ? 'That idea no longer exists.'
          : isRefused(refusal)
            ? failureDetail(refusal, 'The change was refused.')
            : 'The service did not answer. Nothing was saved.',
      };
    },
    [ensureIdeasRead, ideas],
  );

  // Picking an idea names the day it lands on. The day view always picks onto
  // the day it shows; the week board and Cadence pick onto the day they name.
  // A present slot may be supplied; without one the service chooses from 09:00.
  const pickIdeaOn = useCallback(
    async (id: string, day: string, startMin?: number): Promise<IdeaWriteResult> => {
      mutated.current = true;
      writeSeq.current += 1;
      const ideaSeq = ideaWriteSeq.current.get(id) ?? 0;
      try {
        const picked = await pickIdeaRequest(id, {
          day,
          ...(startMin === undefined ? {} : { startMin }),
        });
        if ((ideaWriteSeq.current.get(id) ?? 0) === ideaSeq) {
          setIdeas((previous) => replaceIdea(previous ?? [], picked.idea));
        }
        if (day === displayedDay) {
          updateBlocks((blocks) =>
            blocks.some((block) => block.id === picked.block.id)
              ? blocks
              : [...blocks, picked.block],
          );
        }
        setMonthReload((count) => count + 1);
        setIdeasStatus('ok');
        ensureIdeasRead();
        return { ok: true, value: picked.idea };
      } catch (error) {
        setIdeasStatus(ideaFailureStatus(error));
        return {
          ok: false,
          detail: isRefused(error)
            ? failureDetail(error, 'The idea could not be picked.')
            : 'The service did not answer. Nothing was picked.',
        };
      }
    },
    [displayedDay, ensureIdeasRead, updateBlocks],
  );

  // Scheduling for today never lands in a past slot: read today's blocks and
  // pick the first free 30-minute window at or after max(09:00, the next
  // quarter hour). A full day is refused with a sentence naming the way out.
  const handlePickIdea = useCallback(
    async (
      id: string,
      options?: { day?: string; startMin?: number },
    ): Promise<IdeaWriteResult> => {
      const day = options?.day ?? displayedDay;
      if (options?.startMin !== undefined) {
        return pickIdeaOn(id, day, options.startMin);
      }
      if (day !== today) return pickIdeaOn(id, day);
      try {
        const dayPlan = await fetchDay(day);
        if (dayPlan.sealed || dayPlan.markedOff) return pickIdeaOn(id, day);
        const startMin = pickSlotForToday({
          day,
          today,
          now: new Date(),
          blocks: dayPlan.blocks,
        });
        if (startMin === null) {
          return {
            ok: false,
            detail: 'No free 30-minute slot left today. Try Tomorrow.',
          };
        }
        return await pickIdeaOn(id, day, startMin);
      } catch (error) {
        setIdeasStatus(ideaFailureStatus(error));
        return {
          ok: false,
          detail: isRefused(error)
            ? failureDetail(error, 'The idea could not be picked.')
            : 'The service did not answer. Nothing was picked.',
        };
      }
    },
    [displayedDay, pickIdeaOn, today],
  );

  // A reorder is one write carrying the whole queue. The list takes the
  // service's answer; until then the queue on screen is the last one that was
  // saved, so a failed write never leaves a false order behind.
  const handleReorderIdeas = useCallback(
    async (order: string[]): Promise<IdeaListWriteResult> => {
      setPendingIdeaWrites((count) => count + 1);
      try {
        const payload = await reorderIdeasRequest({ order });
        setIdeas(sortIdeas(payload.ideas));
        setIdeasStatus('ok');
        ensureIdeasRead();
        return { ok: true, value: payload.ideas };
      } catch (error) {
        setIdeasStatus(ideaFailureStatus(error));
        return {
          ok: false,
          detail: isRefused(error)
            ? failureDetail(error, 'The queue could not be reordered.')
            : 'The service did not answer. The order was not saved.',
        };
      } finally {
        setPendingIdeaWrites((count) => Math.max(0, count - 1));
      }
    },
    [ensureIdeasRead],
  );

  const applyBacklogItem = useCallback((item: BacklogItem) => {
    setBacklog((previous) => replaceBacklogItem(previous ?? [], item));
  }, []);

  /** One place for the three verb answers, so a refusal reads the same way. */
  const backlogWrite = useCallback(
    async (write: () => Promise<BacklogItem>): Promise<BacklogWriteResult> => {
      backlogSeq.current += 1;
      try {
        const item = await write();
        applyBacklogItem(item);
        setBacklogStatus('ok');
        return { ok: true, value: item };
      } catch (error) {
        setBacklogStatus(ideaFailureStatus(error));
        return {
          ok: false,
          detail: isRefused(error)
            ? failureDetail(error, 'The change was refused.')
            : 'The service did not answer. Nothing was saved.',
        };
      }
    },
    [applyBacklogItem],
  );

  const handleBacklogNote = useCallback(
    (id: string, note: string, options?: { keepalive?: boolean }) =>
      backlogWrite(() => saveBacklogNote(id, note, options)),
    [backlogWrite],
  );

  const handleBacklogDrop = useCallback(
    (id: string, reason: string) => backlogWrite(() => dropBacklogItem(id, reason)),
    [backlogWrite],
  );

  // A reschedule creates a block, so it is not only a backlog write: if the
  // chosen day is the day on screen, the new block joins the grid at once. A
  // start comes from the panel's Schedule form; without it the service picks
  // the first free slot, which is what the week strip's drop still does.
  const handleBacklogReschedule = useCallback(
    async (
      id: string,
      day: string,
      startMin?: number,
    ): Promise<BacklogWriteResult> => {
      backlogSeq.current += 1;
      mutated.current = true;
      writeSeq.current += 1;
      try {
        const result = await rescheduleBacklogItem(
          id,
          startMin === undefined ? { day } : { day, startMin },
        );
        applyBacklogItem(result.item);
        if (result.block.day === displayedDay) {
          updateBlocks((blocks) =>
            blocks.some((block) => block.id === result.block.id)
              ? blocks
              : [...blocks, result.block],
          );
        }
        setMonthReload((count) => count + 1);
        setBacklogStatus('ok');
        return { ok: true, value: result.item };
      } catch (error) {
        setBacklogStatus(ideaFailureStatus(error));
        return {
          ok: false,
          detail: isRefused(error)
            ? failureDetail(error, 'The item was not rescheduled.')
            : 'The service did not answer. Nothing was rescheduled.',
        };
      }
    },
    [applyBacklogItem, displayedDay, updateBlocks],
  );

  const retryBacklog = useCallback(() => {
    backlogRead.current = false;
    setBacklogStatus('loading');
    setBacklogReload((count) => count + 1);
  }, []);

  /**
   * Drop a block on the backlog: it becomes an item (or reopens the item it was
   * scheduled from, keeping that item's note) and then leaves the day. The two
   * writes are reported apart: the item can land while clearing the block
   * fails, and the surface says which happened.
   */
  const handleSendToBacklog = useCallback(
    async (block: DayBlock): Promise<BacklogDropResult> => {
      if (present.openSession?.blockId === block.id) {
        return {
          ok: false,
          detail: 'Stop the session before sending this block to the backlog.',
        };
      }
      mutated.current = true;
      writeSeq.current += 1;
      backlogSeq.current += 1;
      const existing =
        backlog?.find(
          (candidate) => candidate.blockId === block.id && candidate.status === 'open',
        ) ?? null;
      try {
        const item = existing ?? (await interruptBlock(block.id));
        if (!existing) applyBacklogItem(item);
        setBacklogStatus('ok');
        setBacklogOpen(true);
        try {
          await removeBlockRequest(block.id);
          updateBlocks((blocks) => blocks.filter((candidate) => candidate.id !== block.id));
          setMonthReload((count) => count + 1);
          return {
            ok: true,
            item,
            cleared: true,
            detail: `“${block.title}” is in the backlog.`,
          };
        } catch {
          return {
            ok: true,
            item,
            cleared: false,
            detail: `“${block.title}” is in the backlog, but the block could not be cleared from the day.`,
          };
        }
      } catch (error) {
        setBacklogStatus(ideaFailureStatus(error));
        return {
          ok: false,
          detail: isRefused(error)
            ? failureDetail(error, 'The block could not be sent to the backlog.')
            : 'The service did not answer. The block was not sent to the backlog.',
        };
      }
    },
    [applyBacklogItem, backlog, present.openSession, updateBlocks],
  );

  /**
   * Mark or resume the displayed day. The service commits the Off-day event
   * (and any confirmed move of planned blocks into the backlog) before this
   * answer; the workspace then refreshes every surface that reads the same
   * log: Day, Week, Month, Habits, Backlog and the open Log.
   */
  const handleSetDayOff = useCallback(
    async (
      off: boolean,
      options?: { movePlannedToBacklog?: boolean },
    ): Promise<DayOffWriteResult> => {
      if (offBusy) {
        return {
          ok: false,
          error: 'busy',
          detail: 'The day is already being updated. Wait for its answer.',
          blockCount: null,
        };
      }
      const day = displayedDay;
      setOffBusy(true);
      mutated.current = true;
      writeSeq.current += 1;
      try {
        const result = await setDayOffRequest(day, {
          off,
          ...(options?.movePlannedToBacklog === true
            ? { movePlannedToBacklog: true }
            : {}),
        });
        const { movedToBacklog, ...payload } = result;
        setPlan(payload);
        setStatus('ok');
        setLastRemoved(null);
        setMonthReload((count) => count + 1);
        setHabitsReload((count) => count + 1);
        setLogRevision((revision) => revision + 1);
        weekSeq.current += 1;
        weekUnconfirmedSeq.current = weekSeq.current;
        setWeekStatus('unconfirmed');
        setWeekReload((count) => count + 1);

        if (movedToBacklog > 0) {
          backlogSeq.current += 1;
          const seq = backlogSeq.current;
          fetchBacklog()
            .then((payload) => {
              if (seq !== backlogSeq.current) return;
              backlogRead.current = true;
              setBacklog(sortBacklog(payload.items));
              setBacklogStatus('ok');
            })
            .catch((error) => {
              if (seq !== backlogSeq.current) return;
              setBacklogStatus(
                error instanceof DayRequestError ? 'bad-answer' : 'offline',
              );
            });
        } else {
          setBacklogReload((count) => count + 1);
        }
        return { ok: true, movedToBacklog };
      } catch (error) {
        if (
          error instanceof DayRequestError &&
          error.code === 'day_has_blocks' &&
          error.blockCount !== null
        ) {
          return {
            ok: false,
            error: 'day_has_blocks',
            detail: failureDetail(error, 'This day has planned blocks.'),
            blockCount: error.blockCount,
          };
        }
        setStatus(isRefused(error) ? 'rejected' : 'offline');
        return {
          ok: false,
          error: error instanceof DayRequestError ? error.code : null,
          detail: isRefused(error)
            ? failureDetail(error, 'The day was not changed.')
            : 'The service did not answer. The day was not changed.',
          blockCount: error instanceof DayRequestError ? error.blockCount : null,
        };
      } finally {
        setOffBusy(false);
      }
    },
    [displayedDay, offBusy],
  );

  /**
   * A refused week write reads the same way as every other refusal: the
   * service's own sentence when it gave one, a plain fallback otherwise. The
   * board keeps its columns; only the sentence and the mark change.
   */
  const weekFailure = useCallback(
    (error: unknown, fallback: string): WeekWriteResult => {
      setWeekStatus(ideaFailureStatus(error));
      return {
        ok: false,
        detail: isRefused(error)
          ? failureDetail(error, fallback)
          : 'The service did not answer. Nothing changed.',
      };
    },
    [],
  );

  /**
   * Move one block to another day. The service records it as `block_moved` on
   * both days it touches; the board applies the same fact at once, and the day
   * view follows when the block left or landed on the day it shows.
   */
  const handleWeekMove = useCallback(
    async (id: string, toDay: string): Promise<WeekWriteResult> => {
      weekSeq.current += 1;
      mutated.current = true;
      writeSeq.current += 1;
      try {
        const moved = await moveBlockToDayRequest(id, toDay);
        // The optimistic move stands until the re-read lands; it already marks
        // overlaps through `conflictIds` in the pure layer. The re-read then
        // answers with the service's own conflict flags, so neither board can
        // keep a stale overlap picture. Until that re-read answers the week
        // is unconfirmed, not ok, and the optimistic move is not cached.
        setWeek((previous) =>
          previous && previous.start === weekStartKey
            ? applyBlockMove(previous, id, toDay, moved)
            : previous,
        );
        weekSeq.current += 1;
        weekUnconfirmedSeq.current = weekSeq.current;
        setWeekStatus('unconfirmed');
        setWeekReload((count) => count + 1);
        setMonthReload((count) => count + 1);

        const onThisDay = visiblePlan?.blocks.some((block) => block.id === id) ?? false;
        if (toDay === displayedDay || onThisDay) {
          updateBlocks((blocks) => {
            const others = blocks.filter((block) => block.id !== id);
            return toDay === displayedDay ? [...others, moved] : others;
          });
        }
        syncBacklogAfterBlockEdit(id);

        return { ok: true, value: moved };
      } catch (error) {
        return weekFailure(error, 'The block was not moved.');
      }
    },
    [displayedDay, syncBacklogAfterBlockEdit, updateBlocks, visiblePlan, weekFailure, weekStartKey],
  );

  /**
   * Copy a plan onto another day. The answer is a set of fresh blocks; no
   * session, no outcome and no link follows a copy, so the board adds exactly
   * those blocks and nothing else.
   */
  const handleWeekCopy = useCallback(
    async (from: string, to: string): Promise<WeekWriteResult> => {
      weekSeq.current += 1;
      mutated.current = true;
      writeSeq.current += 1;
      try {
        const result = await copyDayPlanRequest(from, to);
        setWeek((previous) =>
          previous && previous.start === weekStartKey
            ? applyCopiedBlocks(previous, to, result.blocks)
            : previous,
        );
        // Re-read: the service owns the overlap flags, and blocks already on
        // the target day must be marked the moment a copy lands on them.
        // Until that re-read answers the week is unconfirmed, not ok, and
        // the optimistic copy is not cached.
        weekSeq.current += 1;
        weekUnconfirmedSeq.current = weekSeq.current;
        setWeekStatus('unconfirmed');
        setWeekReload((count) => count + 1);
        setMonthReload((count) => count + 1);
        if (to === displayedDay && result.blocks.length > 0) {
          updateBlocks((blocks) => [...blocks, ...result.blocks]);
        }
        return { ok: true, copied: result.copied };
      } catch (error) {
        return weekFailure(error, 'The plan was not copied.');
      }
    },
    [displayedDay, updateBlocks, weekFailure, weekStartKey],
  );

  /**
   * The strip's reschedule is the backlog panel's own verb, called with the
   * same handler and so writing the same events. The week re-reads afterwards
   * because the new block lands on a day the board is drawing.
   */
  const handleWeekReschedule = useCallback(
    async (id: string, day: string): Promise<BacklogWriteResult> => {
      const result = await handleBacklogReschedule(id, day);
      if (result.ok) {
        weekSeq.current += 1;
        weekUnconfirmedSeq.current = weekSeq.current;
        setWeekStatus('unconfirmed');
        setWeekReload((count) => count + 1);
      }
      return result;
    },
    [handleBacklogReschedule],
  );

  /** The picker writes the same `idea_picked` event the ideas panel writes. */
  const handleWeekPickIdea = useCallback(
    async (id: string, day: string): Promise<IdeaWriteResult> => {
      const result = await pickIdeaOn(id, day);
      if (result.ok) {
        weekSeq.current += 1;
        weekUnconfirmedSeq.current = weekSeq.current;
        setWeekStatus('unconfirmed');
        setWeekReload((count) => count + 1);
      }
      return result;
    },
    [pickIdeaOn],
  );

  const retryWeek = useCallback(() => {
    setWeekReload((count) => count + 1);
  }, []);

  const label = useMemo(() => {
    const { start } = dayBounds(displayedDay);
    return { weekday: WEEKDAY.format(start), rest: DAY_MONTH.format(start) };
  }, [displayedDay]);

  const sealed = visiblePlan?.sealed === true;

  const stripTitle =
    present.openSession && present.state === 'current'
      ? (present.named?.title ?? present.openSession.title ?? 'This block')
      : (present.named?.title ?? null);
  const stripWindow = present.named
    ? `${formatDayMinutes(present.named.startMin)} – ${formatDayMinutes(present.named.endMin)}`
    : null;
  const stripNote =
    present.state === 'current' && present.openSession && present.openSession.day !== displayedDay
      ? `on ${present.openSession.day}`
      : null;
  const stripUrgent = Boolean(present.named?.urgent);
  const canStart = present.state !== 'current' && present.named !== null && !sealed;

  // Planned against worked, from the same plan the grid draws. Before the first
  // read (and with no cache) the day is unknown, and the stat says so instead of
  // claiming zero.
  const dayStats = visiblePlan?.stats ?? null;
  const plannedLabel = dayStats ? formatDuration(dayStats.plannedMinutes) : '—';
  const workedLabel = dayStats ? formatDuration(dayStats.workedMinutes) : '—';

  // The left rail's progress summary: the displayed day's worked/planned, or
  // the selected week's when the Week view is open. Both come from payloads
  // already read for the day and week surfaces; no extra request is made.
  const progress = useMemo(() => {
    const isWeek = view === 'week';
    const stats = isWeek ? (readWeek?.stats ?? null) : (visiblePlan?.stats ?? null);
    const label = isWeek
      ? weekRangeLabel(boardWeek.start, boardWeek.end)
      : `${weekdayLabel(displayedDay)} ${dayMonthLabel(displayedDay, true)}`;
    const planned = stats ? formatDuration(stats.plannedMinutes) : '—';
    const worked = stats ? formatDuration(stats.workedMinutes) : '—';
    const percent = stats
      ? stats.plannedMinutes > 0
        ? Math.round((stats.workedMinutes / stats.plannedMinutes) * 100)
        : 0
      : null;
    const ratio =
      stats && stats.plannedMinutes > 0
        ? Math.min(1, Math.max(0, stats.workedMinutes / stats.plannedMinutes))
        : 0;
    return { scope: isWeek ? 'week' : 'day', label, planned, worked, percent, ratio };
  }, [boardWeek.end, boardWeek.start, displayedDay, readWeek, view, visiblePlan]);

  return {
    snapshot,
    ideasSnapshot,
    plan,
    setPlan,
    status,
    setStatus,
    dayReload,
    setDayReload,
    unsavedIds,
    setUnsavedIds,
    pendingBlockPatches,
    setPendingBlockPatches,
    lastRemoved,
    setLastRemoved,
    ideas,
    setIdeas,
    ideasStatus,
    setIdeasStatus,
    unsavedIdeaIds,
    setUnsavedIdeaIds,
    ideasReload,
    setIdeasReload,
    habitsSnapshot,
    habits,
    setHabits,
    habitsStatus,
    setHabitsStatus,
    habitsWriting,
    setHabitsWriting,
    habitsOpen,
    setHabitsOpen,
    habitsReload,
    setHabitsReload,
    unsavedHabitDays,
    setUnsavedHabitDays,
    backlogSnapshot,
    backlog,
    setBacklog,
    backlogStatus,
    setBacklogStatus,
    backlogOpen,
    setBacklogOpen,
    backlogReload,
    setBacklogReload,
    backlogDropActive,
    setBacklogDropActive,
    pendingIdeaWrites,
    setPendingIdeaWrites,
    now,
    setNow,
    sessionBusy,
    setSessionBusy,
    quickTitle,
    setQuickTitle,
    quickBusy,
    setQuickBusy,
    quickError,
    setQuickError,
    interrupt,
    setInterrupt,
    interruptBusy,
    setInterruptBusy,
    interruptError,
    setInterruptError,
    pendingUrgent,
    setPendingUrgent,
    backlogFocusId,
    setBacklogFocusId,
    urgentInFlight,
    quickInputRef,
    sessionError,
    setSessionError,
    noteDay,
    setNoteDay,
    noteModal,
    openNoteModal,
    closeNoteModal,
    openNewNote,
    bumpRevision,
    logRevision,
    cadenceSearchRef,
    cadenceRef,
    logOpen,
    setLogOpen,
    view,
    setView,
    addBlockSignal,
    requestAddBlock,
    consumeAddBlockSignal,
    weekAnchor,
    setWeekAnchor,
    weekSnapshot,
    week,
    setWeek,
    weekStatus,
    setWeekStatus,
    weekReload,
    setWeekReload,
    weekSeq,
    monthAnchor,
    setMonthAnchor,
    monthSnapshot,
    month,
    setMonth,
    monthStatus,
    setMonthStatus,
    monthReload,
    setMonthReload,
    scrollRef,
    scrollToNow,
    weekRef,
    monthRef,
    viewTabsRef,
    habitsToggleRef,
    logToggleRef,
    ideasRead,
    habitsRead,
    habitsWrites,
    backlogRead,
    backlogSeq,
    ideaWriteSeq,
    blockWriteSeq,
    mutated,
    writeSeq,
    reloadRef,
    today,
    isToday,
    selectedDay,
    setSelectedDay,
    displayedDay,
    currentWeekStart,
    weekStartKey,
    cachedWeek,
    readWeek,
    boardWeek,
    monthKey,
    cachedMonth,
    readMonth,
    boardMonth,
    openNote,
    openDay,
    closeHabits,
    closeLog,
    nowMinutes,
    cachedPlan,
    visiblePlan,
    updateBlocks,
    reload,
    runSessionWrite,
    applyUrgent,
    runUrgent,
    handleQuickStart,
    resolveInterruption,
    cancelInterruption,
    clearBacklogFocus,
    present,
    toggleSession,
    toggleCurrent,
    handleCreate,
    handlePatch,
    handleRemoveBlock,
    handleUndoRemove,
    handleDuplicateBlock,
    dismissRemoved,
    handleHabitTick,
    handleCreateHabit,
    handleRetireHabit,
    retryDay,
    retryHabits,
    retryIdeas,
    ensureIdeasRead,
    handleCreateIdea,
    handlePatchIdea,
    pickIdeaOn,
    handlePickIdea,
    handleReorderIdeas,
    applyBacklogItem,
    backlogWrite,
    handleBacklogNote,
    handleBacklogDrop,
    handleBacklogReschedule,
    retryBacklog,
    handleSendToBacklog,
    weekFailure,
    handleWeekMove,
    handleWeekCopy,
    handleWeekReschedule,
    handleWeekPickIdea,
    retryWeek,
    prevMonth,
    nextMonth,
    thisMonth,
    label,
    sealed,
    markedOff,
    offBusy,
    handleSetDayOff,
    stripTitle,
    stripWindow,
    stripNote,
    stripUrgent,
    canStart,
    dayStats,
    plannedLabel,
    workedLabel,
    progress,
  };
}

/** Everything the shell's surfaces read and call. */
export type Workspace = ReturnType<typeof useWorkspace>;
