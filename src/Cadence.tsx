import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';
import { fetchNote, fetchNotes, saveNote, type Idea, type IdeaPatch } from './api';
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
  cadenceDays,
  captureIdea,
  captureNoteLine,
  countKind,
  entryTags,
  ideaEntries,
  ideaExcerpt,
  noteEntries,
  noteLines,
  sortEntries,
  type CadenceEntry,
  type CadenceFilter,
  type CadenceRange,
} from './cadence';
import { dayOf } from '../service/day.mjs';
import { MAX_TAG_LENGTH } from '../service/ideas.mjs';
import type { IdeaWriteResult } from './ideas';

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
  /** Pick an open idea into today's schedule. */
  onPickIdea?: ((id: string) => Promise<IdeaWriteResult>) | undefined;
  /** Patch an idea's status (clear, drop, reopen). */
  onPatchIdea?: ((id: string, patch: IdeaPatch) => Promise<IdeaWriteResult>) | undefined;
  /** Open a note's day in the drawer, from an entry. */
  onOpenDay: (day: string) => void;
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
  /** Whether cleared ideas open visible; closed by default. */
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
  onOpenDay,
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
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<CadenceFilter>(initialFilter);
  const [notesRange, setNotesRange] = useState<CadenceRange>(initialNotesRange);
  const [ideasRange, setIdeasRange] = useState<CadenceRange>(initialIdeasRange);
  const today = todayProp ?? todayKey();
  const [tag, setTag] = useState<string | null>(null);
  const ownSearchRef = useRef<HTMLInputElement | null>(null);
  const searchRef = sharedSearchRef ?? ownSearchRef;
  const ownSectionRef = useRef<HTMLElement | null>(null);
  const sectionElRef = sectionRef ?? ownSectionRef;
  const cardRefs = useRef(new Map<string, HTMLElement>());
  const [activeCardKey, setActiveCardKey] = useState<string | null>(null);

  const [noteDay, setNoteDay] = useState(todayKey);
  const [noteText, setNoteText] = useState('');
  const [noteBusy, setNoteBusy] = useState(false);
  const [noteNotice, setNoteNotice] = useState<Notice | null>(null);

  const [ideaText, setIdeaText] = useState('');
  const [ideaTag, setIdeaTag] = useState('');
  const [ideaBusy, setIdeaBusy] = useState(false);
  const [ideaNotice, setIdeaNotice] = useState<Notice | null>(null);
  const [showCleared, setShowCleared] = useState(initialShowCleared);
  const [ideaActionId, setIdeaActionId] = useState<string | null>(null);
  const [clearingScheduled, setClearingScheduled] = useState(false);
  const [dropForId, setDropForId] = useState<string | null>(null);
  const [dropReason, setDropReason] = useState('');

  const noteDays = useMemo(
    () => cadenceDays(entries, { filter: 'notes', query, range: notesRange, today }),
    [entries, query, notesRange, today],
  );
  const activeIdeas = useMemo(
    () => entries.filter((entry) => entry.kind === 'idea' && entry.status === 'Open'),
    [entries],
  );
  const clearedIdeas = useMemo(
    () => entries.filter((entry) => entry.kind === 'idea' && entry.status !== 'Open'),
    [entries],
  );
  const pickedOpenIdeas = useMemo(
    () => activeIdeas.filter((entry) => (entry.picksCount ?? 0) > 0),
    [activeIdeas],
  );
  const ideaDays = useMemo(
    () =>
      cadenceDays(showCleared ? [...activeIdeas, ...clearedIdeas] : activeIdeas, {
        filter: 'ideas',
        query,
        range: ideasRange,
        today,
        tag,
      }),
    [activeIdeas, clearedIdeas, showCleared, query, ideasRange, today, tag],
  );
  const ideaTags = useMemo(() => entryTags(entries), [entries]);

  // The archive cards in reading order: the notes column, then the ideas
  // column, newest first inside each day group. J/K walk this list; E opens
  // a note card. Idea cards carry no E or X: the archive reads ideas, and
  // editing or ticking them happens in Ideas, where those verbs live.
  const visibleCards = useMemo(() => {
    const cards: { key: string; entry: CadenceEntry; kind: 'note' | 'idea' }[] = [];
    if (filter !== 'ideas') {
      for (const day of noteDays) {
        for (const entry of day.entries) cards.push({ key: `note:${entry.id}`, entry, kind: 'note' });
      }
    }
    if (filter !== 'notes') {
      for (const day of ideaDays) {
        for (const entry of day.entries) cards.push({ key: `idea:${entry.id}`, entry, kind: 'idea' });
      }
    }
    return cards;
  }, [filter, noteDays, ideaDays]);
  const visibleByKey = useMemo(
    () => new Map(visibleCards.map((card) => [card.key, card])),
    [visibleCards],
  );
  const tabbableCardKey =
    activeCardKey !== null && visibleByKey.has(activeCardKey)
      ? activeCardKey
      : (visibleCards[0]?.key ?? null);

  const notesShown = noteDays.reduce((total, day) => total + day.count, 0);
  const ideasShown = ideaDays.reduce((total, day) => total + day.count, 0);
  const notesTotal = countKind(entries, 'note');
  const ideasTotal = countKind(entries, 'idea');
  const clearedIdeaCount = clearedIdeas.length;
  const total = entries.length;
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
    held: ideasTotal,
    shown: ideasShown,
    query,
    tag,
    range: ideasRange,
    clearedHidden: showCleared ? 0 : clearedIdeaCount,
  });

  // A tag filter that outlives its last idea would hide the whole column with
  // no way back. When the tag is gone from the archive, the filter goes too.
  useEffect(() => {
    if (tag === null) return;
    if (ideaTags.some((entry) => entry.toLowerCase() === tag.toLowerCase())) return;
    setTag(null);
  }, [ideaTags, tag]);

  const addNote = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = noteText.trim();
    if (text.length === 0 || noteDay.length === 0 || noteBusy) return;
    setNoteBusy(true);
    setNoteNotice(null);
    const result = await captureNoteLine(text, {
      read: () => fetchNote(noteDay),
      write: (markdown, baseUpdatedAt) => saveNote(noteDay, markdown, { baseUpdatedAt }),
    });
    if (result.ok) {
      setNoteText('');
      setNoteNotice({
        ok: true,
        text: result.merged
          ? `Added to the note for ${noteDay}, merged with a change made meanwhile.`
          : `Added to the note for ${noteDay}.`,
      });
      onReloadNotes();
    } else {
      // Nothing is overwritten on a refusal, and a conflict keeps the line on
      // screen so it can be retried against the record as it now stands.
      setNoteNotice({ ok: false, text: result.detail });
    }
    setNoteBusy(false);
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

  const writeIdea = async (
    entry: CadenceEntry,
    run: () => Promise<IdeaWriteResult>,
    okText: string,
  ) => {
    if (ideaActionId !== null || clearingScheduled) return;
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

  const scheduleIdea = (entry: CadenceEntry) => {
    if (!onPickIdea) return;
    void writeIdea(
      entry,
      () => onPickIdea(entry.id),
      `Scheduled “${entry.title}” for today.`,
    );
  };

  const clearIdea = (entry: CadenceEntry) => {
    if (!onPatchIdea) return;
    void writeIdea(
      entry,
      () => onPatchIdea(entry.id, { status: 'done' }),
      `Cleared “${entry.title}”.`,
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

  const confirmDrop = async (
    event: FormEvent<HTMLFormElement>,
    entry: CadenceEntry,
  ) => {
    event.preventDefault();
    if (!onPatchIdea || ideaActionId !== null) return;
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

  const clearScheduled = async () => {
    if (!onPatchIdea || clearingScheduled || pickedOpenIdeas.length === 0) return;
    setClearingScheduled(true);
    setIdeaNotice(null);
    let cleared = 0;
    let failure: string | null = null;
    for (const entry of pickedOpenIdeas) {
      const result = await onPatchIdea(entry.id, { status: 'done' });
      if (result.ok) cleared += 1;
      else {
        failure = result.detail;
        break;
      }
    }
    const word = cleared === 1 ? 'idea' : 'ideas';
    if (failure !== null) {
      setIdeaNotice({
        ok: false,
        text:
          cleared > 0
            ? `Cleared ${cleared} scheduled ${word}; ${failure}`
            : failure,
      });
    } else {
      setIdeaNotice({ ok: true, text: `Cleared ${cleared} scheduled ${word}.` });
    }
    setClearingScheduled(false);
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
      onOpenDay(found.entry.day);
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

            <form className="cadence-capture" onSubmit={addNote}>
              <label className="visually-hidden" htmlFor="cadence-note-text">
                Note text
              </label>
              <input
                id="cadence-note-text"
                className="cadence-capture-input"
                value={noteText}
                placeholder="Attach a note to a day…"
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
                aria-describedby="cadence-note-keys"
                onChange={(event) => setNoteDay(event.target.value)}
              />
              <button
                type="submit"
                className="cadence-capture-go"
                disabled={noteBusy || noteText.trim().length === 0 || noteDay.length === 0}
              >
                {noteBusy ? 'Adding…' : 'Add'}
              </button>
              <FieldHint id="cadence-note-keys">
                Enter adds the note. Letters type here; Esc leaves the line.
              </FieldHint>
            </form>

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
                {noteDays.map((day) => (
                  <li className="cadence-note-day" key={day.day}>
                    <div className="cadence-note-day-head">
                      <h4 className="cadence-note-day-label">
                        <time dateTime={day.day}>{day.label}</time>
                      </h4>
                      {/* No «N notes» beside the day: the cards directly
                          below are exactly that count, listed. */}
                    </div>
                    <ol className="cadence-note-list">
                      {day.entries.map((entry) => {
                        const bodyLines = noteLines(entry.text).slice(1);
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
                                  className="cadence-note-open"
                                  aria-label={`Open the note for ${day.label}`}
                                  onClick={() => onOpenDay(entry.day)}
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
                ))}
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
                {onPatchIdea !== undefined && pickedOpenIdeas.length > 0 ? (
                  <button
                    type="button"
                    className="cadence-pane-action"
                    onClick={() => void clearScheduled()}
                    disabled={clearingScheduled}
                  >
                    {clearingScheduled ? 'Clearing…' : 'Clear scheduled'}
                  </button>
                ) : null}
                {clearedIdeaCount > 0 ? (
                  <button
                    type="button"
                    className="cadence-pane-action cadence-cleared-toggle"
                    aria-pressed={showCleared}
                    onClick={() => setShowCleared((value) => !value)}
                  >
                    Show cleared ({clearedIdeaCount})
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
              <ol className="cadence-idea-days">
                {ideaDays.map((day) => (
                  <li className="cadence-idea-day" key={day.day}>
                    <div className="cadence-idea-day-head">
                      <h4 className="cadence-idea-day-label">
                        <time dateTime={day.day}>{day.label}</time>
                      </h4>
                      {/* No «N ideas» beside the day, as on the notes side:
                          the cards below are exactly that count, listed. */}
                    </div>
                    <ol className="cadence-idea-list">
                      {day.entries.map((entry) => {
                        const excerpt = ideaExcerpt(entry.text);
                        // A refused write keeps its value on the card; the mark is
                        // what stops that value from reading as saved.
                        const unsaved = unsavedIds?.has(entry.id) ?? false;
                        const isOpen = entry.status === 'Open';
                        const picks = entry.picksCount ?? 0;
                        const busy = ideaActionId === entry.id;
                        const dropOpen = dropForId === entry.id;
                        return (
                          <li className="cadence-idea" key={entry.id}>
                            <article
                              className="cadence-idea-card"
                              data-unsaved={unsaved ? 'true' : undefined}
                              data-cadence-card={`idea:${entry.id}`}
                              data-cadence-kind="idea"
                              tabIndex={tabbableCardKey === `idea:${entry.id}` ? 0 : -1}
                              aria-keyshortcuts="J K"
                              aria-busy={busy || undefined}
                              ref={(element) => {
                                if (element) cardRefs.current.set(`idea:${entry.id}`, element);
                                else cardRefs.current.delete(`idea:${entry.id}`);
                              }}
                              onFocus={() => setActiveCardKey(`idea:${entry.id}`)}
                            >
                              <p className="cadence-idea-title">{entry.title}</p>
                              {excerpt.length > 0 ? (
                                <p className="cadence-idea-text">{excerpt}</p>
                              ) : null}
                              <footer className="cadence-idea-foot">
                                <div className="cadence-idea-meta">
                                  {entry.queue ? (
                                    <span className="cadence-idea-q">Q{entry.queue}</span>
                                  ) : null}
                                  {entry.status && entry.status !== 'Open' ? (
                                    <span className="cadence-idea-status">{entry.status}</span>
                                  ) : null}
                                  {picks > 0 ? (
                                    <span className="cadence-idea-scheduled">
                                      scheduled ×{picks}
                                    </span>
                                  ) : null}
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
                                </div>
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
                                          className="cadence-pane-action"
                                          onClick={() => scheduleIdea(entry)}
                                          disabled={busy}
                                        >
                                          Schedule today
                                        </button>
                                      ) : null}
                                      {onPatchIdea !== undefined ? (
                                        <>
                                          <button
                                            type="button"
                                            className="cadence-pane-action"
                                            onClick={() => clearIdea(entry)}
                                            disabled={busy}
                                          >
                                            Clear
                                          </button>
                                          <button
                                            type="button"
                                            className="cadence-pane-action"
                                            onClick={() => {
                                              setDropForId(entry.id);
                                              setDropReason('');
                                              setIdeaNotice(null);
                                            }}
                                            disabled={busy}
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
                                      disabled={busy}
                                    >
                                      Reopen
                                    </button>
                                  </div>
                                ) : null}
                              </footer>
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
                                </form>
                              ) : null}
                            </article>
                          </li>
                        );
                      })}
                    </ol>
                  </li>
                ))}
              </ol>
            )}
          </section>
        )}
      </div>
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
  onOpenDay: (day: string) => void;
  onCreateIdea: (input: {
    title: string;
    body: string;
    tags?: string[];
  }) => Promise<IdeaWriteResult>;
  onPickIdea?: ((id: string) => Promise<IdeaWriteResult>) | undefined;
  onPatchIdea?: ((id: string, patch: IdeaPatch) => Promise<IdeaWriteResult>) | undefined;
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
  onOpenDay,
  onCreateIdea,
  onPickIdea,
  onPatchIdea,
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
      onOpenDay={onOpenDay}
      onCreateIdea={onCreateIdea}
      onPickIdea={onPickIdea}
      onPatchIdea={onPatchIdea}
      onRetryIdeas={onRetryIdeas}
      onReloadNotes={() => setNotesReload((count) => count + 1)}
      searchRef={searchRef}
      sectionRef={sectionRef}
    />
  );
}
