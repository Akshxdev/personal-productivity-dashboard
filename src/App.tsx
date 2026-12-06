import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DayRequestError,
  REQUEST_TIMEOUT_MS,
  completeBacklogItemLate,
  copyDayPlan as copyDayPlanRequest,
  createBlock,
  createHabit,
  createIdea,
  dropBacklogItem,
  fetchDay,
  fetchHabits,
  fetchIdeas,
  fetchMonth,
  fetchWeek,
  moveBlockToDay as moveBlockToDayRequest,
  patchBlock,
  patchHabit as patchHabitRequest,
  patchIdea as patchIdeaRequest,
  pickIdea as pickIdeaRequest,
  rescheduleBacklogItem,
  saveBacklogNote,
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
  type QueuedStart,
  type UrgentResult,
  type WeekPayload,
} from './api';
import {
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
} from './cache';
import { CurrentStrip, type SessionBusy } from './CurrentStrip';
import { AlertBanner, AlertsPanel } from './AlertsPanel';
import { useAlerts } from './useAlerts';
import { DayGrid, formatDayMinutes } from './DayGrid';
import { IdeasPanel, type IdeasStatus } from './IdeasPanel';
import { HabitsPanel, type HabitsStatus } from './HabitsPanel';
import { applyTick, replaceHabit, type HabitWriteResult } from './habits';
import { BacklogPanel, type BacklogFeedStatus } from './BacklogPanel';
import { InterruptSheet } from './InterruptSheet';
import { QuickStart } from './QuickStart';
import { newInterruptId } from './interrupt';
import { LogDrawer } from './LogDrawer';
import { NoteDrawer } from './NoteDrawer';
import { NowLine } from './NowLine';
import { WeekBoard, type WeekStatus } from './WeekBoard';
import { MonthBoard, type MonthStatus } from './MonthBoard';
import type { MinuteRange } from './blocks';
import {
  applyIdeaPatch,
  countOpen,
  replaceIdea,
  sortIdeas,
  type IdeaWriteResult,
} from './ideas';
import {
  backlogPayload,
  replaceBacklogItem,
  sortBacklog,
  type BacklogWriteResult,
} from './backlog';
import { formatDuration } from './coverage';
import {
  applyBlockMove,
  applyCopiedBlocks,
  emptyWeek,
  mondayOf,
  shiftWeek,
  type WeekWriteResult,
} from './week';
import {
  emptyMonth,
  monthKeyOf,
  shiftMonth,
  withUnknownCells,
} from './month';
import {
  elapsedSeconds,
  formatElapsed,
  mergeSessionWrite,
  resolveCurrentState,
} from './sessions';
import { dayBounds, dayOf, minutesSinceDayStart, DAY_START_HOUR } from '../service/day.mjs';

const WEEKDAY = new Intl.DateTimeFormat('en-GB', { weekday: 'long' });
const DAY_MONTH = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long' });

/**
 * One mark, four states. `ok` hides it; the others say what is true and never
 * turn the page into an error screen.
 */
type DayStatus = 'ok' | 'offline' | 'rejected' | 'not-saved';

const STATUS_MARK: Record<Exclude<DayStatus, 'ok'>, string> = {
  offline: 'offline · not saved',
  rejected: 'change refused',
  'not-saved': 'not saved · storage full',
};

/**
 * A 4xx is the service answering, not the service being unreachable. The two
 * facts are different and the page says which one happened.
 */
function isRefused(error: unknown): boolean {
  return (
    error instanceof DayRequestError &&
    error.status !== null &&
    error.status >= 400 &&
    error.status < 500
  );
}

/** The service's own sentence when it gave one; a plain fallback otherwise. */
function failureDetail(error: unknown, fallback: string): string {
  if (error instanceof DayRequestError && error.detail) return error.detail;
  return fallback;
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

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function clockLabel(date: Date): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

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
    stats: { plannedMinutes: 0, workedMinutes: 0 },
    generatedAt: new Date().toISOString(),
  };
}

function withBlocks(plan: DayPayload, blocks: DayBlock[]): DayPayload {
  const plannedMinutes = blocks.reduce(
    (total, block) => total + Math.max(0, block.endMin - block.startMin),
    0,
  );
  return {
    ...plan,
    blocks,
    stats: { ...plan.stats, plannedMinutes },
    generatedAt: new Date().toISOString(),
  };
}

export function App() {
  // Read both snapshots in the state initializers: they run during the first
  // render, so the grid and the ideas list are painted before the service has
  // answered. With the service down, this is the whole page.
  const [snapshot] = useState<Snapshot | null>(() => readSnapshot());
  const [ideasSnapshot] = useState<IdeasSnapshot | null>(() => readIdeasSnapshot());
  const [plan, setPlan] = useState<DayPayload | null>(null);
  const [status, setStatus] = useState<DayStatus>('ok');
  // Blocks whose last write was refused. Each keeps the change on screen and
  // carries a mark until a later write for that block succeeds.
  const [unsavedIds, setUnsavedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [ideas, setIdeas] = useState<Idea[] | null>(() =>
    ideasSnapshot ? sortIdeas(ideasSnapshot.payload.ideas) : null,
  );
  const [ideasStatus, setIdeasStatus] = useState<IdeasStatus>('loading');
  const [unsavedIdeaIds, setUnsavedIdeaIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [ideasOpen, setIdeasOpen] = useState(true);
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
  const [backlogOpen, setBacklogOpen] = useState(false);
  const [backlogReload, setBacklogReload] = useState(0);
  // Writes on screen but not yet confirmed. The snapshot must not remember
  // them: a refused change would come back after a reload as if it were true.
  const [pendingIdeaWrites, setPendingIdeaWrites] = useState(0);
  const [now, setNow] = useState<Date>(() => new Date());
  const [sessionBusy, setSessionBusy] = useState<SessionBusy>(null);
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
  // The log is a disclosure, closed by default: the day is the work surface.
  const [logOpen, setLogOpen] = useState(false);
  // The week is a second view of the same facts, never a second store: it reads
  // seven day projections and draws them side by side. It reads only when the
  // tab is open, so the new tab's first paint never waits on seven days. The
  // month is a third view over the same day projections, read the same way.
  const [view, setView] = useState<'day' | 'week' | 'month'>('day');
  const [weekAnchor, setWeekAnchor] = useState<string>(() => dayOf(new Date()));
  const [weekSnapshot] = useState(() => readWeekSnapshot());
  const [week, setWeek] = useState<WeekPayload | null>(null);
  const [weekStatus, setWeekStatus] = useState<WeekStatus>('loading');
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
  const monthSeq = useRef(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const weekRef = useRef<HTMLElement | null>(null);
  const monthRef = useRef<HTMLElement | null>(null);
  // The view that had focus before a switch, so the day returns to the tab that
  // asked for it rather than to the top of the document.
  const viewTabsRef = useRef<HTMLDivElement | null>(null);
  const ideasToggleRef = useRef<HTMLButtonElement | null>(null);
  const habitsToggleRef = useRef<HTMLButtonElement | null>(null);
  const logToggleRef = useRef<HTMLButtonElement | null>(null);
  // Whether a full list has ever been read. A write that succeeds before that
  // happens must not leave a one-item screen marked as the whole list.
  const ideasRead = useRef(false);
  // A full habits surface has been read: a tick that lands before one must not
  // cache a one-row grid as the whole history.
  const habitsRead = useRef(false);
  const habitsWrites = useRef(0);
  // The backlog's write-in-flight count: a sweep that started before a verb
  // answers with older state and must not put the item back in the queue.
  const backlogRead = useRef(false);
  const backlogWrites = useRef(0);
  // One sequence per idea: two fast writes must not let the older answer win.
  const ideaWriteSeq = useRef(new Map<string, number>());
  // Once this render's day has been touched, a slow read must not overwrite it.
  const mutated = useRef(false);
  // Every local write bumps this counter. A read that started before a write
  // answers with older state than the page holds, so its answer is dropped.
  const writeSeq = useRef(0);
  // The reload in flight, so a newer one can abort it and the day can drop it.
  const reloadRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  // The day is 1296px tall, so the present moment is usually below the fold.
  // Bring it about a third of the way down once, on mount. Doing this on every
  // tick would fight someone reading the morning.
  useEffect(() => {
    const container = scrollRef.current;
    if (!container) return;
    const line = container.querySelector<HTMLElement>('.now-line');
    if (!line) return;

    const lineTop =
      line.getBoundingClientRect().top -
      container.getBoundingClientRect().top +
      container.scrollTop;
    const target = lineTop - container.clientHeight / 3;
    if (target > 0) container.scrollTop = target;
  }, []);

  const displayedDay = dayOf(now);

  // The selected week is always Monday to Sunday, and every column is a day key
  // from the same 05:00 rule as the day view (ADR 0002). At 05:00 the day rolls,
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
  // day key from the same 05:00 rule (ADR 0002).
  const monthKey = monthKeyOf(monthAnchor);
  const cachedMonth =
    monthSnapshot && monthSnapshot.payload.month === monthKey
      ? monthSnapshot.payload
      : null;
  const readMonth = month && month.month === monthKey ? month : cachedMonth;
  // A cached or live read fills the cells it knows; the rest stay unknown, so
  // a month the service answered for only in part never claims the rest was
  // quiet. With nothing read at all, every cell is unknown.
  const boardMonth = readMonth
    ? withUnknownCells(readMonth)
    : emptyMonth(monthKey);

  useEffect(() => {
    setWeekAnchor(displayedDay);
    setMonthAnchor(displayedDay);
  }, [displayedDay]);

  // Switching views is a change the person made, so focus follows it: the
  // board's range heading when the week or the month opens, and the Day tab
  // when the day comes back. `w`, `m` and the header tabs share this path.
  const firstRender = useRef(true);
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    if (view === 'week') weekRef.current?.focus();
    else if (view === 'month') monthRef.current?.focus();
    else viewTabsRef.current?.querySelector<HTMLElement>('button')?.focus();
  }, [view]);

  const openNote = useCallback((day: string) => {
    setNoteDay(day);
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
  const nowMinutes = Math.floor(minutesSinceDayStart(now) * 2) / 2;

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
      timeoutMs: REQUEST_TIMEOUT_MS,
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
  }, [displayedDay]);

  // Persist every confirmed plan (read or write) so the next cold start paints
  // the real blocks. An offline plan holds optimistic rows; never store those.
  useEffect(() => {
    if (!plan || plan.date !== displayedDay) return;
    if (status === 'offline' || status === 'rejected') return;

    if (writeSnapshot(plan)) {
      if (status === 'not-saved') setStatus('ok');
    } else if (status !== 'not-saved') {
      setStatus('not-saved');
    }
  }, [displayedDay, plan, status]);

  // The habits read follows the day on screen, because its window ends there.
  // It is cached like the ideas list, so a cold start with the service down
  // still paints the grid, the ticks and the streak it last confirmed.
  useEffect(() => {
    let active = true;
    const controller = new AbortController();

    fetchHabits(displayedDay, {
      signal: controller.signal,
      timeoutMs: REQUEST_TIMEOUT_MS,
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
  // only when the person asks, so an idle new tab does not poll.
  useEffect(() => {
    let active = true;
    const controller = new AbortController();

    fetchIdeas({ signal: controller.signal, timeoutMs: REQUEST_TIMEOUT_MS })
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
  // again when someone asks), so an idle new tab does not poll. Running it
  // twice enters nothing new.
  useEffect(() => {
    let active = true;
    const controller = new AbortController();

    sweepBacklog(displayedDay, {
      signal: controller.signal,
      timeoutMs: REQUEST_TIMEOUT_MS,
    })
      .then((payload) => {
        if (!active) return;
        // A verb landed while the sweep was in flight; its answer is newer.
        if (backlogWrites.current > 0) return;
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
  }, [backlogReload, displayedDay]);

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
      timeoutMs: REQUEST_TIMEOUT_MS,
    })
      .then((payload) => {
        if (!active) return;
        // A write landed while the read was in flight; its result is newer.
        if (seq !== weekSeq.current) return;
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
  // down. A week for another range is never written under this one's key.
  useEffect(() => {
    if (!week || week.start !== weekStartKey) return;
    if (weekStatus !== 'ok') return;
    if (!writeWeekSnapshot(week)) setWeekStatus('not-cached');
  }, [week, weekStartKey, weekStatus]);

  // The month reads only while its tab is open, one read for the whole grid.
  // Like the week, a read that started before a write is dropped.
  useEffect(() => {
    if (view !== 'month') return;
    let active = true;
    const controller = new AbortController();
    const seq = monthSeq.current;
    setMonthStatus('loading');

    fetchMonth(monthKey, {
      signal: controller.signal,
      timeoutMs: REQUEST_TIMEOUT_MS,
    })
      .then((payload) => {
        if (!active) return;
        if (seq !== monthSeq.current) return;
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
  }, [view, monthKey, monthReload]);

  // A month is cached whole, keyed by its own month, so a cold start draws it.
  useEffect(() => {
    if (!month || month.month !== monthKey) return;
    if (monthStatus !== 'ok') return;
    if (!writeMonthSnapshot(month)) setMonthStatus('not-cached');
  }, [month, monthKey, monthStatus]);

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

    fetchDay(displayedDay, { signal: controller.signal, timeoutMs: REQUEST_TIMEOUT_MS })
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

  // A reload must not outlive the day it was asking about, or the page.
  useEffect(() => {
    return () => {
      reloadRef.current?.abort();
      reloadRef.current = null;
    };
  }, [displayedDay]);

  const runSessionWrite = useCallback(
    (action: 'start' | 'stop', blockId: string) => {
      setSessionBusy(action);
      setSessionError(null);
      mutated.current = true;
      writeSeq.current += 1;

      const write = action === 'start' ? startSession(blockId) : stopSession(blockId);
      write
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
        })
        .catch((error) => {
          setStatus(isRefused(error) ? 'rejected' : 'offline');
          // The service says why: a session already running, nothing to stop.
          const detail =
            error instanceof DayRequestError && error.detail ? ` · ${error.detail}` : '';
          setSessionError(`${action === 'start' ? 'not started' : 'not stopped'}${detail}`);
          if (isRefused(error)) reload();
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
      request: { title: string; interruptId: string },
      answer?: { resolution: InterruptResolution; startMin?: number },
    ) => {
      if (urgentInFlight.current) return;
      urgentInFlight.current = true;
      const fromSheet = answer !== undefined;
      if (fromSheet) {
        setInterruptBusy(true);
        setInterruptError(null);
        backlogWrites.current += 1;
      } else {
        setQuickBusy(true);
        setQuickError(null);
        backlogWrites.current += 1;
      }
      mutated.current = true;
      writeSeq.current += 1;

      startUrgent({
        title: request.title,
        interruptId: request.interruptId,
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
          backlogWrites.current = Math.max(0, backlogWrites.current - 1);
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
  const handleQuickStart = useCallback(() => {
    const title = quickTitle.trim();
    if (title.length === 0 || quickBusy || interrupt !== null) return;
    runUrgent({ title, interruptId: newInterruptId() });
  }, [interrupt, quickBusy, quickTitle, runUrgent]);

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
    const resolved = resolveCurrentState(blocks, openSession, nowMinutes, known);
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
      if (sessionBusy !== null) return;
      // One current item: a second start is answered by the service with a
      // refusal, which the strip shows. The quick-start line is the way to take
      // over deliberately; this page never resolves it silently.
      const isRunning = present.openSession?.blockId === block.id;
      runSessionWrite(isRunning ? 'stop' : 'start', block.id);
    },
    [runSessionWrite, present.openSession, sessionBusy],
  );

  // The strip's keyboard path: stop what is running, or start the block that
  // covers this moment. It says nothing about a block it cannot name.
  const toggleCurrent = useCallback(() => {
    if (sessionBusy !== null) return;
    if (present.openSession) {
      runSessionWrite('stop', present.openSession.blockId);
      return;
    }
    if (present.named) runSessionWrite('start', present.named.id);
  }, [present.named, present.openSession, runSessionWrite, sessionBusy]);

  // S anywhere on the page, so the strip's advertised shortcut exists; `/`
  // opens this day's note. A title or a note being typed owns the keys, and a
  // block inside the grid handles S itself and marks the event handled before
  // it reaches here.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.defaultPrevented) return;

      const target = event.target;
      if (target instanceof HTMLElement) {
        const tag = target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        if (target.isContentEditable) return;
      }

      if (event.key === '/') {
        event.preventDefault();
        openNote(displayedDay);
        return;
      }

      // W switches between the day and the week. The header tabs are buttons, so
      // the keyboard path exists without the shortcut; this only saves the reach.
      if (event.key === 'w' || event.key === 'W') {
        event.preventDefault();
        setView((current) => (current === 'week' ? 'day' : 'week'));
        return;
      }

      // M reaches the month grid the same way.
      if (event.key === 'm' || event.key === 'M') {
        event.preventDefault();
        setView((current) => (current === 'month' ? 'day' : 'month'));
        return;
      }

      // The backlog is a disclosure, so its toggle is a button; B reaches the
      // same button without a mouse. The panel moves focus itself.
      if (event.key === 'b' || event.key === 'B') {
        event.preventDefault();
        setBacklogOpen((open) => !open);
        return;
      }

      // H is the habits rail's way in and out, like B and L for their panels.
      if (event.key === 'h' || event.key === 'H') {
        event.preventDefault();
        if (habitsOpen) closeHabits();
        else setHabitsOpen(true);
        return;
      }

      // L is the log's way in from anywhere the page is not being typed on.
      // Closing by the same key puts focus back on the button, like the x.
      if (event.key === 'l' || event.key === 'L') {
        event.preventDefault();
        if (logOpen) closeLog();
        else setLogOpen(true);
        return;
      }

      if (event.key !== 's' && event.key !== 'S') return;

      // Nothing the strip can act on: the key does nothing at all.
      if (!present.openSession && !present.named) return;
      event.preventDefault();
      toggleCurrent();
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    closeHabits,
    closeLog,
    displayedDay,
    habitsOpen,
    logOpen,
    openNote,
    present.named,
    present.openSession,
    toggleCurrent,
  ]);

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
        return created;
      } catch (error) {
        // The grid keeps its local draft; the block stays on screen.
        setStatus(isRefused(error) ? 'rejected' : 'offline');
        return null;
      }
    },
    [displayedDay, updateBlocks],
  );

  const handlePatch = useCallback(
    (id: string, patch: BlockPatch) => {
      mutated.current = true;
      writeSeq.current += 1;
      updateBlocks((blocks) =>
        blocks.map((block) => {
          if (block.id !== id) return block;
          return {
            ...block,
            ...(patch.startMin !== undefined ? { startMin: patch.startMin } : {}),
            ...(patch.endMin !== undefined ? { endMin: patch.endMin } : {}),
            ...(patch.title !== undefined ? { title: patch.title } : {}),
          };
        }),
      );

      patchBlock(id, patch)
        .then((updated) => {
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
        })
        .catch((error) => {
          // The change stays where the person put it, marked on the block.
          setUnsavedIds((previous) => new Set(previous).add(id));
          setStatus(isRefused(error) ? 'rejected' : 'offline');
        });
    },
    [updateBlocks],
  );

  // One tick at a time in appearance, but each cell is independent: the flip is
  // local at once, and the service's own surface replaces it. A refused tick
  // stays on screen, marked, exactly like a refused block move.
  const handleHabitTick = useCallback((habitId: string, day: string, ticked: boolean) => {
    habitsWrites.current += 1;
    setHabitsWriting(true);
    setUnsavedHabitDays((previous) => new Set(previous).add(day));
    setHabits((previous) => (previous ? applyTick(previous, habitId, day, ticked) : previous));

    tickHabit({ habitId, day, ticked })
      .then((payload) => {
        setHabits(payload);
        setHabitsStatus('ok');
        setUnsavedHabitDays((previous) => {
          if (!previous.has(day)) return previous;
          const next = new Set(previous);
          next.delete(day);
          return next;
        });
      })
      .catch((error) => {
        setHabitsStatus(ideaFailureStatus(error));
        // The flip stays on screen, marked: the service refused or did not
        // answer, and pretending it saved would be a lie about the record.
      })
      .finally(() => {
        habitsWrites.current = Math.max(0, habitsWrites.current - 1);
        setHabitsWriting(false);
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
    async (input: { title: string; body: string }): Promise<IdeaWriteResult> => {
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

      // Show the change at once, then let the service's idea replace it.
      setPendingIdeaWrites((count) => count + 1);
      setIdeas((previous) => {
        if (!previous) return previous;
        const current = previous.find((idea) => idea.id === id);
        if (!current) return previous;
        return replaceIdea(previous, applyIdeaPatch(current, patch));
      });

      try {
        const updated = await patchIdeaRequest(id, patch);
        if (ideaWriteSeq.current.get(id) === seq) {
          setIdeas((previous) => replaceIdea(previous ?? [], updated));
          setUnsavedIdeaIds((previous) => {
            if (!previous.has(id)) return previous;
            const next = new Set(previous);
            next.delete(id);
            return next;
          });
          setIdeasStatus('ok');
          ensureIdeasRead();
        }
        return { ok: true, value: updated };
      } catch (error) {
        if (ideaWriteSeq.current.get(id) === seq) {
          // The change stays on screen, marked, until a later write succeeds.
          setUnsavedIdeaIds((previous) => new Set(previous).add(id));
          setIdeasStatus(ideaFailureStatus(error));
        }

        const gone = error instanceof DayRequestError && error.status === 404;
        return {
          ok: false,
          detail: gone
            ? 'That idea no longer exists.'
            : isRefused(error)
              ? failureDetail(error, 'The change was refused.')
              : 'The service did not answer. Nothing was saved.',
        };
      } finally {
        setPendingIdeaWrites((count) => Math.max(0, count - 1));
      }
    },
    [ensureIdeasRead],
  );

  // Picking an idea names the day it lands on. The day view always picks onto
  // the day it shows; the week board picks onto the column the person chose.
  const pickIdeaOn = useCallback(
    async (id: string, day: string): Promise<IdeaWriteResult> => {
      mutated.current = true;
      writeSeq.current += 1;
      const ideaSeq = ideaWriteSeq.current.get(id) ?? 0;
      try {
        const picked = await pickIdeaRequest(id, { day });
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

  const handlePickIdea = useCallback(
    (id: string) => pickIdeaOn(id, displayedDay),
    [displayedDay, pickIdeaOn],
  );

  const applyBacklogItem = useCallback((item: BacklogItem) => {
    setBacklog((previous) => replaceBacklogItem(previous ?? [], item));
  }, []);

  /** One place for the three verb answers, so a refusal reads the same way. */
  const backlogWrite = useCallback(
    async (write: () => Promise<BacklogItem>): Promise<BacklogWriteResult> => {
      backlogWrites.current += 1;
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
      } finally {
        backlogWrites.current = Math.max(0, backlogWrites.current - 1);
      }
    },
    [applyBacklogItem],
  );

  const handleBacklogNote = useCallback(
    (id: string, note: string) => backlogWrite(() => saveBacklogNote(id, note)),
    [backlogWrite],
  );

  const handleBacklogDoneLate = useCallback(
    (id: string) => backlogWrite(() => completeBacklogItemLate(id)),
    [backlogWrite],
  );

  const handleBacklogDrop = useCallback(
    (id: string, reason: string) => backlogWrite(() => dropBacklogItem(id, reason)),
    [backlogWrite],
  );

  // A reschedule creates a block, so it is not only a backlog write: if the
  // chosen day is the day on screen, the new block joins the grid at once.
  const handleBacklogReschedule = useCallback(
    async (id: string, day: string): Promise<BacklogWriteResult> => {
      backlogWrites.current += 1;
      mutated.current = true;
      writeSeq.current += 1;
      try {
        const result = await rescheduleBacklogItem(id, { day });
        applyBacklogItem(result.item);
        if (result.block.day === displayedDay) {
          updateBlocks((blocks) =>
            blocks.some((block) => block.id === result.block.id)
              ? blocks
              : [...blocks, result.block],
          );
        }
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
      } finally {
        backlogWrites.current = Math.max(0, backlogWrites.current - 1);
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
        setWeek((previous) =>
          previous && previous.start === weekStartKey
            ? applyBlockMove(previous, id, toDay, moved)
            : previous,
        );

        const onThisDay = visiblePlan?.blocks.some((block) => block.id === id) ?? false;
        if (toDay === displayedDay || onThisDay) {
          updateBlocks((blocks) => {
            const others = blocks.filter((block) => block.id !== id);
            return toDay === displayedDay ? [...others, moved] : others;
          });
        }

        setWeekStatus('ok');
        return { ok: true, value: moved };
      } catch (error) {
        return weekFailure(error, 'The block was not moved.');
      }
    },
    [displayedDay, updateBlocks, visiblePlan, weekFailure, weekStartKey],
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
        if (to === displayedDay && result.blocks.length > 0) {
          updateBlocks((blocks) => [...blocks, ...result.blocks]);
        }
        setWeekStatus('ok');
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
        setWeekReload((count) => count + 1);
      }
      return result;
    },
    [pickIdeaOn],
  );

  const retryWeek = useCallback(() => {
    setWeekReload((count) => count + 1);
  }, []);

  const closeIdeas = useCallback(() => {
    setIdeasOpen(false);
    ideasToggleRef.current?.focus();
  }, []);

  const label = useMemo(() => {
    const { start } = dayBounds(displayedDay);
    return { weekday: WEEKDAY.format(start), rest: DAY_MONTH.format(start) };
  }, [displayedDay]);

  // Between 00:00 and 05:00 the wall clock names the next calendar date while
  // the page is still on yesterday's day. The header says which day it is.
  const ambiguousDay = now.getHours() < DAY_START_HOUR;
  const sealed = visiblePlan?.sealed === true;

  // Alerts run on the plan the page already draws — read from the service, or
  // from the cache when it is down — and on the local ledger of what already
  // fired. No new timer, no second clock, no network of its own.
  const alerts = useAlerts({
    day: displayedDay,
    plan: visiblePlan,
    sealed,
    now,
    onStart: (blockId) => {
      if (present.openSession?.blockId === blockId) return;
      runSessionWrite('start', blockId);
    },
  });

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
  const canStart = present.state !== 'current' && present.named !== null && !sealed;

  // Planned against worked, from the same plan the grid draws. Before the first
  // read (and with no cache) the day is unknown, and the stat says so instead of
  // claiming zero.
  const dayStats = visiblePlan?.stats ?? null;
  const plannedLabel = dayStats ? formatDuration(dayStats.plannedMinutes) : '—';
  const workedLabel = dayStats ? formatDuration(dayStats.workedMinutes) : '—';

  return (
    <main className="page">
      <header className="page-header">
        <h1 className="page-title">
          {label.weekday} <span>{label.rest}</span>
        </h1>
        {ambiguousDay ? (
          <p className="day-note">
            past midnight · still {label.weekday} {label.rest} until 05:00
          </p>
        ) : null}
        <span className="clock mono" aria-label="Local time">
          {clockLabel(now)}
        </span>
        <p className="day-stats mono" data-state={dayStats ? 'ready' : 'loading'}>
          <span>
            planned <span className="day-stats-value">{plannedLabel}</span>
          </span>
          <span>
            worked <span className="day-stats-value">{workedLabel}</span>
          </span>
        </p>
        <div className="header-actions">
          {/* Two views of the same facts. The day keeps its grid and its scroll
              while the week is open, so switching back changes nothing. */}
          <div className="view-tabs" role="group" aria-label="View" ref={viewTabsRef}>
            <button
              type="button"
              className="view-tab"
              aria-pressed={view === 'day'}
              onClick={() => setView('day')}
            >
              Day
            </button>
            <button
              type="button"
              className="view-tab"
              aria-pressed={view === 'week'}
              aria-keyshortcuts="w"
              title="The week's plan (w)"
              onClick={() => setView('week')}
            >
              Week
            </button>
            <button
              type="button"
              className="view-tab"
              aria-pressed={view === 'month'}
              aria-keyshortcuts="m"
              title="The month at a glance (m)"
              onClick={() => setView('month')}
            >
              Month
            </button>
          </div>
          {sealed ? (
            <p className="status-mark sealed-mark" role="status">
              <span className="status-dot" aria-hidden="true" />
              sealed · read only
            </p>
          ) : null}
          {status !== 'ok' ? (
            <p className="status-mark" role="status">
              <span className="status-dot" aria-hidden="true" />
              {STATUS_MARK[status]}
            </p>
          ) : null}
          {/* The month grid reaches the same drawer through `openNote(day)`; the
              header button is the keyboard-first way in from the day view. */}
          <button
            type="button"
            className="note-open"
            onClick={() => openNote(displayedDay)}
            aria-expanded={noteDay !== null}
            aria-controls="note-drawer"
            aria-keyshortcuts="/"
            title="Note for this day (/)"
          >
            Note
          </button>
          <button
            type="button"
            ref={logToggleRef}
            className="log-toggle"
            aria-expanded={logOpen}
            aria-controls={logOpen ? 'log-drawer' : undefined}
            aria-keyshortcuts="l"
            title="This day's log (l)"
            onClick={() => (logOpen ? closeLog() : setLogOpen(true))}
          >
            Log
          </button>
          <button
            type="button"
            ref={ideasToggleRef}
            className="ideas-toggle"
            aria-expanded={ideasOpen}
            aria-controls={ideasOpen ? 'ideas-panel' : undefined}
            onClick={() => setIdeasOpen((open) => !open)}
          >
            Ideas
            {ideas ? ` · ${countOpen(ideas)} open` : ''}
          </button>
          <button
            type="button"
            ref={habitsToggleRef}
            className="habits-toggle"
            aria-expanded={habitsOpen}
            aria-controls={habitsOpen ? 'habits-panel' : undefined}
            aria-keyshortcuts="h"
            title="Habits and the streak (h)"
            onClick={() => (habitsOpen ? closeHabits() : setHabitsOpen(true))}
          >
            Habits
            {habits && habits.streak.current > 0 ? ` · ${habits.streak.current}` : ''}
          </button>
        </div>
      </header>

      {view === 'day' ? (
        <>
          <CurrentStrip
            state={present.state}
            loading={visiblePlan === null && status === 'ok'}
            title={stripTitle}
            windowLabel={stripWindow}
            note={stripNote}
            queued={present.state === 'current' ? present.queued : null}
            elapsed={present.state === 'current' ? present.elapsed : null}
            busy={sessionBusy}
            error={sessionError}
            canStart={canStart}
            onStart={() => {
              if (present.named) toggleSession(present.named);
            }}
            onStop={() => {
              const running = present.openSession?.blockId;
              if (running) runSessionWrite('stop', running);
            }}
          />

          {/* The permanent quick-start line: an interruption is one line of
              typing and Enter, and any answer about the displaced work is
              recorded. */}
          <QuickStart
            title={quickTitle}
            busy={quickBusy || interrupt !== null}
            error={quickError}
            inputRef={quickInputRef}
            onTitleChange={(value) => {
              setQuickTitle(value);
              if (quickError) setQuickError(null);
            }}
            onStart={handleQuickStart}
          />
        </>
      ) : null}

      {/* An alert is about the day's blocks, not about which view is open. It
          stays mounted above both, so planning the week never swallows one. */}
      <AlertBanner alerts={alerts} />
      <AlertsPanel alerts={alerts} offline={status === 'offline'} />

      <div className="page-body" hidden={view !== 'day'} aria-hidden={view !== 'day'}>
        <div className="day-scroll" ref={scrollRef}>
          <DayGrid
            day={displayedDay}
            blocks={visiblePlan?.blocks ?? []}
            nowMinutes={nowMinutes}
            unsavedIds={unsavedIds}
            runningId={present.openSession?.blockId ?? null}
            elapsed={present.elapsed}
            sealed={sealed}
            onToggleSession={toggleSession}
            onCreate={handleCreate}
            onPatch={handlePatch}
          >
            <NowLine minutes={nowMinutes} />
          </DayGrid>
        </div>

        {habitsOpen ? (
          <HabitsPanel
            payload={habits}
            status={habitsStatus}
            unsavedDays={unsavedHabitDays}
            busy={habitsWriting}
            onTick={handleHabitTick}
            onCreate={handleCreateHabit}
            onRetire={handleRetireHabit}
            onRetry={retryHabits}
          />
        ) : null}

        {ideasOpen ? (
          <IdeasPanel
            day={displayedDay}
            sealed={sealed}
            ideas={ideas}
            status={ideasStatus}
            unsavedIds={unsavedIdeaIds}
            onCreate={handleCreateIdea}
            onPatch={handlePatchIdea}
            onPick={handlePickIdea}
            onRetry={retryIdeas}
            onClose={closeIdeas}
          />
        ) : null}

        {logOpen ? (
          <LogDrawer key={displayedDay} day={displayedDay} onClose={closeLog} />
        ) : null}

        {noteDay ? (
          <NoteDrawer day={noteDay} onClose={() => setNoteDay(null)} />
        ) : null}
      </div>

      {/* The week: seven columns of the same day projections, the twin bar
          planned against worked, and the backlog pinned beside them. The day
          view stays mounted above, so its scroll and its draft survive. */}
      {view === 'month' ? (
        <MonthBoard
          boardRef={monthRef}
          month={boardMonth}
          hasRead={readMonth !== null}
          status={monthStatus}
          today={displayedDay}
          currentWeekStart={weekStartKey}
          onPrevMonth={() => setMonthAnchor((anchor) => shiftMonth(anchor, -1))}
          onNextMonth={() => setMonthAnchor((anchor) => shiftMonth(anchor, 1))}
          onThisMonth={() => setMonthAnchor(displayedDay)}
          onBackToDay={() => setView('day')}
          onRetry={() => setMonthReload((count) => count + 1)}
          onOpenDay={(day) => {
            setView('day');
            openNote(day);
          }}
        />
      ) : null}

      {view === 'week' ? (
        <div className="page-body week-body">
          <WeekBoard
            boardRef={weekRef}
            week={boardWeek}
            hasRead={readWeek !== null}
            status={weekStatus}
            today={displayedDay}
            now={now}
            ideas={ideas}
            ideasStatus={ideasStatus}
            backlog={backlog}
            backlogStatus={backlogStatus}
            onBackToDay={() => setView('day')}
            onPrevWeek={() => setWeekAnchor((anchor) => shiftWeek(anchor, -1))}
            onNextWeek={() => setWeekAnchor((anchor) => shiftWeek(anchor, 1))}
            onThisWeek={() => setWeekAnchor(displayedDay)}
            onRetry={retryWeek}
            onMoveBlock={handleWeekMove}
            onCopyPlan={handleWeekCopy}
            onRescheduleBacklog={handleWeekReschedule}
            onRetryBacklog={retryBacklog}
            onPickIdea={handleWeekPickIdea}
          />
        </div>
      ) : null}

      {/* Bottom-left, collapsed to a count and the oldest age. It sits above
          the grid, not in the flow, so opening it never moves the day. The
          week board carries its own strip, so this one waits with the day. */}
      {view === 'day' ? (
        <BacklogPanel
          items={backlog}
          status={backlogStatus}
          now={now}
          today={displayedDay}
          open={backlogOpen}
          onToggle={() => setBacklogOpen((open) => !open)}
          onNote={handleBacklogNote}
          onReschedule={handleBacklogReschedule}
          onDoneLate={handleBacklogDoneLate}
          onDrop={handleBacklogDrop}
          onRetry={retryBacklog}
          focusNoteId={backlogFocusId}
          onNoteFocused={clearBacklogFocus}
        />
      ) : null}

      {/* The service's question, not the page's. Cancel closes it without a
          request, so no event and no state change. */}
      {interrupt ? (
        <InterruptSheet
          prompt={interrupt}
          busy={interruptBusy}
          error={interruptError}
          onResolve={resolveInterruption}
          onCancel={cancelInterruption}
        />
      ) : null}
    </main>
  );
}
