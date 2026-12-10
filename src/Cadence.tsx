import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { fetchNotes, type Idea } from './api';
import type { IdeasStatus } from './IdeasPanel';
import {
  CADENCE_FILTERS,
  cadenceDays,
  countKind,
  ideaEntries,
  ideaExcerpt,
  noteEntries,
  noteExcerpt,
  sortEntries,
  type CadenceEntry,
  type CadenceFilter,
} from './cadence';
import { formatDayKey } from './time';

/**
 * Cadence: one page for every Note and every Idea (#23).
 *
 * The page has two halves, like the rest of the product. `CadenceView` is the
 * page and holds only what a page owns — the query and the filter — so it
 * renders from a list it is given. `Cadence` reads the two facts the archive is
 * made of: the notes projection (`GET /api/notes`, the same table the drawer
 * reads one day from) and the ideas list the shell already read.
 *
 * Reading waits until the page is actually open. The archive is the most
 * expensive read on the page — the whole log — and it must never stand between
 * the person and the day at boot. It also re-reads when the record grows, so a
 * note edited beside the archive (or in another tab) is in the list it is on.
 *
 * Every state is written, and each state says only what is known: reading,
 * unread (a half of the archive cannot be reached here), nothing yet, nothing
 * matching, and the filtered list.
 */

type NotesStatus = 'loading' | 'ready' | 'unread';

export interface CadenceViewProps {
  entries: readonly CadenceEntry[];
  notesStatus: NotesStatus;
  ideasStatus: IdeasStatus;
  /** Open a note's day in the drawer, from an entry. */
  onOpenDay: (day: string) => void;
  /**
   * The search box, registered by whoever owns the `c` shortcut. It is
   * focused only by that shortcut — never by tab activation, so arrowing
   * through the tablist keeps its focus where the arrows put it.
   */
  searchRef?: RefObject<HTMLInputElement | null> | undefined;
}

const CLOCK = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit',
  minute: '2-digit',
});

function clock(iso: string): string {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? CLOCK.format(new Date(parsed)) : '';
}

const EMPTY: Record<CadenceFilter, string> = {
  all: 'No notes and no ideas yet.',
  notes: 'No notes yet.',
  ideas: 'No ideas yet.',
};

function entriesWord(count: number): string {
  return count === 1 ? 'entry' : 'entries';
}

/** True when the ideas half of the archive is a list this page can trust. */
export function ideasReadable(status: IdeasStatus): boolean {
  return status !== 'offline' && status !== 'bad-answer';
}

export interface ArchiveState {
  filter: CadenceFilter;
  query: string;
  reading: boolean;
  notesUnread: boolean;
  ideasOk: boolean;
  /** Entries the filter and the query leave; zero means the list is empty. */
  shown: number;
  /** Entries the archive holds at all, as far as it could be read. */
  total: number;
}

export interface ArchiveStatus {
  /** The head's count line. */
  count: string;
  /** What could not be read, or null when the whole archive answered. */
  warning: string | null;
  /** The sentence in place of an empty list, or null when the list has rows. */
  empty: string | null;
}

/**
 * The archive's three sentences, from what is actually known. A half that could
 * not be read is never described as empty: "No notes yet" is a claim about the
 * record, and this page may have no record to look at.
 */
export function archiveStatus(state: ArchiveState): ArchiveStatus {
  const { filter, query, reading, notesUnread, ideasOk, shown, total } = state;
  const searching = query.trim().length > 0;

  // While either half is still loading, `shown`/`total` describe only the
  // half that answered, so no shown-of-total claim is made until both have.
  const count = reading
    ? 'reading the record…'
    : total > 0
      ? `${shown} of ${total} ${entriesWord(total)}`
      : !notesUnread && ideasOk
        ? 'nothing archived yet'
        : 'not everything here could be read';

  let warning: string | null = null;
  if (notesUnread && ideasOk) {
    warning =
      'The notes cannot be read here, so the notes are missing. Ideas are still listed.';
  } else if (notesUnread) {
    warning =
      'The notes cannot be read here, so the notes are missing, and the ideas could not be read either.';
  } else if (!ideasOk) {
    warning = 'The ideas could not be read, so the list is missing them.';
  }

  let empty: string | null = null;
  if (shown === 0 && !reading) {
    if (searching) {
      empty = `Nothing matches “${query.trim()}”.`;
      if (notesUnread || !ideasOk) empty += ' Part of the archive cannot be read here.';
    } else if (filter === 'notes' && notesUnread) {
      empty = 'The notes cannot be read here, so there is nothing to show.';
    } else if (filter === 'ideas' && !ideasOk) {
      empty = 'The ideas cannot be read here, so there is nothing to show.';
    } else if (filter === 'all' && notesUnread && !ideasOk) {
      empty = 'Neither the notes nor the ideas can be read here.';
    } else if (notesUnread) {
      empty = 'The notes cannot be read here, and no ideas are archived yet.';
    } else if (!ideasOk) {
      empty = 'The ideas cannot be read here, and no notes are archived yet.';
    } else {
      empty = EMPTY[filter];
    }
  }

  return { count, warning, empty };
}

export function CadenceView({ entries, notesStatus, ideasStatus, onOpenDay, searchRef: sharedSearchRef }: CadenceViewProps) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<CadenceFilter>('all');
  const ownSearchRef = useRef<HTMLInputElement | null>(null);
  const searchRef = sharedSearchRef ?? ownSearchRef;

  const days = useMemo(() => cadenceDays(entries, { filter, query }), [entries, filter, query]);
  const shown = days.reduce((total, day) => total + day.count, 0);
  const notes = countKind(entries, 'note');
  const ideas = countKind(entries, 'idea');

  const status = archiveStatus({
    filter,
    query,
    reading: notesStatus === 'loading' || ideasStatus === 'loading',
    notesUnread: notesStatus === 'unread',
    ideasOk: ideasReadable(ideasStatus),
    shown,
    total: entries.length,
  });

  return (
    <section className="cadence" aria-labelledby="cadence-title">
      <header className="cadence-head">
        <h2 className="cadence-title" id="cadence-title">
          Cadence
        </h2>
        <p className="cadence-count" role="status">
          {status.count}
        </p>
      </header>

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
            onChange={(event) => setQuery(event.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
          {query.trim().length > 0 ? (
            <button
              type="button"
              className="cadence-clear"
              onClick={() => {
                setQuery('');
                searchRef.current?.focus();
              }}
            >
              Clear
            </button>
          ) : null}
        </div>

        <div className="cadence-filters" role="group" aria-label="Filter the archive">
          {CADENCE_FILTERS.map((option) => (
            <button
              key={option.value}
              type="button"
              className="cadence-filter"
              data-filter={option.value}
              aria-pressed={filter === option.value}
              onClick={() => setFilter(option.value)}
            >
              {option.label}
              <span className="cadence-filter-count" aria-hidden="true">
                {option.value === 'notes'
                  ? notes
                  : option.value === 'ideas'
                    ? ideas
                    : entries.length}
              </span>
            </button>
          ))}
        </div>
      </div>

      {status.warning ? (
        <p className="cadence-warn" role="status">
          {status.warning}
        </p>
      ) : null}
      {notesStatus === 'loading' || ideasStatus === 'loading' ? (
        <p className="cadence-reading" role="status">
          Reading the record…
        </p>
      ) : null}

      {status.empty !== null ? (
        <p className="cadence-empty">{status.empty}</p>
      ) : (
        <ol className="cadence-days">
          {days.map((day) => (
            <li className="cadence-day" key={day.day}>
              <div className="cadence-day-head">
                <h3 className="cadence-day-label">
                  <time dateTime={day.day}>{day.label}</time>
                </h3>
                <span className="cadence-day-count">
                  {day.count} {day.count === 1 ? 'entry' : 'entries'}
                </span>
              </div>

              <ol className="cadence-entries">
                {day.entries.map((entry) => {
                  // A note's first block is its title, so the excerpt is the
                  // rest. An idea has its title beside the body: its first line
                  // is body text, and skipping it would hide a one-line idea.
                  const excerpt =
                    entry.kind === 'note' ? noteExcerpt(entry.text) : ideaExcerpt(entry.text);
                  const at = clock(entry.at);
                  return (
                    <li className="cadence-entry" key={`${entry.kind}-${entry.id}`} data-kind={entry.kind}>
                      <div className="cadence-entry-head">
                        <span className="cadence-chip">
                          {entry.kind === 'note' ? 'Note' : 'Idea'}
                        </span>
                        {entry.status ? (
                          <span className="cadence-status">{entry.status}</span>
                        ) : null}
                        {at ? (
                          <time className="cadence-time" dateTime={entry.at}>
                            {at}
                          </time>
                        ) : null}
                      </div>
                      <h4 className="cadence-entry-title">{entry.title}</h4>
                      {excerpt.length > 0 ? (
                        <p className="cadence-entry-text">{excerpt}</p>
                      ) : null}
                      {entry.kind === 'note' ? (
                        <button
                          type="button"
                          className="cadence-open"
                          onClick={() => onOpenDay(entry.day)}
                        >
                          Open the note for {formatDayKey(entry.day)}
                        </button>
                      ) : null}
                    </li>
                  );
                })}
              </ol>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

export interface CadenceProps {
  /** The ideas list the shell read; `null` before anything is known. */
  ideas: readonly Idea[] | null;
  ideasStatus: IdeasStatus;
  active?: boolean;
  /** Bumped when the record grows, so the archive re-reads. */
  revision?: number;
  onOpenDay: (day: string) => void;
  /** The search box the `c` shortcut focuses; see `CadenceViewProps`. */
  searchRef?: RefObject<HTMLInputElement | null> | undefined;
}

export function Cadence({ ideas, ideasStatus, active = false, revision = 0, onOpenDay, searchRef }: CadenceProps) {
  const [notes, setNotes] = useState<CadenceEntry[] | null>(null);
  const [notesStatus, setNotesStatus] = useState<NotesStatus>('loading');
  const readSeq = useRef(0);

  // The log is read when the page opens, not at boot, and read again whenever
  // the record grows while it is open.
  useEffect(() => {
    if (!active) return;
    const seq = readSeq.current + 1;
    readSeq.current = seq;
    setNotesStatus('loading');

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
  }, [active, revision]);

  const entries = useMemo(
    () => sortEntries([...(notes ?? []), ...ideaEntries(ideas ?? [])]),
    [notes, ideas],
  );

  return (
    <CadenceView
      entries={entries}
      notesStatus={notesStatus}
      ideasStatus={ideasStatus}
      onOpenDay={onOpenDay}
      searchRef={searchRef}
    />
  );
}
