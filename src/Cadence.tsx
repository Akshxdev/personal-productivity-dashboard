import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';
import {
  DayRequestError,
  createNote,
  fetchNotes,
  type Idea,
  type IdeaPatch,
} from './api';
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@ui-sdk/react/dialog';
import {
  SegmentedControl,
  SegmentedControlItem,
} from '@ui-sdk/react/segmented-control';
import type { IdeasStatus } from './IdeasPanel';
import { FieldHint } from './app/FieldHint';
import {
  cardListAction,
  formatGlobalShortcutKeys,
  isEditableTarget,
} from './app/keyboard';
import {
  CADENCE_FILTERS,
  CADENCE_RANGES,
  DEFAULT_CADENCE_RANGE,
  NOTE_SORTS,
  addIdeaTagDraft,
  cadenceDays,
  cadenceIdeaQueue,
  captureIdea,
  countKind,
  entryTags,
  ideaEntries,
  ideaExcerpt,
  noteEntries,
  noteLines,
  openQueueNumbers,
  relativeDayTag,
  shortDayLabel,
  sortEntries,
  widenRange,
  type CadenceEntry,
  type CadenceFilter,
  type CadenceRange,
  type NoteSort,
} from './cadence';
import { addDays, dayOf, isDayKey } from '../service/day.mjs';
import { validateRange } from '../service/blocks.mjs';
import {
  CANDIDATE_DURATION_MINUTES,
  CANDIDATE_FIRST_START_MIN,
  MAX_TAG_LENGTH,
} from '../service/ideas.mjs';
import {
  currentQuarterMinute,
  moveInQueue,
  type IdeaListWriteResult,
  type IdeaWriteResult,
} from './ideas';
import { formatDayMinutes, minutesFromClock } from './time';

/**
 * Cadence: one page for every Note and every Idea (#23).
 *
 * Two parallel columns, notes on the left and ideas on the right, divided like
 * the rest of the product: each half keeps its own header, its own capture line
 * and its own empty, reading and error state, because the two halves fail
 * separately. Notes and ideas are each grouped by the day they belong to,
 * newest first, with a count on the day. Ideas keep the queue's numbering
 * (Q1 is the first slot) while the archive reads them newest first, so the
 * number on an idea here is the number the Ideas panel shows for it. Each
 * column carries its own Today / Week / All range, so the notes can open on
 * today while the ideas still read as the whole queue; a range narrows the
 * list under it and never the capture line above it.
 *
 * `CadenceView` is the page and holds only what a page owns - the query, the
 * filter, the tag and the capture fields - so it renders from a list it is
 * given. `Cadence` reads the two facts the archive is made of: the notes
 * projection (`GET /api/notes`, the same table the drawer reads one day from)
 * and the ideas list the shell already read. Writes go through the shell's
 * handlers or the note service, never a second copy of the record.
 *
 * Reading waits until the page is actually open. The archive is the most
 * expensive read on the page - the whole log - and it must never stand between
 * the person and the day at boot. It also re-reads when the record grows, so a
 * note edited beside the archive (or in another tab) is in the list it is on.
 */

type NotesStatus = 'loading' | 'ready' | 'unread';

interface Notice {
  ok: boolean;
  text: string;
}

export interface CadenceViewProps {
  entries: readonly CadenceEntry[];
  notesStatus: NotesStatus;
  ideasStatus: IdeasStatus;
  /** Ideas whose last write was refused; each is marked not saved. */
  unsavedIds?: ReadonlySet<string> | undefined;
  /** Pick an open idea into the chosen day and optional start time. */
  onPickIdea?:
    | ((id: string, options?: { day?: string; startMin?: number }) => Promise<IdeaWriteResult>)
    | undefined;
  /** Patch an idea's status (mark done, drop, reopen). */
  onPatchIdea?: ((id: string, patch: IdeaPatch) => Promise<IdeaWriteResult>) | undefined;
  /** Move an idea in the queue; one write carrying the whole order. */
  onReorderIdeas?: ((order: string[]) => Promise<IdeaListWriteResult>) | undefined;
  /** Open one day's notes in the right sidebar. */
  onOpenDayNotes?: ((day: string) => void) | undefined;
  /** Open one individual note item in the centered modal. */
  onOpenNoteItem?: ((id: string) => void) | undefined;
  /** Legacy day opener used by the standalone manual sandbox. */
  onOpenDay?: ((day: string) => void) | undefined;
  /** Bump the shared revision after a committed note mutation. */
  onNoteMutated?: (() => void) | undefined;
  /** Jump to a day on the Day grid, from a pick chip. */
  onJumpToDay?: ((day: string) => void) | undefined;
  /** The day the Day surface currently shows; offered as a scheduling choice. */
  displayedDay?: string | undefined;
  /**
   * Queue an idea, tag included, in one write; the shell owns the list so the
   * rail and the archive agree.
   */
  onCreateIdea: (input: {
    title: string;
    body: string;
    tags?: string[];
  }) => Promise<IdeaWriteResult>;
  /** Re-read the ideas half after a failed read. */
  onRetryIdeas: () => void;
  /** Read the notes half again, after a write or a failed read. */
  onReloadNotes: () => void;
  /** Which slice opens; the page defaults to the whole archive. */
  initialFilter?: CadenceFilter;
  /** The range the notes column opens on; the archive opens on all of it. */
  initialNotesRange?: CadenceRange | undefined;
  /** The range the ideas column opens on; the archive opens on all of it. */
  initialIdeasRange?: CadenceRange | undefined;
  /** Whether done and dropped ideas open visible; closed by default. */
  initialShowCleared?: boolean | undefined;
  /**
   * The day-key today and this week are counted from. Defaults to the local
   * today, read again on every render so a page left open across midnight
   * names the new day. A test pins it so a range is a known window.
   */
  today?: string | undefined;
  /**
   * The search box, registered by whoever owns the `c` shortcut. It is
   * focused only by that shortcut - never by tab activation, so arrowing
   * through the tablist keeps its focus where the arrows put it.
   */
  searchRef?: RefObject<HTMLInputElement | null> | undefined;
  /** The page section itself, so a view change can land focus on it. */
  sectionRef?: RefObject<HTMLElement | null> | undefined;
}

const CLOCK = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit',
  minute: '2-digit',
});

function clock(iso: string): string {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? CLOCK.format(new Date(parsed)) : '';
}

function defaultIdeaScheduleClock(day: string, today: string): string {
  if (day !== today) return '09:00';
  const floor = Math.max(CANDIDATE_FIRST_START_MIN, currentQuarterMinute(new Date()));
  const clamped = Math.min(24 * 60 - CANDIDATE_DURATION_MINUTES, floor);
  return formatDayMinutes(clamped);
}

const IDEA_TIME_PRESETS = ['09:00', '11:00', '14:00', '16:00', '18:00'] as const;

/** Today's local day key, for the capture line's default date. */
function todayKey(): string {
  return dayOf(new Date());
}

function entriesWord(count: number): string {
  return count === 1 ? 'entry' : 'entries';
}

/** How a range is named inside a sentence: today, this week, or not at all. */
function rangeSuffix(range: CadenceRange): string {
  if (range === 'today') return ' today';
  if (range === 'week') return ' this week';
  return '';
}

/**
 * One column's range, as the segmented control the UI SDK ships: a radio
 * group with one tab stop and arrow-key movement, styled from its checked
 * item. The control names its column, so two of them never read as one.
 */
function RangeControl({
  label,
  value,
  onChange,
}: {
  label: string;
  value: CadenceRange;
  onChange: (range: CadenceRange) => void;
}) {
  return (
    <SegmentedControl
      aria-label={label}
      className="cadence-range"
      value={value}
      onValueChange={(next) => {
        if (next !== null) onChange(next);
      }}
    >
      {CADENCE_RANGES.map((option) => (
        <SegmentedControlItem
          key={option.value}
          value={option.value}
          className="cadence-range-item"
        >
          {option.label}
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}

/** True when the ideas half of the archive is a list this page can trust. */
export function ideasReadable(status: IdeasStatus): boolean {
  return status !== 'offline' && status !== 'bad-answer';
}

export interface ArchiveCountState {
  reading: boolean;
  /** Entries the query, the tag and the filter leave. */
  shown: number;
  /** Entries the archive holds at all, as far as it could be read. */
  total: number;
}

/**
 * The line beside the page title. It never claims an empty archive - the
 * column's empty state says that once - and makes no shown-of-total claim
 * while a half is still loading, because the total is not the archive's yet.
 */
export function archiveCount({ reading, shown, total }: ArchiveCountState): string {
  if (reading) return 'reading the record…';
  if (total === 0) return '';
  return `${shown} of ${total} ${entriesWord(total)}`;
}

/**
 * True while the archive is not fully answered. A half that is still loading
 * has not answered; neither has one whose read failed. Until both are in, the
 * entries in hand are a stale or partial total, so the count line says it is
 * reading instead of claiming a shown-of-total.
 */
export function archiveReading(notesStatus: NotesStatus, ideasStatus: IdeasStatus): boolean {
  return notesStatus !== 'ready' || ideasStatus === 'loading' || !ideasReadable(ideasStatus);
}

export interface ColumnRead {
  /** True when the half is loading and has nothing in hand yet. */
  reading: boolean;
  /** The sentence in place of a list, or null when the column has rows. */
  message: string | null;
  /** The failure line above what is still listed, or null. */
  warning: string | null;
}

/**
 * What the notes half owes for what it does and does not know. A half that
 * could not be read is never called empty: "No notes yet" is a claim about the
 * record, and this page may have no record to look at.
 */
export function noteColumnState(args: {
  status: NotesStatus;
  /** Note entries in hand, from this read or the last one. */
  held: number;
  /** Notes the query and the range leave. */
  shown: number;
  query: string;
  /** The column's range; the whole archive when not said. */
  range?: CadenceRange;
}): ColumnRead {
  const query = args.query.trim();
  const searching = query.length > 0;
  const range = args.range ?? DEFAULT_CADENCE_RANGE;
  const suffix = rangeSuffix(range);
  const reading = args.status === 'loading' && args.held === 0;
  const warning =
    args.status === 'unread' && args.held > 0
      ? 'The notes cannot be read here; this is the last read.'
      : null;
  let message: string | null = null;
  if (reading) message = 'Reading the notes…';
  else if (args.status === 'unread' && args.held === 0) {
    message = 'The notes cannot be read here.';
  } else if (args.shown === 0) {
    // A search with no match, a range with nothing in it and an archive with
    // nothing at all are three different facts and say so in three ways.
    message = searching
      ? `No notes match “${query}”${suffix}.`
      : args.held === 0
        ? 'No notes yet.'
        : range !== 'all'
          ? `No notes${suffix}.`
          : 'No notes yet.';
  }
  return { reading, message, warning };
}

/** What the ideas half owes; it also knows which tag is narrowing it. */
export function ideaColumnState(args: {
  status: IdeasStatus;
  held: number;
  shown: number;
  query: string;
  tag: string | null;
  /** The column's range; the whole archive when not said. */
  range?: CadenceRange;
  /** Cleared ideas hidden from the active list, if any. */
  clearedHidden?: number | undefined;
}): ColumnRead {
  const query = args.query.trim();
  const searching = query.length > 0;
  const range = args.range ?? DEFAULT_CADENCE_RANGE;
  const suffix = rangeSuffix(range);
  const readable = ideasReadable(args.status);
  const reading = args.status === 'loading' && args.held === 0;
  const warning =
    !readable && args.held > 0
      ? 'The ideas could not be read here; this is the last read.'
      : null;
  let message: string | null = null;
  if (reading) message = 'Reading the ideas…';
  else if (!readable && args.held === 0) message = 'The ideas cannot be read here.';
  else if (args.shown === 0) {
    message = searching
      ? `No ideas match “${query}”${suffix}.`
      : args.tag !== null
        ? `No ideas tagged “${args.tag}”${suffix}.`
        : args.held === 0
          ? 'No ideas yet.'
          : range !== 'all'
            ? `No ideas${suffix}.`
            : (args.clearedHidden ?? 0) > 0 && args.held === args.clearedHidden
              ? 'No open ideas.'
              : 'No ideas yet.';
  }
  return { reading, message, warning };
}

export function CadenceView({
  entries,
  notesStatus,
  ideasStatus,
  unsavedIds,
  onPickIdea,
  onPatchIdea,
  onReorderIdeas,
  onOpenDayNotes,
  onOpenNoteItem,
  onOpenDay,
  onNoteMutated,
  onJumpToDay,
  displayedDay: displayedDayProp,
  onCreateIdea,
  onRetryIdeas,
  onReloadNotes,
  initialFilter = 'all',
  initialNotesRange = DEFAULT_CADENCE_RANGE,
  initialIdeasRange = DEFAULT_CADENCE_RANGE,
  initialShowCleared = false,
  today: todayProp,
  searchRef: sharedSearchRef,
  sectionRef,
}: CadenceViewProps) {
  const today = todayProp ?? todayKey();
  const displayedDay = displayedDayProp ?? today;
  const initialNoteDay = isDayKey(today) ? today : todayKey();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<CadenceFilter>(initialFilter);
  const [notesRange, setNotesRange] = useState<CadenceRange>(initialNotesRange);
  const [noteSort, setNoteSort] = useState<NoteSort>('today-first');
  const [ideasRange, setIdeasRange] = useState<CadenceRange>(initialIdeasRange);
  const [tag, setTag] = useState<string | null>(null);
  const ownSearchRef = useRef<HTMLInputElement | null>(null);
  const searchRef = sharedSearchRef ?? ownSearchRef;
  const ownSectionRef = useRef<HTMLElement | null>(null);
  const sectionElRef = sectionRef ?? ownSectionRef;
  const cardRefs = useRef(new Map<string, HTMLElement>());
  const [activeCardKey, setActiveCardKey] = useState<string | null>(null);

  const [noteDay, setNoteDay] = useState(initialNoteDay);
  const [lastValidNoteDay, setLastValidNoteDay] = useState(initialNoteDay);
  const [noteTitleDraft, setNoteTitleDraft] = useState('');
  const [noteText, setNoteText] = useState('');
  const [noteBusy, setNoteBusy] = useState(false);
  const [noteNotice, setNoteNotice] = useState<Notice | null>(null);
  const effectiveNoteDay = isDayKey(noteDay) ? noteDay : lastValidNoteDay;
  const noteDayInvalid = !isDayKey(noteDay);

  const [ideaText, setIdeaText] = useState('');
  const [ideaTag, setIdeaTag] = useState('');
  const [ideaBusy, setIdeaBusy] = useState(false);
  const [ideaNotice, setIdeaNotice] = useState<Notice | null>(null);
  const [showDone, setShowDone] = useState(initialShowCleared);
  const [ideaActionId, setIdeaActionId] = useState<string | null>(null);
  const [markingScheduled, setMarkingScheduled] = useState(false);
  const [reordering, setReordering] = useState(false);
  const [dropForId, setDropForId] = useState<string | null>(null);
  const [dropReason, setDropReason] = useState('');
  const [scheduleEntry, setScheduleEntry] = useState<CadenceEntry | null>(null);
  const [scheduleDay, setScheduleDay] = useState(today);
  const [scheduleStart, setScheduleStart] = useState(() =>
    defaultIdeaScheduleClock(today, today),
  );
  const scheduleStartEditedRef = useRef(false);
  const [scheduleBusy, setScheduleBusy] = useState(false);
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  const [justMovedId, setJustMovedId] = useState<string | null>(null);
  const pendingMovePositionsRef = useRef<Map<string, number> | null>(null);
  const pendingMovedIdRef = useRef<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editBody, setEditBody] = useState('');
  const [editTags, setEditTags] = useState<string[]>([]);
  const [editTagDraft, setEditTagDraft] = useState('');
  const [editError, setEditError] = useState<string | null>(null);
  const [editSaving, setEditSaving] = useState(false);

  const tomorrow = isDayKey(today) ? addDays(today, 1) : null;
  const dayOptions = useMemo(() => {
    const options: { day: string; label: string }[] = [
      { day: today, label: 'Today' },
    ];
    if (tomorrow !== null) options.push({ day: tomorrow, label: 'Tomorrow' });
    if (
      displayedDay !== today &&
      displayedDay !== tomorrow &&
      isDayKey(displayedDay)
    ) {
      options.push({ day: displayedDay, label: shortDayLabel(displayedDay) });
    }
    return options;
  }, [displayedDay, today, tomorrow]);

  const noteDays = useMemo(
    () => cadenceDays(entries, { filter: 'notes', query, range: notesRange, today, noteSort }),
    [entries, query, notesRange, today, noteSort],
  );
  const activeIdeas = useMemo(
    () => entries.filter((entry) => entry.kind === 'idea' && entry.status === 'Open'),
    [entries],
  );
  const openQueueRanks = useMemo(() => openQueueNumbers(entries), [entries]);
  const clearedIdeas = useMemo(
    () => entries.filter((entry) => entry.kind === 'idea' && entry.status !== 'Open'),
    [entries],
  );
  const visibleIdeaPool = useMemo(
    () => (showDone ? clearedIdeas : activeIdeas),
    [activeIdeas, clearedIdeas, showDone],
  );
  const pickedOpenIdeas = useMemo(
    () => activeIdeas.filter((entry) => (entry.picksCount ?? 0) > 0),
    [activeIdeas],
  );
  const ideaQueue = useMemo(
    () =>
      cadenceIdeaQueue(visibleIdeaPool, {
        query,
        range: ideasRange,
        today,
        tag,
      }),
    [visibleIdeaPool, query, ideasRange, today, tag],
  );
  const openIdeaQueue = useMemo(
    () => ideaQueue.filter((entry) => entry.status === 'Open'),
    [ideaQueue],
  );
  const closedIdeaQueue = useMemo(
    () => ideaQueue.filter((entry) => entry.status !== 'Open'),
    [ideaQueue],
  );
  const visibleOpenIds = useMemo(
    () => openIdeaQueue.map((entry) => entry.id),
    [openIdeaQueue],
  );
  const ideaTags = useMemo(() => entryTags(visibleIdeaPool), [visibleIdeaPool]);
  const queueRefs = useMemo(
    () =>
      entries
        .filter((entry) => entry.kind === 'idea')
        .map((entry) => ({
          id: entry.id,
          qOrder: (entry.queue ?? 1) - 1,
          createdAt: entry.at,
        })),
    [entries],
  );

  // The archive cards in reading order: the notes column, then the ideas
  // column in queue order. J/K walk this list; E opens a note card. Idea
  // cards carry no E or X: the archive reads ideas, and editing or ticking
  // them happens on the card's own buttons.
  const visibleCards = useMemo(() => {
    const cards: { key: string; entry: CadenceEntry; kind: 'note' | 'idea' }[] = [];
    if (filter !== 'ideas') {
      for (const day of noteDays) {
        for (const entry of day.entries) cards.push({ key: `note:${entry.id}`, entry, kind: 'note' });
      }
    }
    if (filter !== 'notes') {
      for (const entry of ideaQueue) {
        cards.push({ key: `idea:${entry.id}`, entry, kind: 'idea' });
      }
    }
    return cards;
  }, [filter, noteDays, ideaQueue]);
  const visibleByKey = useMemo(
    () => new Map(visibleCards.map((card) => [card.key, card])),
    [visibleCards],
  );
  const tabbableCardKey =
    activeCardKey !== null && visibleByKey.has(activeCardKey)
      ? activeCardKey
      : (visibleCards[0]?.key ?? null);

  const notesShown = noteDays.reduce((total, day) => total + day.count, 0);
  const ideasShown = ideaQueue.length;
  const notesTotal = countKind(entries, 'note');
  const allIdeaCount = countKind(entries, 'idea');
  // Counts, tag pills and the count line describe the active view: done and
  // dropped ideas only join them while Show done is open.
  const ideasTotal = visibleIdeaPool.length;
  const clearedIdeaCount = clearedIdeas.length;
  const total = notesTotal + ideasTotal;
  const shown =
    filter === 'notes' ? notesShown : filter === 'ideas' ? ideasShown : notesShown + ideasShown;
  const reading = archiveReading(notesStatus, ideasStatus);
  const count = archiveCount({ reading, shown, total });
  const searching = query.trim().length > 0;
  const notesUnread = notesStatus === 'unread';
  const ideasOk = ideasReadable(ideasStatus);
  const notesRead = noteColumnState({
    status: notesStatus,
    held: notesTotal,
    shown: notesShown,
    query,
    range: notesRange,
  });
  const ideasRead = ideaColumnState({
    status: ideasStatus,
    held: allIdeaCount,
    shown: ideasShown,
    query,
    tag,
    range: ideasRange,
    clearedHidden: showDone ? 0 : clearedIdeaCount,
  });

  // Return from the Done archive to Queue if the last cleared item is reopened.
  useEffect(() => {
    if (showDone && clearedIdeas.length === 0) setShowDone(false);
  }, [showDone, clearedIdeas.length]);

  // A tag filter that outlives its last visible idea would hide the whole
  // column with no way back. When the tag is gone from the active tags, the
  // filter goes too.
  useEffect(() => {
    if (tag === null) return;
    if (ideaTags.some((entry) => entry.toLowerCase() === tag.toLowerCase())) return;
    setTag(null);
  }, [ideaTags, tag]);

  const addNote = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const title = noteTitleDraft.trim();
    const text = noteText.trim();
    if ((text.length === 0 && title.length === 0) || noteBusy) return;
    const day = effectiveNoteDay;
    if (!isDayKey(day)) {
      setNoteNotice({ ok: false, text: 'Choose a valid date for the note.' });
      return;
    }
    setNoteBusy(true);
    setNoteNotice(null);
    try {
      const created = await createNote({ day, title, markdown: text });
      const widened = widenRange(notesRange, created.date, today);
      if (widened !== notesRange) setNotesRange(widened);
      setNoteText('');
      setNoteTitleDraft('');
      setNoteNotice({ ok: true, text: `Added a note for ${day}.` });
      onReloadNotes();
      onNoteMutated?.();
    } catch (error) {
      setNoteNotice({
        ok: false,
        text:
          error instanceof DayRequestError && error.detail
            ? error.detail
            : 'The note could not be saved.',
      });
    } finally {
      setNoteBusy(false);
    }
  };

  const queueIdea = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const title = ideaText.trim();
    if (title.length === 0 || ideaBusy) return;
    setIdeaBusy(true);
    setIdeaNotice(null);
    const result = await captureIdea(
      { text: ideaText, tag: ideaTag },
      { create: (input) => onCreateIdea(input) },
    );
    if (result.ok) {
      setIdeaText('');
      setIdeaTag('');
    } else {
      // The words and the tag stay: the same capture can be sent again.
      setIdeaNotice({ ok: false, text: result.detail });
    }
    setIdeaBusy(false);
  };

  const busyWriting =
    ideaActionId !== null ||
    markingScheduled ||
    reordering ||
    editSaving ||
    scheduleBusy;

  const openScheduleModal = (entry: CadenceEntry) => {
    const initialDay = isDayKey(today) ? today : todayKey();
    setScheduleEntry(entry);
    setScheduleDay(initialDay);
    setScheduleStart(defaultIdeaScheduleClock(initialDay, today));
    scheduleStartEditedRef.current = false;
    setScheduleError(null);
    setIdeaNotice(null);
  };

  const closeScheduleModal = () => {
    if (scheduleBusy) return;
    setScheduleEntry(null);
    setScheduleError(null);
  };

  const selectScheduleDay = (nextDay: string) => {
    setScheduleDay(nextDay);
    if (!scheduleStartEditedRef.current) {
      setScheduleStart(defaultIdeaScheduleClock(nextDay, today));
    }
    if (scheduleError) setScheduleError(null);
  };

  const submitSchedule = async (
    entry: CadenceEntry,
    day: string,
    startMin?: number,
  ) => {
    if (!onPickIdea || busyWriting) return;
    if (!isDayKey(day)) {
      setScheduleError('Choose a valid date.');
      return;
    }
    const before = new Set((entry.picks ?? []).map((pick) => pick.blockId));
    setScheduleBusy(true);
    setIdeaActionId(entry.id);
    setScheduleError(null);
    setIdeaNotice(null);
    try {
      const result = await onPickIdea(
        entry.id,
        startMin === undefined ? { day } : { day, startMin },
      );
      if (!result.ok) {
        setScheduleError(result.detail);
        return;
      }
      const landed = result.value.picks.find((pick) => !before.has(pick.blockId));
      const target = landed
        ? `${shortDayLabel(landed.day)} · ${formatDayMinutes(landed.startMin)}`
        : startMin !== undefined
          ? `${shortDayLabel(day)} · ${formatDayMinutes(startMin)}`
          : shortDayLabel(day);
      setScheduleEntry(null);
      setScheduleError(null);
      setIdeaNotice({
        ok: true,
        text: `Scheduled “${entry.title}” for ${target}.`,
      });
    } finally {
      setScheduleBusy(false);
      setIdeaActionId(null);
    }
  };

  const onScheduleFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!scheduleEntry) return;
    const startMin = minutesFromClock(scheduleStart);
    if (startMin === null) {
      setScheduleError('Pick a start time.');
      return;
    }
    const range = validateRange(startMin, startMin + CANDIDATE_DURATION_MINUTES);
    if (!range.ok) {
      setScheduleError(range.detail);
      return;
    }
    void submitSchedule(scheduleEntry, scheduleDay, range.value.startMin);
  };

  const writeIdea = async (
    entry: CadenceEntry,
    run: () => Promise<IdeaWriteResult>,
    okText: string,
  ) => {
    if (busyWriting) return;
    setIdeaActionId(entry.id);
    setIdeaNotice(null);
    try {
      const result = await run();
      setIdeaNotice(
        result.ok ? { ok: true, text: okText } : { ok: false, text: result.detail },
      );
    } finally {
      setIdeaActionId(null);
    }
  };

  const markDoneIdea = (entry: CadenceEntry) => {
    if (!onPatchIdea) return;
    void writeIdea(
      entry,
      () => onPatchIdea(entry.id, { status: 'done' }),
      `Marked “${entry.title}” done.`,
    );
  };

  const reopenIdea = (entry: CadenceEntry) => {
    if (!onPatchIdea) return;
    void writeIdea(
      entry,
      () => onPatchIdea(entry.id, { status: 'open' }),
      `Reopened “${entry.title}”.`,
    );
  };

  useLayoutEffect(() => {
    const previous = pendingMovePositionsRef.current;
    const movedId = pendingMovedIdRef.current;
    if (!previous) return;
    pendingMovePositionsRef.current = null;
    pendingMovedIdRef.current = null;

    const reducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (!reducedMotion) {
      for (const entry of openIdeaQueue) {
        const beforeTop = previous.get(entry.id);
        const element = cardRefs.current.get(`idea:${entry.id}`);
        if (beforeTop === undefined || !element) continue;
        const dy = beforeTop - element.getBoundingClientRect().top;
        if (Math.abs(dy) < 1) continue;
        if (typeof element.animate === 'function') {
          element.animate(
            [
              { transform: `translate3d(0, ${dy}px, 0)` },
              { transform: 'translate3d(0, 0, 0)' },
            ],
            {
              duration: 220,
              easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
            },
          );
        }
      }
    }

    if (movedId) {
      setJustMovedId(movedId);
    }
  }, [openIdeaQueue]);

  useEffect(() => {
    if (justMovedId === null) return;
    const timer = window.setTimeout(() => setJustMovedId(null), 360);
    return () => window.clearTimeout(timer);
  }, [justMovedId]);

  const moveIdea = async (entry: CadenceEntry, delta: -1 | 1) => {
    if (!onReorderIdeas || reordering) return;
    const order = moveInQueue(queueRefs, entry.id, delta, visibleOpenIds);
    if (order === null) return;
    const snapshot = new Map<string, number>();
    for (const openEntry of openIdeaQueue) {
      const element = cardRefs.current.get(`idea:${openEntry.id}`);
      if (element) snapshot.set(openEntry.id, element.getBoundingClientRect().top);
    }
    pendingMovePositionsRef.current = snapshot;
    pendingMovedIdRef.current = entry.id;
    setReordering(true);
    setIdeaNotice(null);
    try {
      const result = await onReorderIdeas(order);
      if (!result.ok) {
        pendingMovePositionsRef.current = null;
        pendingMovedIdRef.current = null;
      }
      setIdeaNotice(
        result.ok
          ? {
              ok: true,
              text: `Moved “${entry.title}” ${delta === -1 ? 'up' : 'down'} the queue.`,
            }
          : { ok: false, text: result.detail },
      );
    } finally {
      setReordering(false);
    }
  };

  const startEdit = (entry: CadenceEntry) => {
    setEditingId(entry.id);
    setEditTitle(entry.title);
    setEditBody(entry.text);
    setEditTags([...(entry.tags ?? [])]);
    setEditTagDraft('');
    setEditError(null);
    setDropForId(null);
    setIdeaNotice(null);
  };

  const cancelEdit = (entry: CadenceEntry) => {
    if (editSaving) return;
    setEditingId(null);
    setEditError(null);
    setEditTagDraft('');
    requestAnimationFrame(() => cardRefs.current.get(`idea:${entry.id}`)?.focus());
  };

  const addEditTag = () => {
    const merged = addIdeaTagDraft(editTags, editTagDraft);
    if (!merged.ok) {
      setEditError(merged.error);
      return;
    }
    setEditTags(merged.tags);
    setEditTagDraft('');
    setEditError(null);
  };

  const saveEdit = async (
    event: FormEvent<HTMLFormElement>,
    entry: CadenceEntry,
  ) => {
    event.preventDefault();
    if (!onPatchIdea || editSaving) return;
    const title = editTitle.trim();
    if (title.length === 0) {
      setEditError('An idea needs a title.');
      return;
    }
    const merged = addIdeaTagDraft(editTags, editTagDraft);
    if (!merged.ok) {
      setEditError(merged.error);
      return;
    }
    setEditSaving(true);
    setEditError(null);
    try {
      const result = await onPatchIdea(entry.id, {
        title,
        body: editBody.trim(),
        tags: merged.tags,
      });
      if (result.ok) {
        setEditingId(null);
        setEditTags(merged.tags);
        setEditTagDraft('');
        setIdeaNotice({ ok: true, text: `Saved “${title}”.` });
        requestAnimationFrame(() => cardRefs.current.get(`idea:${entry.id}`)?.focus());
      } else {
        setEditError(result.detail);
      }
    } finally {
      setEditSaving(false);
    }
  };

  const onEditKeyDown = (
    event: ReactKeyboardEvent<HTMLFormElement>,
    entry: CadenceEntry,
  ) => {
    if (event.key === 'Escape') {
      if (editSaving) return;
      event.preventDefault();
      event.stopPropagation();
      cancelEdit(entry);
      return;
    }
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      event.currentTarget.requestSubmit();
    }
  };

  const confirmDrop = async (
    event: FormEvent<HTMLFormElement>,
    entry: CadenceEntry,
  ) => {
    event.preventDefault();
    if (!onPatchIdea || ideaActionId !== null || markingScheduled) return;
    const reason = dropReason.trim();
    if (reason.length === 0) {
      setIdeaNotice({ ok: false, text: 'A drop reason is required.' });
      return;
    }
    setIdeaActionId(entry.id);
    setIdeaNotice(null);
    const result = await onPatchIdea(entry.id, { status: 'dropped', reason });
    if (result.ok) {
      setDropForId(null);
      setDropReason('');
      setIdeaNotice({ ok: true, text: `Dropped “${entry.title}”.` });
    } else {
      setIdeaNotice({ ok: false, text: result.detail });
    }
    setIdeaActionId(null);
  };

  const markScheduledDone = async () => {
    if (!onPatchIdea || markingScheduled || pickedOpenIdeas.length === 0) return;
    setMarkingScheduled(true);
    setIdeaNotice(null);
    let marked = 0;
    let failure: string | null = null;
    for (const entry of pickedOpenIdeas) {
      const result = await onPatchIdea(entry.id, { status: 'done' });
      if (result.ok) marked += 1;
      else {
        failure = result.detail;
        break;
      }
    }
    const word = marked === 1 ? 'idea' : 'ideas';
    if (failure !== null) {
      setIdeaNotice({
        ok: false,
        text:
          marked > 0
            ? `Marked ${marked} scheduled ${word} done; ${failure}`
            : failure,
      });
    } else {
      setIdeaNotice({ ok: true, text: `Marked ${marked} scheduled ${word} done.` });
    }
    setMarkingScheduled(false);
  };

  // J/K move between archive cards and E opens a note card, only from a
  // card and never from a field: the search and capture lines own their
  // letters, so a typed j is typing, not movement.
  const onCadenceKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    const target = event.target as HTMLElement;
    const action = cardListAction({
      key: event.key,
      inField: isEditableTarget(target),
      modified: event.ctrlKey || event.metaKey || event.altKey,
    });
    if (action === null || action === 'toggle-done') return;
    const card = target.closest<HTMLElement>('[data-cadence-card]');
    if (card === null) return;

    if (action === 'edit') {
      if (card.dataset.cadenceKind !== 'note') return;
      const found = visibleByKey.get(card.dataset.cadenceCard ?? '');
      if (!found) return;
      event.preventDefault();
      onOpenNoteItem?.(found.entry.id);
      return;
    }

    const cards = Array.from(
      sectionElRef.current?.querySelectorAll<HTMLElement>('[data-cadence-card]') ?? [],
    );
    const index = cards.indexOf(card);
    const destination = cards[index + (action === 'next' ? 1 : -1)];
    const destinationKey = destination?.dataset.cadenceCard;
    if (index < 0 || destinationKey === undefined) return;
    event.preventDefault();
    cardRefs.current.get(destinationKey)?.focus();
  };

  const clearSearch = () => {
    setQuery('');
    searchRef.current?.focus();
  };

  const renderIdeaCard = (entry: CadenceEntry) => {
    const excerpt = ideaExcerpt(entry.text);
    // A refused write keeps its value on the card; the mark is what stops
    // that value from reading as saved.
    const unsaved = unsavedIds?.has(entry.id) ?? false;
    const isOpen = entry.status === 'Open';
    const displayQueue = openQueueRanks.get(entry.id) ?? entry.queue;
    const picks = entry.picks ?? [];
    const busy = ideaActionId === entry.id;
    const dropOpen = dropForId === entry.id;
    const editing = editingId === entry.id;
    const openIndex = visibleOpenIds.indexOf(entry.id);
    const firstOpen = openIndex <= 0;
    const lastOpen = openIndex === visibleOpenIds.length - 1;
    const cardBusy = busy || reordering || markingScheduled || editSaving || scheduleBusy;

    return (
      <li className="cadence-idea" key={entry.id}>
        <article
          className="cadence-idea-card"
          data-unsaved={unsaved ? 'true' : undefined}
          data-status={entry.status ?? undefined}
          data-just-moved={justMovedId === entry.id ? 'true' : undefined}
          data-cadence-card={`idea:${entry.id}`}
          data-cadence-kind="idea"
          tabIndex={tabbableCardKey === `idea:${entry.id}` ? 0 : -1}
          aria-keyshortcuts="J K"
          aria-busy={busy || reordering || editSaving || undefined}
          ref={(element) => {
            if (element) cardRefs.current.set(`idea:${entry.id}`, element);
            else cardRefs.current.delete(`idea:${entry.id}`);
          }}
          onFocus={() => setActiveCardKey(`idea:${entry.id}`)}
        >
          <div className="cadence-idea-title-row">
            <div className="cadence-idea-head-main">
              {isOpen && displayQueue ? (
                <span className="cadence-idea-q">Q{displayQueue}</span>
              ) : null}
              <p className="cadence-idea-title">{entry.title}</p>
              {!isOpen && entry.status ? (
                <span className="cadence-idea-status">{entry.status}</span>
              ) : null}
              {(entry.tags ?? []).length > 0 || unsaved ? (
                <span className="cadence-idea-tags">
                  {(entry.tags ?? []).map((ideaTagName) => (
                    <span
                      className="cadence-idea-tag"
                      data-unsaved={unsaved ? 'true' : undefined}
                      key={ideaTagName}
                    >
                      {ideaTagName}
                    </span>
                  ))}
                  {unsaved ? (
                    <span className="cadence-idea-unsaved">not saved</span>
                  ) : null}
                </span>
              ) : null}
            </div>
            {!editing && isOpen && (onPatchIdea !== undefined || onReorderIdeas !== undefined) ? (
              <div className="cadence-idea-head-tools">
                {onReorderIdeas !== undefined ? (
                  <div
                    className="cadence-idea-move"
                    role="group"
                    aria-label={`Queue order for ${entry.title}`}
                  >
                    <button
                      type="button"
                      className="cadence-pane-action cadence-idea-move-button"
                      aria-label={`Move “${entry.title}” up the queue`}
                      title="Move up the queue"
                      disabled={cardBusy || firstOpen}
                      onClick={() => void moveIdea(entry, -1)}
                    >
                      <span aria-hidden="true">↑</span>
                    </button>
                    <button
                      type="button"
                      className="cadence-pane-action cadence-idea-move-button"
                      aria-label={`Move “${entry.title}” down the queue`}
                      title="Move down the queue"
                      disabled={cardBusy || lastOpen}
                      onClick={() => void moveIdea(entry, 1)}
                    >
                      <span aria-hidden="true">↓</span>
                    </button>
                  </div>
                ) : null}
                {onPatchIdea !== undefined ? (
                  <button
                    type="button"
                    className="cadence-pane-action cadence-idea-edit-open"
                    onClick={() => startEdit(entry)}
                    disabled={cardBusy}
                  >
                    Edit
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>

          {editing && isOpen ? (
            <form
              className="cadence-idea-edit"
              data-escape-handles="true"
              onSubmit={(event) => void saveEdit(event, entry)}
              onKeyDown={(event) => onEditKeyDown(event, entry)}
            >
              <label
                className="visually-hidden"
                htmlFor={`cadence-edit-title-${entry.id}`}
              >
                Title
              </label>
              <input
                id={`cadence-edit-title-${entry.id}`}
                className="cadence-idea-edit-input"
                value={editTitle}
                autoFocus
                disabled={editSaving}
                aria-describedby={`cadence-edit-keys-${entry.id}`}
                onChange={(event) => {
                  setEditTitle(event.target.value);
                  if (editError) setEditError(null);
                }}
              />
              <label
                className="visually-hidden"
                htmlFor={`cadence-edit-body-${entry.id}`}
              >
                Body
              </label>
              <textarea
                id={`cadence-edit-body-${entry.id}`}
                className="cadence-idea-edit-input cadence-idea-edit-body"
                value={editBody}
                rows={3}
                placeholder="Body (Markdown)"
                disabled={editSaving}
                aria-describedby={`cadence-edit-keys-${entry.id}`}
                onChange={(event) => {
                  setEditBody(event.target.value);
                  if (editError) setEditError(null);
                }}
              />
              <div
                className="cadence-idea-edit-tags"
                role="group"
                aria-label={`Tags for ${entry.title}`}
              >
                {editTags.map((tag) => (
                  <span className="cadence-edit-tag" key={tag}>
                    {tag}
                    <button
                      type="button"
                      className="cadence-edit-tag-remove"
                      aria-label={`Remove the tag ${tag}`}
                      disabled={editSaving}
                      onClick={() =>
                        setEditTags((previous) => previous.filter((item) => item !== tag))
                      }
                    >
                      <span aria-hidden="true">×</span>
                    </button>
                  </span>
                ))}
                <label
                  className="visually-hidden"
                  htmlFor={`cadence-edit-tag-${entry.id}`}
                >
                  Add a tag to {entry.title}
                </label>
                <input
                  id={`cadence-edit-tag-${entry.id}`}
                  className="cadence-idea-edit-tag-input"
                  value={editTagDraft}
                  placeholder="Add tag (comma or Enter)"
                  autoComplete="off"
                  disabled={editSaving}
                  onChange={(event) => {
                    setEditTagDraft(event.target.value);
                    if (editError) setEditError(null);
                  }}
                  onKeyDown={(event) => {
                    if (
                      event.key === ',' ||
                      (event.key === 'Enter' &&
                        !event.nativeEvent.isComposing &&
                        event.nativeEvent.keyCode !== 229 &&
                        !event.ctrlKey &&
                        !event.metaKey)
                    ) {
                      event.preventDefault();
                      event.stopPropagation();
                      addEditTag();
                    }
                  }}
                />
              </div>
              <FieldHint id={`cadence-edit-keys-${entry.id}`}>
                Ctrl+Enter saves. Esc cancels the edit without leaving Cadence.
              </FieldHint>
              {editError ? (
                <p className="cadence-idea-edit-error" role="alert">
                  {editError}
                </p>
              ) : null}
              <div className="cadence-idea-edit-actions">
                <button
                  type="submit"
                  className="cadence-pane-action"
                  disabled={editSaving}
                >
                  {editSaving ? 'Saving…' : 'Save'}
                </button>
                <button
                  type="button"
                  className="cadence-pane-action"
                  onClick={() => cancelEdit(entry)}
                  disabled={editSaving}
                >
                  Cancel
                </button>
              </div>
            </form>
          ) : (
            <>
              {excerpt.length > 0 ? (
                <p className="cadence-idea-text">{excerpt}</p>
              ) : null}
              {picks.length > 0 || (entry.picksCount ?? 0) > 0 || entry.dropReason || isOpen || onPatchIdea !== undefined ? (
                <footer className="cadence-idea-foot">
                  {picks.length > 0 ? (
                    <div
                      className="cadence-idea-picks"
                      role="group"
                      aria-label={`Scheduled slots for ${entry.title}`}
                    >
                      <span className="cadence-idea-picks-label">Scheduled</span>
                      {picks.map((pick) => {
                        const label = `${shortDayLabel(pick.day)} · ${formatDayMinutes(pick.startMin)}`;
                        return onJumpToDay !== undefined ? (
                          <button
                            key={pick.blockId}
                            type="button"
                            className="cadence-idea-pick"
                            onClick={() => onJumpToDay(pick.day)}
                            title={`Open ${pick.day} in the Day schedule`}
                          >
                            {label}
                          </button>
                        ) : (
                          <span key={pick.blockId} className="cadence-idea-pick">
                            {label}
                          </span>
                        );
                      })}
                    </div>
                  ) : (entry.picksCount ?? 0) > 0 ? (
                    <span className="cadence-idea-scheduled">
                      Scheduled ×{entry.picksCount}
                    </span>
                  ) : null}

                  {entry.dropReason ? (
                    <p className="cadence-idea-drop-reason">
                      Dropped: {entry.dropReason}
                    </p>
                  ) : null}

                  {isOpen ? (
                    onPickIdea !== undefined || onPatchIdea !== undefined ? (
                      <div className="cadence-idea-actions">
                        {onPickIdea !== undefined ? (
                          <button
                            type="button"
                            className="cadence-pane-action cadence-idea-schedule-open"
                            onClick={() => openScheduleModal(entry)}
                            disabled={cardBusy}
                          >
                            Schedule
                          </button>
                        ) : null}
                        {onPatchIdea !== undefined ? (
                          <>
                            <button
                              type="button"
                              className="cadence-pane-action"
                              onClick={() => markDoneIdea(entry)}
                              disabled={cardBusy}
                            >
                              Mark done
                            </button>
                            <button
                              type="button"
                              className="cadence-pane-action"
                              onClick={() => {
                                setDropForId(entry.id);
                                setDropReason('');
                                setIdeaNotice(null);
                              }}
                              disabled={cardBusy}
                            >
                              Drop
                            </button>
                          </>
                        ) : null}
                      </div>
                    ) : null
                  ) : onPatchIdea !== undefined ? (
                    <div className="cadence-idea-actions">
                      <button
                        type="button"
                        className="cadence-pane-action"
                        onClick={() => reopenIdea(entry)}
                        disabled={cardBusy}
                      >
                        Reopen
                      </button>
                    </div>
                  ) : null}

                  {dropOpen && onPatchIdea !== undefined ? (
                    <form
                      className="cadence-idea-drop"
                      onSubmit={(event) => void confirmDrop(event, entry)}
                    >
                      <label
                        className="visually-hidden"
                        htmlFor={`cadence-drop-${entry.id}`}
                      >
                        Drop reason
                      </label>
                      <input
                        id={`cadence-drop-${entry.id}`}
                        className="cadence-idea-drop-input"
                        value={dropReason}
                        placeholder="Why drop this idea?"
                        autoComplete="off"
                        disabled={busy}
                        onChange={(event) => setDropReason(event.target.value)}
                      />
                      <div className="cadence-idea-drop-actions">
                        <button
                          type="submit"
                          className="cadence-pane-action"
                          disabled={busy || dropReason.trim().length === 0}
                        >
                          Confirm drop
                        </button>
                        <button
                          type="button"
                          className="cadence-pane-action"
                          onClick={() => {
                            setDropForId(null);
                            setDropReason('');
                          }}
                          disabled={busy}
                        >
                          Cancel
                        </button>
                      </div>
                    </form>
                  ) : null}
                </footer>
              ) : null}
            </>
          )}
        </article>
      </li>
    );
  };

  return (
    <section
      className="cadence"
      aria-labelledby="cadence-title"
      ref={sectionElRef}
      tabIndex={-1}
      onKeyDown={onCadenceKeyDown}
    >
      <header className="cadence-head">
        <div className="cadence-head-title">
          <h2 className="cadence-title" id="cadence-title">
            Cadence
          </h2>
          {count.length > 0 ? (
            <p className="cadence-count" role="status">
              {count}
            </p>
          ) : null}
        </div>

        <div className="cadence-bar">
          <div className="cadence-search">
            <label className="visually-hidden" htmlFor="cadence-search-input">
              Search notes and ideas
            </label>
            <input
              ref={searchRef}
              id="cadence-search-input"
              className="cadence-search-input"
              type="search"
              value={query}
              placeholder="Search notes and ideas"
              aria-describedby="cadence-search-keys"
              onChange={(event) => setQuery(event.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
            <FieldHint id="cadence-search-keys">
              This box owns your typing: {formatGlobalShortcutKeys()} type here
              instead of acting on the page. Esc leaves the box.
            </FieldHint>
            {searching ? (
              <button type="button" className="cadence-clear" onClick={clearSearch}>
                Clear
              </button>
            ) : null}
          </div>

          <div className="cadence-filters" role="group" aria-label="Filter the archive">
            {CADENCE_FILTERS.map((option) => {
              const optionCount =
                option.value === 'notes'
                  ? notesTotal
                  : option.value === 'ideas'
                    ? ideasTotal
                    : total;
              return (
                <button
                  key={option.value}
                  type="button"
                  className="cadence-filter"
                  data-filter={option.value}
                  aria-pressed={filter === option.value}
                  onClick={() => setFilter(option.value)}
                >
                  {option.label}
                  {optionCount > 0 ? (
                    <span className="cadence-filter-count" aria-hidden="true">
                      {optionCount}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>
      </header>

      <div className="cadence-columns" data-layout={filter === 'all' ? 'two' : 'one'}>
        {filter === 'ideas' ? null : (
          <section
            className="cadence-column cadence-notes"
            aria-labelledby="cadence-notes-title"
          >
            <header className="cadence-column-head">
              <div className="cadence-column-title-group">
                <h3 className="cadence-column-title" id="cadence-notes-title">
                  Notes
                </h3>
                {/* Shown beside the title only while a range or the search
                    actually narrows this column: at the whole archive it
                    would only restate the Notes count on the filter above. */}
                {notesShown > 0 && notesShown !== notesTotal ? (
                  <span className="cadence-column-count">{notesShown}</span>
                ) : null}
              </div>
              <RangeControl
                label="Notes range"
                value={notesRange}
                onChange={setNotesRange}
              />
            </header>

            <div className="cadence-note-tools" role="group" aria-label="Sort notes">
              <span className="cadence-tools-label">Order</span>
              {NOTE_SORTS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  className="cadence-pane-action cadence-sort-pill"
                  aria-pressed={noteSort === option.value}
                  onClick={() => setNoteSort(option.value)}
                >
                  {option.label}
                </button>
              ))}
            </div>

            <form className="cadence-capture" onSubmit={addNote}>
              <label className="visually-hidden" htmlFor="cadence-note-title">
                Note title
              </label>
              <input
                id="cadence-note-title"
                className="cadence-capture-title"
                value={noteTitleDraft}
                placeholder="Title (optional)"
                autoComplete="off"
                aria-describedby="cadence-note-keys"
                onChange={(event) => setNoteTitleDraft(event.target.value)}
              />
              <label className="visually-hidden" htmlFor="cadence-note-text">
                Note text
              </label>
              <input
                id="cadence-note-text"
                className="cadence-capture-input"
                value={noteText}
                placeholder="Note for a day…"
                autoComplete="off"
                aria-describedby="cadence-note-keys"
                onChange={(event) => setNoteText(event.target.value)}
              />
              <label className="visually-hidden" htmlFor="cadence-note-day">
                Note date
              </label>
              <input
                id="cadence-note-day"
                className="cadence-capture-date"
                type="date"
                value={noteDay}
                aria-describedby={
                  noteDayInvalid ? 'cadence-note-keys cadence-note-date-hint' : 'cadence-note-keys'
                }
                onChange={(event) => {
                  const value = event.target.value;
                  setNoteDay(value);
                  if (isDayKey(value)) setLastValidNoteDay(value);
                }}
              />
              <button
                type="submit"
                className="cadence-capture-go"
                disabled={
                  noteBusy ||
                  (noteText.trim().length === 0 && noteTitleDraft.trim().length === 0)
                }
              >
                {noteBusy ? 'Adding…' : 'Add'}
              </button>
              <FieldHint id="cadence-note-keys">
                Enter adds a new note. Letters type here; Esc leaves the line.
              </FieldHint>
            </form>

            {noteDayInvalid ? (
              <p className="cadence-date-warn" id="cadence-note-date-hint" role="status">
                Date is incomplete — using {shortDayLabel(effectiveNoteDay)}.
                <button
                  type="button"
                  className="cadence-date-today"
                  onClick={() => {
                    setNoteDay(today);
                    setLastValidNoteDay(today);
                  }}
                >
                  Today
                </button>
              </p>
            ) : null}

            {noteNotice ? (
              <p className="cadence-notice" data-tone={noteNotice.ok ? 'ok' : 'bad'} role="status">
                {noteNotice.text}
              </p>
            ) : null}

            {notesRead.warning !== null ? (
              <p className="cadence-warn" role="status">
                {notesRead.warning}
                <button type="button" className="cadence-pane-action" onClick={onReloadNotes}>
                  Try again
                </button>
              </p>
            ) : null}

            {notesRead.reading ? (
              <div className="cadence-pane-reading" role="status">
                <p className="cadence-reading">{notesRead.message}</p>
                <div className="cadence-skeleton" aria-hidden="true">
                  <span className="cadence-skeleton-row" />
                  <span className="cadence-skeleton-row" />
                  <span className="cadence-skeleton-row" />
                </div>
              </div>
            ) : notesRead.message !== null ? (
              <div className="cadence-pane-state">
                <p className="cadence-pane-lead">{notesRead.message}</p>
                {notesUnread ? (
                  <button type="button" className="cadence-pane-action" onClick={onReloadNotes}>
                    Try again
                  </button>
                ) : searching ? null : notesRange !== 'all' && notesTotal > 0 ? (
                  <button
                    type="button"
                    className="cadence-pane-action"
                    onClick={() => setNotesRange('all')}
                  >
                    Show all notes
                  </button>
                ) : null}
                {/* No hint under the lead when the archive is simply empty:
                    the capture line directly above is the one action, and
                    pointing at it again said nothing new. */}
              </div>
            ) : (
              <ol className="cadence-note-days">
                {noteDays.map((day) => {
                  const relTag = relativeDayTag(day.day, today);
                  return (
                  <li className="cadence-note-day" key={day.day}>
                    <div className="cadence-note-day-head">
                      <h4 className="cadence-note-day-label">
                        {relTag ? (
                          <span
                            className="cadence-note-day-tag"
                            data-rel={relTag.toLowerCase()}
                          >
                            {relTag}
                          </span>
                        ) : null}
                        <time dateTime={day.day}>{day.label}</time>
                      </h4>
                      {/* No «N notes» beside the day: the cards directly
                          below are exactly that count, listed. */}
                      <button
                        type="button"
                        className="cadence-pane-action cadence-note-day-open"
                        onClick={() => (onOpenDayNotes ?? onOpenDay)?.(day.day)}
                      >
                        Open notes
                      </button>
                    </div>
                    <ol className="cadence-note-list">
                      {day.entries.map((entry) => {
                        const lines = noteLines(entry.text);
                        const bodyLines = entry.hasTitle === true ? lines : lines.slice(1);
                        const at = clock(entry.at);
                        return (
                          <li className="cadence-note" key={entry.id}>
                            <article
                              className="cadence-note-card"
                              data-cadence-card={`note:${entry.id}`}
                              data-cadence-kind="note"
                              tabIndex={tabbableCardKey === `note:${entry.id}` ? 0 : -1}
                              aria-keyshortcuts="J K E"
                              ref={(element) => {
                                if (element) cardRefs.current.set(`note:${entry.id}`, element);
                                else cardRefs.current.delete(`note:${entry.id}`);
                              }}
                              onFocus={() => setActiveCardKey(`note:${entry.id}`)}
                              onClick={() => onOpenNoteItem?.(entry.id)}
                              onKeyDown={(event) => {
                                if (event.target !== event.currentTarget) return;
                                if (event.key === 'Enter' || event.key === ' ') {
                                  event.preventDefault();
                                  onOpenNoteItem?.(entry.id);
                                }
                              }}
                            >
                              <div className="cadence-note-card-head">
                                <h5 className="cadence-note-title">{entry.title}</h5>
                                {at ? (
                                  <time className="cadence-note-time" dateTime={entry.at}>
                                    {at}
                                  </time>
                                ) : null}
                              </div>
                              {bodyLines.length > 0 ? (
                                <p className="cadence-note-text">{bodyLines.join('\n')}</p>
                              ) : null}
                              <footer className="cadence-note-foot">
                                <button
                                  type="button"
                                  className="cadence-pane-action cadence-idea-schedule-open cadence-note-open"
                                  title={`Open note: ${entry.title}`}
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    onOpenNoteItem?.(entry.id);
                                  }}
                                >
                                  Open note
                                </button>
                              </footer>
                            </article>
                          </li>
                        );
                      })}
                    </ol>
                  </li>
                  );
                })}
              </ol>
            )}
          </section>
        )}

        {filter === 'notes' ? null : (
          <section
            className="cadence-column cadence-ideas"
            aria-labelledby="cadence-ideas-title"
          >
            <header className="cadence-column-head">
              <div className="cadence-column-title-group">
                <h3 className="cadence-column-title" id="cadence-ideas-title">
                  Ideas
                </h3>
                {ideasShown > 0 && ideasShown !== ideasTotal ? (
                  <span className="cadence-column-count">{ideasShown}</span>
                ) : null}
              </div>
              <RangeControl
                label="Ideas range"
                value={ideasRange}
                onChange={setIdeasRange}
              />
            </header>

            {clearedIdeaCount > 0 ||
            (onPatchIdea !== undefined && pickedOpenIdeas.length > 0) ? (
              <div className="cadence-idea-tools" role="group" aria-label="Idea actions">
                {clearedIdeaCount > 0 ? (
                  <div className="cadence-idea-view" role="group" aria-label="Ideas view">
                    <button
                      type="button"
                      className="cadence-pane-action cadence-sort-pill"
                      aria-pressed={!showDone}
                      onClick={() => setShowDone(false)}
                    >
                      Queue ({activeIdeas.length})
                    </button>
                    <button
                      type="button"
                      className="cadence-pane-action cadence-cleared-toggle"
                      aria-pressed={showDone}
                      onClick={() => setShowDone(true)}
                    >
                      Done ({clearedIdeaCount})
                    </button>
                  </div>
                ) : null}
                {!showDone && onPatchIdea !== undefined && pickedOpenIdeas.length > 0 ? (
                  <button
                    type="button"
                    className="cadence-pane-action"
                    onClick={() => void markScheduledDone()}
                    disabled={markingScheduled}
                    title="Marks every open idea that has a scheduled block done. The blocks stay on your schedule."
                  >
                    {markingScheduled ? 'Marking…' : 'Mark scheduled done'}
                  </button>
                ) : null}
              </div>
            ) : null}

            {ideaTags.length > 0 ? (
              <div className="cadence-tags" role="group" aria-label="Filter ideas by tag">
                <button
                  type="button"
                  className="cadence-tag"
                  aria-pressed={tag === null}
                  onClick={() => setTag(null)}
                >
                  all
                </button>
                {ideaTags.map((ideaTagName) => (
                  <button
                    key={ideaTagName}
                    type="button"
                    className="cadence-tag"
                    aria-pressed={tag?.toLowerCase() === ideaTagName.toLowerCase()}
                    onClick={() =>
                      setTag(
                        tag?.toLowerCase() === ideaTagName.toLowerCase()
                          ? null
                          : ideaTagName,
                      )
                    }
                  >
                    {ideaTagName}
                  </button>
                ))}
              </div>
            ) : null}

            {showDone ? null : (
              <form className="cadence-capture" onSubmit={queueIdea}>
                <label className="visually-hidden" htmlFor="cadence-idea-text">
                  Idea text
                </label>
                <input
                  id="cadence-idea-text"
                  className="cadence-capture-input"
                  value={ideaText}
                  placeholder="Capture an idea…"
                  autoComplete="off"
                  aria-describedby="cadence-idea-keys"
                  onChange={(event) => setIdeaText(event.target.value)}
                />
                <label className="visually-hidden" htmlFor="cadence-idea-tag">
                  Idea tag
                </label>
                <input
                  id="cadence-idea-tag"
                  className="cadence-capture-tag"
                  value={ideaTag}
                  placeholder="tag"
                  list="cadence-tag-options"
                  autoComplete="off"
                  maxLength={MAX_TAG_LENGTH}
                  aria-describedby="cadence-idea-keys"
                  onChange={(event) => setIdeaTag(event.target.value)}
                />
                <datalist id="cadence-tag-options">
                  {ideaTags.map((ideaTagName) => (
                    <option key={ideaTagName} value={ideaTagName} />
                  ))}
                </datalist>
                <button
                  type="submit"
                  className="cadence-capture-go"
                  disabled={ideaBusy || ideaText.trim().length === 0}
                >
                  {ideaBusy ? 'Queueing…' : 'Queue'}
                </button>
                <FieldHint id="cadence-idea-keys">
                  Enter queues the idea. Letters type here; Esc leaves the line.
                </FieldHint>
              </form>
            )}

            {ideaNotice ? (
              <p className="cadence-notice" data-tone={ideaNotice.ok ? 'ok' : 'bad'} role="status">
                {ideaNotice.text}
              </p>
            ) : null}

            {ideasRead.warning !== null ? (
              <p className="cadence-warn" role="status">
                {ideasRead.warning}
                <button type="button" className="cadence-pane-action" onClick={onRetryIdeas}>
                  Try again
                </button>
              </p>
            ) : null}

            {ideasRead.reading ? (
              <div className="cadence-pane-reading" role="status">
                <p className="cadence-reading">{ideasRead.message}</p>
                <div className="cadence-skeleton" aria-hidden="true">
                  <span className="cadence-skeleton-row" />
                  <span className="cadence-skeleton-row" />
                  <span className="cadence-skeleton-row" />
                </div>
              </div>
            ) : ideasRead.message !== null ? (
              <div className="cadence-pane-state">
                <p className="cadence-pane-lead">{ideasRead.message}</p>
                {!ideasOk && ideasTotal === 0 ? (
                  <button type="button" className="cadence-pane-action" onClick={onRetryIdeas}>
                    Try again
                  </button>
                ) : searching ? null : tag !== null ? (
                  <button
                    type="button"
                    className="cadence-pane-action"
                    onClick={() => {
                      setTag(null);
                      setIdeasRange('all');
                    }}
                  >
                    Show all ideas
                  </button>
                ) : ideasRange !== 'all' && ideasTotal > 0 ? (
                  <button
                    type="button"
                    className="cadence-pane-action"
                    onClick={() => setIdeasRange('all')}
                  >
                    Show all ideas
                  </button>
                ) : null}
              </div>
            ) : (
              <ol className="cadence-idea-list">
                {(showDone ? closedIdeaQueue : openIdeaQueue).map(renderIdeaCard)}
              </ol>
            )}
          </section>
        )}
      </div>

      <Dialog
        open={scheduleEntry !== null}
        onOpenChange={(next) => {
          if (!next) closeScheduleModal();
        }}
      >
        <DialogBackdrop className="habits-dialog-backdrop" />
        {scheduleEntry ? (
          <DialogContent
            className="habits-dialog backlog-detail-dialog cadence-schedule-dialog"
            data-escape-handles="true"
          >
            <div className="habits-dialog-head">
              <DialogTitle className="habits-dialog-title">
                {scheduleEntry.title}
              </DialogTitle>
              <span className="cadence-idea-q mono">
                30m slot
              </span>
              <DialogClose
                className="habits-dialog-close"
                aria-label="Close"
                disabled={scheduleBusy}
              >
                ×
              </DialogClose>
            </div>
            <DialogDescription className="habits-dialog-desc backlog-detail-when">
              Pick a day and start time, or auto-slot into the next free 30-minute window.
            </DialogDescription>
            <div className="backlog-detail-body">
              <form
                className="backlog-reschedule"
                onSubmit={onScheduleFormSubmit}
                noValidate
              >
                <div className="backlog-presets-row">
                  <div
                    className="backlog-day-presets"
                    role="group"
                    aria-label="Quick day presets"
                  >
                    {dayOptions.map((option) => (
                      <button
                        key={option.day}
                        type="button"
                        className="backlog-preset-btn"
                        data-active={scheduleDay === option.day ? 'true' : undefined}
                        disabled={scheduleBusy}
                        onClick={() => selectScheduleDay(option.day)}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                  <div className="backlog-detail-quick-actions">
                    <button
                      type="button"
                      className="backlog-defer-btn"
                      disabled={scheduleBusy}
                      title="Places this idea into the first free 30-minute slot on the selected day"
                      onClick={() => void submitSchedule(scheduleEntry, scheduleDay)}
                    >
                      {scheduleBusy ? 'Finding slot…' : 'Auto-slot'}
                    </button>
                  </div>
                </div>
                <div className="backlog-reschedule-fields">
                  <div className="backlog-field-pair">
                    <label
                      className="backlog-verb-label"
                      htmlFor="cadence-schedule-modal-day"
                    >
                      Date
                    </label>
                    <input
                      id="cadence-schedule-modal-day"
                      className="backlog-day-input"
                      type="date"
                      value={scheduleDay}
                      required
                      disabled={scheduleBusy}
                      onChange={(event) => selectScheduleDay(event.target.value)}
                    />
                  </div>
                  <div className="backlog-field-pair">
                    <label
                      className="backlog-verb-label"
                      htmlFor="cadence-schedule-modal-start"
                    >
                      Start time
                    </label>
                    <input
                      id="cadence-schedule-modal-start"
                      className="backlog-start-input"
                      type="time"
                      step={900}
                      value={scheduleStart}
                      required
                      disabled={scheduleBusy}
                      onChange={(event) => {
                        scheduleStartEditedRef.current = true;
                        setScheduleStart(event.target.value);
                        if (scheduleError) setScheduleError(null);
                      }}
                    />
                  </div>
                </div>
                <div
                  className="backlog-time-presets"
                  role="group"
                  aria-label="Quick start times"
                >
                  {IDEA_TIME_PRESETS.map((slot) => (
                    <button
                      key={slot}
                      type="button"
                      className="backlog-time-chip"
                      data-active={scheduleStart === slot ? 'true' : undefined}
                      disabled={scheduleBusy}
                      onClick={() => {
                        scheduleStartEditedRef.current = true;
                        setScheduleStart(slot);
                        if (scheduleError) setScheduleError(null);
                      }}
                    >
                      {slot}
                    </button>
                  ))}
                </div>
                {scheduleError ? (
                  <p className="cadence-schedule-error" role="alert">
                    {scheduleError}
                  </p>
                ) : null}
                <div className="backlog-reschedule-actions">
                  <button
                    type="button"
                    className="backlog-drop-open"
                    disabled={scheduleBusy}
                    onClick={closeScheduleModal}
                  >
                    Cancel
                  </button>
                  <div className="backlog-reschedule-primary-group">
                    <button
                      type="submit"
                      className="panel-button backlog-schedule-primary motion-press"
                      disabled={scheduleBusy}
                    >
                      {scheduleBusy ? 'Scheduling…' : 'Schedule'}
                    </button>
                  </div>
                </div>
              </form>
            </div>
          </DialogContent>
        ) : null}
      </Dialog>
    </section>
  );
}

export interface CadenceProps {
  /** The ideas list the shell read; `null` before anything is known. */
  ideas: readonly Idea[] | null;
  ideasStatus: IdeasStatus;
  /** Ideas whose last write was refused; each is marked not saved. */
  unsavedIds?: ReadonlySet<string>;
  active?: boolean;
  /** Bumped when the record grows, so the archive re-reads. */
  revision?: number;
  today?: string | undefined;
  displayedDay?: string | undefined;
  onOpenDayNotes?: ((day: string) => void) | undefined;
  onOpenNoteItem?: ((id: string) => void) | undefined;
  onOpenDay?: ((day: string) => void) | undefined;
  onNoteMutated?: (() => void) | undefined;
  onJumpToDay?: ((day: string) => void) | undefined;
  onCreateIdea: (input: {
    title: string;
    body: string;
    tags?: string[];
  }) => Promise<IdeaWriteResult>;
  onPickIdea?:
    | ((id: string, options?: { day?: string; startMin?: number }) => Promise<IdeaWriteResult>)
    | undefined;
  onPatchIdea?: ((id: string, patch: IdeaPatch) => Promise<IdeaWriteResult>) | undefined;
  onReorderIdeas?: ((order: string[]) => Promise<IdeaListWriteResult>) | undefined;
  onRetryIdeas: () => void;
  /** The search box the `c` shortcut focuses; see `CadenceViewProps`. */
  searchRef?: RefObject<HTMLInputElement | null> | undefined;
  /** The page section, for focus on arrival; see `CadenceViewProps`. */
  sectionRef?: RefObject<HTMLElement | null> | undefined;
}

export function Cadence({
  ideas,
  ideasStatus,
  unsavedIds,
  active = false,
  revision = 0,
  today,
  displayedDay,
  onOpenDayNotes,
  onOpenNoteItem,
  onOpenDay,
  onNoteMutated,
  onJumpToDay,
  onCreateIdea,
  onPickIdea,
  onPatchIdea,
  onReorderIdeas,
  onRetryIdeas,
  searchRef,
  sectionRef,
}: CadenceProps) {
  const [notes, setNotes] = useState<CadenceEntry[] | null>(null);
  const notesRef = useRef(notes);
  notesRef.current = notes;
  const [notesStatus, setNotesStatus] = useState<NotesStatus>('loading');
  const [notesReload, setNotesReload] = useState(0);
  const readSeq = useRef(0);

  // The log is read when the page opens, not at boot, and read again whenever
  // the record grows while it is open.
  useEffect(() => {
    if (!active) return;
    const seq = readSeq.current + 1;
    readSeq.current = seq;
    if (notesRef.current === null) {
      setNotesStatus('loading');
    }

    fetchNotes()
      .then((listed) => {
        if (readSeq.current !== seq) return;
        setNotes(noteEntries(listed));
        setNotesStatus('ready');
      })
      .catch(() => {
        if (readSeq.current !== seq) return;
        // The archive keeps what it had rather than claiming it is empty: a
        // half that cannot be read is said plainly, never wiped to [].
        setNotesStatus('unread');
      });
  }, [active, revision, notesReload]);

  const entries = useMemo(
    () => sortEntries([...(notes ?? []), ...ideaEntries(ideas ?? [])]),
    [notes, ideas],
  );

  return (
    <CadenceView
      entries={entries}
      notesStatus={notesStatus}
      ideasStatus={ideasStatus}
      unsavedIds={unsavedIds}
      today={today}
      displayedDay={displayedDay}
      onOpenDayNotes={onOpenDayNotes}
      onOpenNoteItem={onOpenNoteItem}
      onOpenDay={onOpenDay}
      onNoteMutated={onNoteMutated}
      onJumpToDay={onJumpToDay}
      onCreateIdea={onCreateIdea}
      onPickIdea={onPickIdea}
      onPatchIdea={onPatchIdea}
      onReorderIdeas={onReorderIdeas}
      onRetryIdeas={onRetryIdeas}
      onReloadNotes={() => setNotesReload((count) => count + 1)}
      searchRef={searchRef}
      sectionRef={sectionRef}
    />
  );
}
