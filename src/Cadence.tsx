import { useEffect, useMemo, useRef, useState } from 'react';
import { exportEvents, type Idea } from './api';
import type { IdeasStatus } from './IdeasPanel';
import {
  CADENCE_FILTERS,
  cadenceDays,
  countKind,
  ideaEntries,
  noteEntriesFromEvents,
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
 * made of: the event log (a note's text is in `note.written`) and the ideas
 * list the shell already read.
 *
 * Reading waits until the page is actually open. The archive is the most
 * expensive read on the page — the whole log — and it must never stand between
 * the person and the day at boot.
 *
 * Every state is written: reading, unread (the log cannot be reached here),
 * nothing yet, nothing matching, and the filtered list.
 */

type NotesStatus = 'loading' | 'ready' | 'unread';

export interface CadenceViewProps {
  entries: readonly CadenceEntry[];
  notesStatus: NotesStatus;
  ideasStatus: IdeasStatus;
  /** True while this page is the view on screen; it takes the focus then. */
  active?: boolean;
  /** Open a note's day in the drawer, from an entry. */
  onOpenDay: (day: string) => void;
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

export function CadenceView({
  entries,
  notesStatus,
  ideasStatus,
  active = false,
  onOpenDay,
}: CadenceViewProps) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<CadenceFilter>('all');
  const searchRef = useRef<HTMLInputElement | null>(null);

  // Reaching the page is a change the person made, so the cursor is where the
  // page's one job starts: the search box. `c` lands here too.
  useEffect(() => {
    if (active) searchRef.current?.focus();
  }, [active]);

  const days = useMemo(() => cadenceDays(entries, { filter, query }), [entries, filter, query]);
  const shown = days.reduce((total, day) => total + day.count, 0);
  const notes = countKind(entries, 'note');
  const ideas = countKind(entries, 'idea');

  const searching = query.trim().length > 0;
  const loading = notesStatus === 'loading' || ideasStatus === 'loading';

  return (
    <section className="cadence" aria-labelledby="cadence-title">
      <header className="cadence-head">
        <h2 className="cadence-title" id="cadence-title">
          Cadence
        </h2>
        <p className="cadence-count" role="status">
          {entries.length === 0
            ? loading
              ? 'reading the record…'
              : 'nothing archived yet'
            : `${shown} of ${entries.length} ${entriesWord(entries.length)}`}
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
          {searching ? (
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

      {notesStatus === 'unread' ? (
        <p className="cadence-warn" role="status">
          The event log cannot be read here, so the notes are missing. Ideas are
          still listed.
        </p>
      ) : null}
      {notesStatus === 'loading' || ideasStatus === 'loading' ? (
        <p className="cadence-reading" role="status">
          Reading the record…
        </p>
      ) : null}

      {days.length === 0 ? (
        <p className="cadence-empty">
          {searching
            ? `Nothing matches “${query.trim()}”.`
            : loading
              ? 'The archive is still being read.'
              : EMPTY[filter]}
        </p>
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
                  const excerpt = noteExcerpt(entry.text);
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
  onOpenDay: (day: string) => void;
}

export function Cadence({ ideas, ideasStatus, active = false, onOpenDay }: CadenceProps) {
  const [notes, setNotes] = useState<CadenceEntry[] | null>(null);
  const [notesStatus, setNotesStatus] = useState<NotesStatus>('loading');
  const readSeq = useRef(0);

  // The log is read when the page opens, not at boot.
  useEffect(() => {
    if (!active) return;
    const seq = readSeq.current + 1;
    readSeq.current = seq;
    setNotesStatus('loading');

    exportEvents()
      .then((events) => {
        if (readSeq.current !== seq) return;
        setNotes(noteEntriesFromEvents(events));
        setNotesStatus('ready');
      })
      .catch(() => {
        if (readSeq.current !== seq) return;
        setNotes([]);
        // The HTTP fallback has no `/api/events`: the record is not readable
        // here, and the page says that instead of claiming an empty archive.
        setNotesStatus('unread');
      });
  }, [active]);

  const entries = useMemo(
    () => sortEntries([...(notes ?? []), ...ideaEntries(ideas ?? [])]),
    [notes, ideas],
  );

  return (
    <CadenceView
      entries={entries}
      notesStatus={notesStatus}
      ideasStatus={ideasStatus}
      active={active}
      onOpenDay={onOpenDay}
    />
  );
}
