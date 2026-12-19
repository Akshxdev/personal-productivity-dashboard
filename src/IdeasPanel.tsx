import { useEffect, useRef, useState } from 'react';
import type {
  FormEvent,
  KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  IDEA_STATUSES,
  type Idea,
  type IdeaPatch,
  type IdeaStatus,
} from './api';
import {
  cardListAction,
  isEditableTarget,
  leaveEditableTarget,
  type CardListAction,
} from './app/keyboard';
import { FieldHint } from './app/FieldHint';
import { formatDayMinutes } from './DayGrid';
import { MAX_TAG_LENGTH, MAX_TAGS } from '../service/ideas.mjs';
import {
  SegmentedControl,
  SegmentedControlItem,
} from '@ui-sdk/react/segmented-control';
import {
  DEFAULT_IDEA_FILTER,
  STATUS_LABEL,
  filterIdeas,
  moveInQueue,
  queueNumbers,
  sortIdeas,
  tagsOf,
  toggleDoneStatus,
  type IdeaFilter,
  type IdeaListWriteResult,
  type IdeaWriteResult,
} from './ideas';

/**
 * The standing surface for ideas. It is not a schedule: an idea has a title,
 * a body, a status, an action-taken line that stays blank until something is
 * actually done, a queue position and short tags. Open ideas can be picked
 * into the day as candidate blocks; dropping one records why instead of
 * deleting it.
 *
 * The queue is the one order: Q1 first, moved with the arrow buttons (one
 * write, the whole queue). Status and tag are filters over that queue, and the
 * filter says how many ideas it hid so a filtered list never reads as loss.
 *
 * Every state the panel can be in is written: reading, no ideas yet, the
 * service down with and without a cached list, an answer the page cannot read,
 * a refused change, an uncached list, an empty filter, and full.
 */

export type IdeasStatus =
  | 'loading'
  | 'ok'
  | 'offline'
  | 'bad-answer'
  | 'rejected'
  | 'not-cached';

const STATUS_MARK: Record<Exclude<IdeasStatus, 'ok'>, string> = {
  loading: 'reading ideas…',
  offline: 'offline · showing the last read',
  'bad-answer': 'bad answer · showing the last read',
  rejected: 'change refused',
  'not-cached': 'not cached · storage full',
};

const STAMP = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
});

function formatStamp(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : STAMP.format(date);
}

/**
 * Why this tag cannot be added, in the panel's words over the service's
 * own limits: `MAX_TAG_LENGTH`/`MAX_TAGS` are imported from
 * `service/ideas.mjs`, the module that enforces them, so the form and the
 * record cannot drift apart on what a tag may be.
 */
export function ideaTagError(tag: string, tags: readonly string[]): string | null {
  if (tag.length > MAX_TAG_LENGTH) {
    return `A tag is at most ${MAX_TAG_LENGTH} characters.`;
  }
  if (tags.some((entry) => entry.toLowerCase() === tag.toLowerCase())) {
    return 'That tag is already here.';
  }
  if (tags.length >= MAX_TAGS) {
    return `An idea carries at most ${MAX_TAGS} tags.`;
  }
  return null;
}

/**
 * Run an edit write and close the form only on its answer. Closing before
 * the await reads as settled while the record may still refuse; a failed
 * write keeps the form (and its words) open with the refusal showing.
 */
export async function submitIdeaEdit(args: {
  write: () => Promise<IdeaWriteResult>;
  onSaved: () => void;
  onFailed: (detail: string) => void;
}): Promise<boolean> {
  const result = await args.write();
  if (result.ok) {
    args.onSaved();
    return true;
  }
  args.onFailed(result.detail);
  return false;
}

/**
 * Run a one-line capture and clear the line only on its answer. An empty
 * title never reaches the write; a refused one keeps the words with the
 * reason showing, so the line never reads as saved while it is not.
 */
export async function submitIdeaCapture(args: {
  title: string;
  write: (input: { title: string; body: string }) => Promise<IdeaWriteResult>;
  onSaved: () => void;
  onFailed: (detail: string) => void;
}): Promise<boolean> {
  const title = args.title.trim();
  if (title.length === 0) {
    args.onFailed('An idea needs a title.');
    return false;
  }
  const result = await args.write({ title, body: '' });
  if (result.ok) {
    args.onSaved();
    return true;
  }
  args.onFailed(result.detail);
  return false;
}

/** The queue keyboard map lives in the one keyboard table (app/keyboard);
 * this name stays for the queue's own callers and tests. */
export type IdeaListAction = CardListAction;
export const ideaListAction = cardListAction;
export interface IdeasPanelProps {
  /** The day a picked idea lands on. */
  day: string;
  /** A sealed day cannot take a candidate block. */
  sealed: boolean;
  /** `null` means nothing has been read and nothing was cached. */
  ideas: readonly Idea[] | null;
  status: IdeasStatus;
  /** Ids whose last write was refused; each carries a 'not saved' mark. */
  unsavedIds: ReadonlySet<string>;
  onCreate: (input: { title: string; body: string }) => Promise<IdeaWriteResult>;
  onPatch: (id: string, patch: IdeaPatch) => Promise<IdeaWriteResult>;
  onPick: (id: string) => Promise<IdeaWriteResult>;
  /** The whole queue, in the new order; one write. */
  onReorder: (order: string[]) => Promise<IdeaListWriteResult>;
  /** Which slice opens; the panel defaults to the open queue. */
  initialFilter?: IdeaFilter;
  onRetry: () => void;
  onClose: () => void;
}

export function IdeasPanel({
  day,
  sealed,
  ideas,
  status,
  unsavedIds,
  onCreate,
  onPatch,
  onPick,
  onReorder,
  initialFilter = DEFAULT_IDEA_FILTER,
  onRetry,
  onClose,
}: IdeasPanelProps) {
  const [newTitle, setNewTitle] = useState('');
  const [newError, setNewError] = useState<string | null>(null);
  const [newTitleInvalid, setNewTitleInvalid] = useState(false);
  const [saving, setSaving] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editBody, setEditBody] = useState('');
  const [editError, setEditError] = useState<string | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);

  const [filter, setFilter] = useState<IdeaFilter>(initialFilter);
  const [pickingId, setPickingId] = useState<string | null>(null);
  const [droppingId, setDroppingId] = useState<string | null>(null);
  const [reordering, setReordering] = useState(false);
  const [pickNotice, setPickNotice] = useState<{
    id: string;
    day: string;
    startMin: number;
    endMin: number;
  } | null>(null);
  // One alert area per card. A refused patch and a refused pick both use it;
  // the next attempt for that idea clears it.
  const [cardErrors, setCardErrors] = useState<Record<string, string>>({});
  // Writes in flight, per idea, so a control can say it is busy and refuse a
  // second press instead of flipping ahead of its own answer.
  const [pendingCounts, setPendingCounts] = useState<Record<string, number>>({});
  // The card the queue keys act on: roving focus, one tab stop for the list.
  const [activeCardId, setActiveCardId] = useState<string | null>(null);
  const [announce, setAnnounce] = useState('');
  const cardRefs = useRef(new Map<string, HTMLElement>());
  // Per-idea write attempts. A slower, older answer must not put its error on
  // a card that a newer attempt already answered.
  const writeTokens = useRef(new Map<string, number>());
  // Synchronous twin of `savingEdit`: a second submit in the same tick must
  // not send a second write before the saving state renders.
  const editInFlight = useRef(false);
  const captureInFlight = useRef(false);

  const sorted = ideas ? sortIdeas(ideas) : [];
  const openCount = ideas ? ideas.filter((idea) => idea.status === 'open').length : 0;
  const { visible, hidden } = ideas
    ? filterIdeas(ideas, filter)
    : { visible: [], hidden: 0 };
  const visibleIds = visible.map((idea) => idea.id);
  const numbers = queueNumbers(ideas ?? []);
  const tagChoices = tagsOf(ideas ?? []);
  const filtering = filter.status !== 'all' || filter.tag !== null;
  const activeVisibleId =
    activeCardId !== null && visibleIds.includes(activeCardId)
      ? activeCardId
      : (visibleIds[0] ?? null);

  // While the first read is in flight, the body already says "Reading"; do not
  // say it twice. A list-less panel says why in the body instead.
  const mark =
    status === 'ok' || (status === 'loading' && ideas === null)
      ? null
      : ideas === null && (status === 'offline' || status === 'bad-answer')
        ? status === 'offline'
          ? 'offline · no cached ideas'
          : 'bad answer · nothing cached'
        : STATUS_MARK[status];

  const clearCardError = (id: string) => {
    setCardErrors((previous) => {
      if (!(id in previous)) return previous;
      const next = { ...previous };
      delete next[id];
      return next;
    });
  };

  const showCardError = (id: string, detail: string) => {
    setCardErrors((previous) => ({ ...previous, [id]: detail }));
  };

  const nextWriteToken = (id: string): number => {
    const token = (writeTokens.current.get(id) ?? 0) + 1;
    writeTokens.current.set(id, token);
    return token;
  };

  // The silent form is for controls that show their own refusal beside
  // themselves (tags, the action line, the edit and drop forms); the card
  // error line is for the rest, so a refusal is stated once, in one place.
  const writeIdea = async (
    id: string,
    patch: IdeaPatch,
    options?: { silent?: boolean },
  ): Promise<IdeaWriteResult> => {
    const token = nextWriteToken(id);
    clearCardError(id);
    setPendingCounts((previous) => ({ ...previous, [id]: (previous[id] ?? 0) + 1 }));
    try {
      const result = await onPatch(id, patch);
      if (
        !result.ok &&
        !options?.silent &&
        writeTokens.current.get(id) === token
      ) {
        showCardError(id, result.detail);
      }
      return result;
    } finally {
      setPendingCounts((previous) => {
        const next = { ...previous };
        const count = (next[id] ?? 1) - 1;
        if (count <= 0) delete next[id];
        else next[id] = count;
        return next;
      });
    }
  };

  const isPending = (id: string): boolean => (pendingCounts[id] ?? 0) > 0;

  const submitNew = async () => {
    if (captureInFlight.current) return;
    if (newTitle.trim().length === 0) {
      setNewError('An idea needs a title.');
      setNewTitleInvalid(true);
      return;
    }
    captureInFlight.current = true;
    setSaving(true);
    setNewError(null);
    setNewTitleInvalid(false);
    try {
      await submitIdeaCapture({
        title: newTitle,
        write: (input) => onCreate(input),
        onSaved: () => {
          setNewTitle('');
          setAnnounce('Idea added.');
        },
        onFailed: (detail) => setNewError(detail),
      });
    } finally {
      captureInFlight.current = false;
      setSaving(false);
    }
  };

  const onSubmitNew = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submitNew();
  };

  // The card itself is the keyboard home: editing swaps fields inside it,
  // never unmounts it, so focus can land back on it in the same tick.
  const focusCard = (id: string) => {
    setActiveCardId(id);
    const card = cardRefs.current.get(id);
    if (card) {
      card.focus({ preventScroll: true });
      card.scrollIntoView({ block: 'nearest' });
    }
  };

  const startEditing = (idea: Idea) => {
    setActiveCardId(idea.id);
    setEditingId(idea.id);
    setEditTitle(idea.title);
    setEditBody(idea.body);
    setEditError(null);
  };

  const stopEditing = (id: string) => {
    setEditingId(null);
    setEditError(null);
    focusCard(id);
  };

  // The form stays open (in a saving state) until the write answers: only a
  // saved edit closes it, and a refused one keeps the words with the reason.
  const submitEdit = async (idea: Idea) => {
    if (editInFlight.current) return;
    const title = editTitle.trim();
    if (title.length === 0) {
      setEditError('An idea needs a title.');
      return;
    }
    editInFlight.current = true;
    setSavingEdit(true);
    setEditError(null);
    try {
      await submitIdeaEdit({
        write: () => writeIdea(idea.id, { title, body: editBody.trim() }, { silent: true }),
        onSaved: () => {
          setAnnounce('Saved.');
          stopEditing(idea.id);
        },
        onFailed: (detail) => setEditError(detail),
      });
    } finally {
      editInFlight.current = false;
      setSavingEdit(false);
    }
  };

  const saveEdit = async (event: FormEvent<HTMLFormElement>, idea: Idea) => {
    event.preventDefault();
    await submitEdit(idea);
  };

  const onEditBodyKeyDown = (
    event: ReactKeyboardEvent<HTMLTextAreaElement>,
    idea: Idea,
  ) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void submitEdit(idea);
    }
  };

  const pick = async (idea: Idea) => {
    if (sealed) return;
    const before = new Set(idea.picks.map((entry) => entry.blockId));
    const token = nextWriteToken(idea.id);
    setPickingId(idea.id);
    setPickNotice(null);
    clearCardError(idea.id);

    const result = await onPick(idea.id);
    setPickingId(null);
    if (result.ok) {
      const landed = result.value.picks.find((entry) => !before.has(entry.blockId));
      if (landed) {
        setPickNotice({ id: idea.id, ...landed });
      }
      return;
    }
    if (writeTokens.current.get(idea.id) === token) {
      showCardError(idea.id, result.detail);
    }
  };

  const startDropping = (idea: Idea) => {
    clearCardError(idea.id);
    setDroppingId(idea.id);
  };

  const dropWithReason = async (
    idea: Idea,
    reason: string,
  ): Promise<IdeaWriteResult> =>
    writeIdea(idea.id, { status: 'dropped', reason }, { silent: true });

  const changeStatus = (idea: Idea, value: IdeaStatus) => {
    if (idea.status === value) return;
    if (value === 'dropped') {
      startDropping(idea);
      return;
    }
    setDroppingId(null);
    void writeIdea(idea.id, { status: value }).then((result) => {
      if (result.ok) {
        setAnnounce(
          value === 'done'
            ? 'Marked done.'
            : value === 'open'
              ? 'Reopened.'
              : 'Status updated.',
        );
        focusAfterStatusLeaves(idea, value);
      }
    });
  };

  // A status change the filter hides takes its card off the list; focus must
  // not fall to the page body with it. It lands on the next card, or on the
  // capture line when the filtered list is empty.
  const focusAfterStatusLeaves = (idea: Idea, nextStatus: IdeaStatus) => {
    if (filter.status === 'all' || filter.status === nextStatus) return;
    const index = visibleIds.indexOf(idea.id);
    if (index < 0) return;
    const destination = visible[index + 1] ?? visible[index - 1];
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (destination) focusCard(destination.id);
        else document.getElementById('idea-new-title')?.focus();
      });
    });
  };

  const onListKeyDown = (event: ReactKeyboardEvent<HTMLUListElement>) => {
    const target = event.target as HTMLElement;
    const inField = isEditableTarget(target);
    const action = ideaListAction({
      key: event.key,
      inField,
      modified: event.ctrlKey || event.metaKey || event.altKey,
    });
    if (!action) return;

    const card = target.closest<HTMLElement>('[data-idea-id]');
    const id = card?.dataset.ideaId;
    if (!id) return;
    const index = visibleIds.indexOf(id);
    const idea = visible[index];
    if (index < 0 || !idea) return;

    if (action === 'next' || action === 'prev') {
      const destination = visible[index + (action === 'next' ? 1 : -1)];
      if (!destination) return;
      event.preventDefault();
      focusCard(destination.id);
      return;
    }

    event.preventDefault();
    if (action === 'edit') {
      if (editingId !== idea.id) startEditing(idea);
      return;
    }

    if (isPending(idea.id)) return;
    const nextStatus = toggleDoneStatus(idea.status);
    setDroppingId((previous) => (previous === idea.id ? null : previous));
    void writeIdea(idea.id, { status: nextStatus }).then((result) => {
      if (result.ok) {
        setAnnounce(nextStatus === 'done' ? 'Marked done.' : 'Reopened.');
        focusAfterStatusLeaves(idea, nextStatus);
      }
    });
  };

  const move = async (idea: Idea, delta: -1 | 1) => {
    if (reordering) return;
    const order = moveInQueue(ideas ?? [], idea.id, delta, visibleIds);
    if (!order) return;
    setReordering(true);
    clearCardError(idea.id);
    const result = await onReorder(order);
    setReordering(false);
    if (!result.ok) showCardError(idea.id, result.detail);
  };

  return (
    <aside className="ideas-rail" id="ideas-panel" aria-labelledby="ideas-heading">
      <header className="ideas-head">
        <h2 id="ideas-heading" className="ideas-heading">
          {ideas === null ? 'Ideas' : `Ideas · ${openCount} open`}
        </h2>
        <button type="button" className="ideas-close" onClick={onClose} aria-label="Hide ideas">
          <span aria-hidden="true">×</span>
        </button>
      </header>

      {mark ? (
        <p className="panel-mark" role="status">
          <span className="status-dot" aria-hidden="true" />
          {mark}
        </p>
      ) : null}

      <p className="visually-hidden" role="status">
        {announce}
      </p>

      {status === 'offline' || status === 'bad-answer' ? (
        <button type="button" className="panel-button panel-retry" onClick={onRetry}>
          Try again
        </button>
      ) : null}

      <form className="idea-new" onSubmit={onSubmitNew}>
        <div className="idea-new-line">
          <label className="visually-hidden" htmlFor="idea-new-title">
            New idea
          </label>
          <input
            id="idea-new-title"
            className="idea-input idea-input-title"
            value={newTitle}
            placeholder="New idea — Enter adds"
            autoComplete="off"
            disabled={saving}
            aria-invalid={newTitleInvalid ? true : undefined}
            aria-describedby={newError ? 'idea-new-keys idea-new-error' : 'idea-new-keys'}
            onChange={(event) => {
              setNewTitle(event.target.value);
              if (newTitleInvalid) setNewTitleInvalid(false);
            }}
          />
          <button
            type="submit"
            className="panel-button idea-add"
            disabled={saving || newTitle.trim().length === 0}
          >
            {saving ? 'Adding…' : 'Add'}
          </button>
        </div>
        <FieldHint id="idea-new-keys">
          Enter adds the idea. Letters type here; Esc leaves the line.
        </FieldHint>
        {newError ? (
          <p className="idea-error" id="idea-new-error" role="alert">
            {newError}
          </p>
        ) : null}
      </form>

      {ideas !== null && sorted.length > 0 ? (
        <div className="idea-filters">
          <SegmentedControl
            aria-label="Status filter"
            className="idea-filter-chips"
            value={filter.status}
            onValueChange={(next) => {
              if (next !== null) {
                setFilter((previous) => ({
                  ...previous,
                  status: next as IdeaStatus | 'all',
                }));
              }
            }}
          >
            <SegmentedControlItem className="idea-filter-chip" value="all">
              All
            </SegmentedControlItem>
            {IDEA_STATUSES.map((value) => (
              <SegmentedControlItem
                key={value}
                className="idea-filter-chip"
                value={value}
              >
                {STATUS_LABEL[value]}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>

          {tagChoices.length > 0 ? (
            <div className="idea-tag-filter" role="group" aria-label="Filter by tag">
              {tagChoices.map((tag) => {
                const active = filter.tag?.toLowerCase() === tag.toLowerCase();
                return (
                  <button
                    key={tag}
                    type="button"
                    className="idea-tag"
                    aria-pressed={active}
                    onClick={() =>
                      setFilter((previous) => ({
                        ...previous,
                        tag: active ? null : tag,
                      }))
                    }
                  >
                    {tag}
                  </button>
                );
              })}
            </div>
          ) : null}

          <p className="idea-filter-note" role="status">
            {hidden === 0
              ? `Showing all ${sorted.length}`
              : `Showing ${visible.length} of ${sorted.length} · ${hidden} hidden`}
            {filtering ? (
              <button
                type="button"
                className="panel-link idea-filter-clear"
                onClick={() => setFilter({ status: 'all', tag: null })}
              >
                Show all
              </button>
            ) : null}
          </p>
        </div>
      ) : null}

      {ideas === null ? (
        <p className="ideas-empty">
          {status === 'offline'
            ? 'The service is not answering. Ideas will appear here when it does.'
            : status === 'bad-answer'
              ? 'The service answered with something unreadable. Ideas will appear after a good read.'
              : 'Reading ideas…'}
        </p>
      ) : ideas.length === 0 ? (
        <p className="ideas-empty">
          {status === 'offline'
            ? 'The last read had no ideas, and the service is not answering.'
            : status === 'bad-answer'
              ? 'The last read had no ideas, and the newest answer was unreadable.'
              : 'No ideas yet. Write one down; an idea does not need a time until it is picked.'}
        </p>
      ) : visible.length === 0 ? (
        <>
          <p className="ideas-empty">
            {filter.tag !== null
              ? `No ${filter.status === 'all' ? '' : `${STATUS_LABEL[filter.status].toLowerCase()} `}ideas tagged “${filter.tag}”. ${hidden} hidden by this filter.`
              : `No ${filter.status === 'all' ? '' : `${STATUS_LABEL[filter.status].toLowerCase()} `}ideas. ${hidden} hidden by this filter.`}
          </p>
          <button
            type="button"
            className="panel-button"
            onClick={() => setFilter({ status: 'all', tag: null })}
          >
            Show all ideas
          </button>
        </>
      ) : (
        <>
          <ul className="idea-list" onKeyDown={onListKeyDown}>
          {visible.map((idea) => {
            const editing = editingId === idea.id;
            const unsaved = unsavedIds.has(idea.id);
            const cardError = cardErrors[idea.id];
            const position = numbers.get(idea.id) ?? 1;
            const firstVisible = visibleIds[0] === idea.id;
            const lastVisible = visibleIds[visibleIds.length - 1] === idea.id;
            const notice = pickNotice?.id === idea.id ? pickNotice : null;

            return (
              <li key={idea.id}>
                <article
                  className="idea-card"
                  aria-label={`Q${position} ${idea.title}, ${STATUS_LABEL[idea.status]}`}
                  data-status={idea.status}
                  data-unsaved={unsaved ? 'true' : undefined}
                  data-idea-id={idea.id}
                  tabIndex={idea.id === activeVisibleId ? 0 : -1}
                  ref={(element) => {
                    if (element) cardRefs.current.set(idea.id, element);
                    else cardRefs.current.delete(idea.id);
                  }}
                  onFocus={() => setActiveCardId(idea.id)}
                >
                  <div className="idea-card-head">
                    <span
                      className="idea-q mono"
                      aria-label={`Queue position ${position}`}
                    >
                      Q{position}
                    </span>
                    <SegmentedControl
                      aria-label={`Status for ${idea.title}`}
                      className="idea-status-chips"
                      value={idea.status}
                      disabled={isPending(idea.id)}
                      onValueChange={(next) => {
                        if (next !== null) changeStatus(idea, next as IdeaStatus);
                      }}
                    >
                      {IDEA_STATUSES.map((value: IdeaStatus) => (
                        <SegmentedControlItem
                          key={value}
                          className="idea-status-chip"
                          value={value}
                          data-status={value}
                        >
                          {STATUS_LABEL[value]}
                        </SegmentedControlItem>
                      ))}
                    </SegmentedControl>
                  </div>

                  {editing ? (
                    <form className="idea-edit" data-escape-handles="true" onSubmit={(event) => void saveEdit(event, idea)}>
                      <label className="visually-hidden" htmlFor={`idea-edit-title-${idea.id}`}>
                        Title
                      </label>
                      <input
                        id={`idea-edit-title-${idea.id}`}
                        className="idea-input"
                        value={editTitle}
                        autoFocus
                        disabled={savingEdit}
                        aria-describedby={`idea-edit-keys-${idea.id}`}
                        onChange={(event) => setEditTitle(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Escape' && !savingEdit) {
                            event.preventDefault();
                            event.stopPropagation();
                            stopEditing(idea.id);
                          }
                        }}
                      />
                      <label className="visually-hidden" htmlFor={`idea-edit-body-${idea.id}`}>
                        Body
                      </label>
                      <textarea
                        id={`idea-edit-body-${idea.id}`}
                        className="idea-input"
                        value={editBody}
                        rows={3}
                        placeholder="Body (optional)"
                        disabled={savingEdit}
                        aria-describedby={`idea-edit-keys-${idea.id}`}
                        onChange={(event) => setEditBody(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Escape' && !savingEdit) {
                            event.preventDefault();
                            event.stopPropagation();
                            stopEditing(idea.id);
                            return;
                          }
                          onEditBodyKeyDown(event, idea);
                        }}
                      />
                      {editError ? (
                        <p className="idea-error" role="alert">
                          {editError}
                        </p>
                      ) : null}
                      <div className="idea-edit-foot">
                        <button type="submit" className="panel-button" disabled={savingEdit}>
                          {savingEdit ? 'Saving…' : 'Save'}
                        </button>
                        <button
                          type="button"
                          className="panel-link"
                          disabled={savingEdit}
                          onClick={() => stopEditing(idea.id)}
                        >
                          Cancel
                        </button>
                      </div>
                      <FieldHint id={`idea-edit-keys-${idea.id}`}>
                        Ctrl+Enter saves. Esc cancels the edit and leaves it.
                      </FieldHint>
                    </form>
                  ) : (
                    <>
                      <div className="idea-title-row">
                        <h3 className="idea-card-title">{idea.title}</h3>
                        <button
                          type="button"
                          className="panel-link idea-edit-open"
                          onClick={() => startEditing(idea)}
                        >
                          Edit
                        </button>
                      </div>

                      {idea.body.length > 0 ? (
                        <p className="idea-body">{idea.body}</p>
                      ) : null}
                    </>
                  )}

                  <IdeaTags
                    idea={idea}
                    onPatch={(patch) => writeIdea(idea.id, patch, { silent: true })}
                  />

                  {droppingId === idea.id ? (
                    <DropReasonForm
                      idea={idea}
                      onSubmit={(reason) => dropWithReason(idea, reason)}
                      onCancel={() => setDroppingId(null)}
                    />
                  ) : idea.status === 'dropped' ? (
                    <p className="idea-when mono">
                      {idea.droppedAt
                        ? `dropped ${formatStamp(idea.droppedAt)}`
                        : 'dropped'}
                      {idea.dropReason ? ` · ${idea.dropReason}` : ''}
                    </p>
                  ) : null}

                  <ActionLine
                    idea={idea}
                    onPatch={(id, patch) => writeIdea(id, patch, { silent: true })}
                  />

                  {idea.picks.length > 0 ? (
                    <p className="idea-picks mono">
                      {idea.picks.map((entry) => (
                        <span key={entry.blockId} className="idea-pick">
                          picked {entry.day === day ? 'today' : entry.day}{' '}
                          {formatDayMinutes(entry.startMin)}–
                          {formatDayMinutes(entry.endMin)}
                        </span>
                      ))}
                    </p>
                  ) : null}

                  {notice ? (
                    <p className="idea-pick-notice mono" role="status">
                      Landed {notice.day === day ? 'today' : notice.day} at{' '}
                      {formatDayMinutes(notice.startMin)}–
                      {formatDayMinutes(notice.endMin)}. It is on the day.
                    </p>
                  ) : null}

                  <div className="idea-card-foot">
                    <div className="idea-move" role="group" aria-label="Queue order">
                      <button
                        type="button"
                        className="panel-button idea-move-button"
                        aria-label={`Move ${idea.title} up the queue`}
                        disabled={reordering || firstVisible}
                        onClick={() => void move(idea, -1)}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="panel-button idea-move-button"
                        aria-label={`Move ${idea.title} down the queue`}
                        disabled={reordering || lastVisible}
                        onClick={() => void move(idea, 1)}
                      >
                        ↓
                      </button>
                    </div>

                    <button
                      type="button"
                      className="panel-button"
                      disabled={idea.status !== 'open' || pickingId === idea.id || sealed}
                      title={
                        sealed
                          ? 'This day is sealed and cannot take a new block.'
                          : idea.status === 'open'
                            ? 'Place this idea on the day at the first free slot from 09:00.'
                            : 'Only open ideas can be picked into the day.'
                      }
                      onClick={() => void pick(idea)}
                    >
                      {pickingId === idea.id ? 'Picking…' : 'Pick into today'}
                    </button>
                    {idea.status !== 'open' ? (
                      <span className="idea-hint">Only open ideas can be picked.</span>
                    ) : sealed ? (
                      <span className="idea-hint">This day is sealed.</span>
                    ) : null}
                    {unsaved ? (
                      <span className="idea-unsaved-mark mono">not saved</span>
                    ) : null}
                  </div>

                  {cardError ? (
                    <p className="idea-error" role="alert">
                      {cardError}
                    </p>
                  ) : null}
                </article>
              </li>
            );
          })}
          </ul>
          <p className="idea-keys">j / k move · e edit · x toggle done</p>
        </>
      )}
    </aside>
  );
}

/**
 * The tags on one idea, as chips that can be removed, plus a one-line add
 * form. A tag is short and compared without case; the server owns the rule and
 * this form says what it can before asking.
 */
function IdeaTags({
  idea,
  onPatch,
}: {
  idea: Idea;
  onPatch: (patch: IdeaPatch) => Promise<IdeaWriteResult>;
}) {
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inputId = `idea-tag-${idea.id}`;

  const add = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const tag = draft.trim();
    if (tag.length === 0) return;
    const tagError = ideaTagError(tag, idea.tags);
    if (tagError) {
      setError(tagError);
      return;
    }
    setError(null);
    setBusy(true);
    const result = await onPatch({ tags: [...idea.tags, tag] });
    setBusy(false);
    if (result.ok) setDraft('');
    else setError(result.detail);
  };

  const remove = async (tag: string) => {
    if (busy) return;
    setError(null);
    setBusy(true);
    const result = await onPatch({ tags: idea.tags.filter((entry) => entry !== tag) });
    setBusy(false);
    if (!result.ok) setError(result.detail);
  };

  return (
    <div className="idea-tags">
      {idea.tags.length > 0 ? (
        <ul className="idea-tag-list" aria-label="Tags">
          {idea.tags.map((tag) => (
            <li key={tag} className="idea-tag-chip">
              <span>{tag}</span>
              <button
                type="button"
                className="idea-tag-remove"
                aria-label={`Remove the tag ${tag}`}
                disabled={busy}
                onClick={() => void remove(tag)}
              >
                <span aria-hidden="true">×</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      <form className="idea-tag-form" onSubmit={(event) => void add(event)}>
        <label className="visually-hidden" htmlFor={inputId}>
          Add a tag to {idea.title}
        </label>
        <input
          id={inputId}
          className="idea-input idea-tag-input"
          value={draft}
          placeholder="Add tag"
          autoComplete="off"
          disabled={busy}
          aria-invalid={error ? true : undefined}
          aria-describedby={`${inputId}-keys`}
          onChange={(event) => {
            setDraft(event.target.value);
            if (error) setError(null);
          }}
        />
        <button
          type="submit"
          className="panel-link"
          disabled={busy || draft.trim().length === 0}
        >
          {busy ? 'Adding…' : 'Add'}
        </button>
        <FieldHint id={`${inputId}-keys`}>
          Enter adds the tag. Esc leaves the line.
        </FieldHint>
      </form>

      {error ? (
        <p className="idea-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/**
 * A drop needs a reason, so the status chips open this line instead of
 * writing at once. Enter or Drop records `idea.status_changed` with the reason;
 * Keep leaves the idea where it was. The reason is trimmed and must be non-empty,
 * and a refused drop keeps the form with the refusal showing.
 */
function DropReasonForm({
  idea,
  onSubmit,
  onCancel,
}: {
  idea: Idea;
  onSubmit: (reason: string) => Promise<IdeaWriteResult>;
  onCancel: () => void;
}) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const inputId = `idea-drop-${idea.id}`;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = reason.trim();
    if (trimmed.length === 0) {
      setError('Say why it is dropped.');
      return;
    }
    setError(null);
    setSaving(true);
    const result = await onSubmit(trimmed);
    setSaving(false);
    if (result.ok) onCancel();
    else setError(result.detail);
  };

  return (
    <form className="idea-drop" data-escape-handles="true" onSubmit={(event) => void submit(event)}>
      <label className="idea-action-label" htmlFor={inputId}>
        Reason for dropping
      </label>
      <div className="idea-drop-foot">
        <input
          id={inputId}
          className="idea-input idea-drop-input"
          value={reason}
          autoFocus
          placeholder="Why is this one not worth keeping?"
          autoComplete="off"
          disabled={saving}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${inputId}-keys idea-drop-error-${idea.id}` : `${inputId}-keys`}
          onChange={(event) => {
            setReason(event.target.value);
            if (error) setError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              onCancel();
            }
          }}
        />
        <button type="submit" className="panel-button" disabled={saving}>
          {saving ? 'Dropping…' : 'Drop'}
        </button>
        <button
          type="button"
          className="panel-link"
          disabled={saving}
          onClick={onCancel}
        >
          Keep
        </button>
      </div>
      <FieldHint id={`${inputId}-keys`}>
        Enter drops it with this reason. Esc leaves it kept.
      </FieldHint>
      {error ? (
        <p className="idea-error" id={`idea-drop-error-${idea.id}`} role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}

/**
 * The action-taken line, always visible on the card. It is blank by default
 * and saves on blur or Enter; Escape puts the stored line back and leaves
 * without writing. While the save is out the line is disabled and says so,
 * and a refusal keeps the words with the reason beside the line.
 */
function ActionLine({
  idea,
  onPatch,
}: {
  idea: Idea;
  onPatch: (id: string, patch: IdeaPatch) => Promise<IdeaWriteResult>;
}) {
  const [draft, setDraft] = useState(idea.actionTaken);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canceled = useRef(false);
  const inFlight = useRef(false);
  const inputId = `idea-action-${idea.id}`;

  useEffect(() => {
    setDraft(idea.actionTaken);
  }, [idea.actionTaken]);

  const commit = async () => {
    const next = draft.trim();
    if (next === idea.actionTaken || inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setError(null);
    const result = await onPatch(idea.id, { actionTaken: next });
    inFlight.current = false;
    setSaving(false);
    if (!result.ok) setError(result.detail);
  };

  const onBlur = () => {
    if (canceled.current) {
      canceled.current = false;
      setDraft(idea.actionTaken);
      return;
    }
    void commit();
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (
      event.key === 'Enter' &&
      !event.nativeEvent.isComposing &&
      event.nativeEvent.keyCode !== 229
    ) {
      event.preventDefault();
      event.currentTarget.blur();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      canceled.current = true;
      setDraft(idea.actionTaken);
      leaveEditableTarget(event.currentTarget);
    }
  };

  return (
    <div className="idea-action">
      <div className="idea-action-head">
        <label className="idea-action-label" htmlFor={inputId}>
          Action taken
        </label>
        {saving ? <span className="idea-action-state mono">Saving…</span> : null}
      </div>
      <input
        id={inputId}
        className="idea-input idea-action-input"
        data-escape-handles="true"
        value={draft}
        placeholder="Blank until something is done"
        autoComplete="off"
        disabled={saving}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${inputId}-keys idea-action-error-${idea.id}` : `${inputId}-keys`}
        onChange={(event) => {
          setDraft(event.target.value);
          if (error) setError(null);
        }}
        onBlur={onBlur}
        onKeyDown={onKeyDown}
      />
      <FieldHint id={`${inputId}-keys`}>
        Enter saves it. Esc puts the stored line back and leaves.
      </FieldHint>
      {error ? (
        <p className="idea-error" id={`idea-action-error-${idea.id}`} role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
