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
import { formatDayMinutes } from './DayGrid';
import { MAX_TAG_LENGTH, MAX_TAGS } from '../service/ideas.mjs';
import {
  DEFAULT_IDEA_FILTER,
  STATUS_LABEL,
  filterIdeas,
  moveInQueue,
  queueNumber,
  sortIdeas,
  tagsOf,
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
  const [newBody, setNewBody] = useState('');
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
  const editButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  // Per-idea write attempts. A slower, older answer must not put its error on
  // a card that a newer attempt already answered.
  const writeTokens = useRef(new Map<string, number>());
  // Synchronous twin of `savingEdit`: a second submit in the same tick must
  // not send a second write before the saving state renders.
  const editInFlight = useRef(false);

  const sorted = ideas ? sortIdeas(ideas) : [];
  const openCount = ideas ? ideas.filter((idea) => idea.status === 'open').length : 0;
  const { visible, hidden } = ideas
    ? filterIdeas(ideas, filter)
    : { visible: [], hidden: 0 };
  const visibleIds = visible.map((idea) => idea.id);
  const queueIndex = new Map(sorted.map((idea, index) => [idea.id, index]));
  const tagChoices = tagsOf(ideas ?? []);
  const filtering = filter.status !== 'all' || filter.tag !== null;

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

  const writeIdea = async (id: string, patch: IdeaPatch): Promise<IdeaWriteResult> => {
    const token = nextWriteToken(id);
    clearCardError(id);
    const result = await onPatch(id, patch);
    if (!result.ok && writeTokens.current.get(id) === token) {
      showCardError(id, result.detail);
    }
    return result;
  };

  const submitNew = async () => {
    const title = newTitle.trim();
    if (title.length === 0) {
      setNewError('An idea needs a title.');
      setNewTitleInvalid(true);
      return;
    }

    setNewError(null);
    setNewTitleInvalid(false);
    setSaving(true);
    const result = await onCreate({ title, body: newBody });
    setSaving(false);

    if (!result.ok) {
      setNewError(result.detail);
      return;
    }
    setNewTitle('');
    setNewBody('');
  };

  const onSubmitNew = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submitNew();
  };

  const onNewBodyKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void submitNew();
    }
  };

  const focusEditButton = (id: string) => {
    // The form unmounts this tick; the Edit button is back by the next frame.
    requestAnimationFrame(() => editButtonRefs.current.get(id)?.focus());
  };

  const startEditing = (idea: Idea) => {
    setEditingId(idea.id);
    setEditTitle(idea.title);
    setEditBody(idea.body);
    setEditError(null);
  };

  const stopEditing = (id: string) => {
    setEditingId(null);
    setEditError(null);
    focusEditButton(id);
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
        write: () => writeIdea(idea.id, { title, body: editBody.trim() }),
        onSaved: () => stopEditing(idea.id),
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

  const dropWithReason = async (idea: Idea, reason: string): Promise<boolean> => {
    const result = await writeIdea(idea.id, { status: 'dropped', reason });
    return result.ok;
  };

  const changeStatus = (idea: Idea, value: IdeaStatus) => {
    if (idea.status === value) return;
    if (value === 'dropped') {
      startDropping(idea);
      return;
    }
    setDroppingId(null);
    void writeIdea(idea.id, { status: value });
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

      {status === 'offline' || status === 'bad-answer' ? (
        <button type="button" className="panel-button panel-retry" onClick={onRetry}>
          Try again
        </button>
      ) : null}

      <form className="idea-new" onSubmit={onSubmitNew}>
        <label className="visually-hidden" htmlFor="idea-new-title">
          New idea
        </label>
        <input
          id="idea-new-title"
          className="idea-input idea-input-title"
          value={newTitle}
          placeholder="New idea"
          autoComplete="off"
          aria-invalid={newTitleInvalid ? true : undefined}
          aria-describedby={newError ? 'idea-new-error' : undefined}
          onChange={(event) => {
            setNewTitle(event.target.value);
            if (newTitleInvalid) setNewTitleInvalid(false);
          }}
        />
        <label className="visually-hidden" htmlFor="idea-new-body">
          Details
        </label>
        <textarea
          id="idea-new-body"
          className="idea-input idea-input-body"
          value={newBody}
          placeholder="What is it? (optional)"
          rows={2}
          onChange={(event) => setNewBody(event.target.value)}
          onKeyDown={onNewBodyKeyDown}
        />
        <div className="idea-new-foot">
          <button type="submit" className="panel-button" disabled={saving}>
            {saving ? 'Saving…' : 'Add idea'}
          </button>
          {newError ? (
            <p className="idea-error" id="idea-new-error" role="alert">
              {newError}
            </p>
          ) : null}
        </div>
      </form>

      {ideas !== null && sorted.length > 0 ? (
        <div className="idea-filters">
          <div className="idea-filter-row">
            <label className="visually-hidden" htmlFor="idea-filter-status">
              Status filter
            </label>
            <select
              id="idea-filter-status"
              className="idea-filter-select"
              value={filter.status}
              onChange={(event) =>
                setFilter((previous) => ({
                  ...previous,
                  status: event.target.value as IdeaStatus | 'all',
                }))
              }
            >
              <option value="all">All statuses</option>
              {IDEA_STATUSES.map((value) => (
                <option key={value} value={value}>
                  {STATUS_LABEL[value]}
                </option>
              ))}
            </select>

            {filter.tag !== null ? (
              <button
                type="button"
                className="panel-link"
                onClick={() => setFilter((previous) => ({ ...previous, tag: null }))}
              >
                Any tag
              </button>
            ) : null}
          </div>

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
        <ul className="idea-list">
          {visible.map((idea) => {
            const editing = editingId === idea.id;
            const unsaved = unsavedIds.has(idea.id);
            const cardError = cardErrors[idea.id];
            const titleId = `idea-title-${idea.id}`;
            const position = queueNumber(queueIndex.get(idea.id) ?? 0);
            const firstVisible = visibleIds[0] === idea.id;
            const lastVisible = visibleIds[visibleIds.length - 1] === idea.id;
            const notice = pickNotice?.id === idea.id ? pickNotice : null;

            return (
              <li key={idea.id}>
                <article
                  className="idea-card"
                  aria-labelledby={titleId}
                  data-status={idea.status}
                  data-unsaved={unsaved ? 'true' : undefined}
                >
                  {editing ? (
                    <form className="idea-edit" onSubmit={(event) => void saveEdit(event, idea)}>
                      <label className="visually-hidden" htmlFor={`idea-edit-title-${idea.id}`}>
                        Title
                      </label>
                      <input
                        id={`idea-edit-title-${idea.id}`}
                        className="idea-input"
                        value={editTitle}
                        autoFocus
                        onChange={(event) => setEditTitle(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Escape' && !savingEdit) {
                            event.preventDefault();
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
                        onChange={(event) => setEditBody(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Escape' && !savingEdit) {
                            event.preventDefault();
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
                    </form>
                  ) : (
                    <>
                      <div className="idea-card-head">
                        <span
                          className="idea-q mono"
                          aria-label={`Queue position ${position}`}
                        >
                          Q{position}
                        </span>
                        <h3 className="idea-card-title" id={titleId}>
                          {idea.title}
                        </h3>
                        <button
                          type="button"
                          ref={(element) => {
                            if (element) editButtonRefs.current.set(idea.id, element);
                            else editButtonRefs.current.delete(idea.id);
                          }}
                          className="panel-link idea-edit-open"
                          onClick={() => startEditing(idea)}
                        >
                          Edit
                        </button>
                      </div>

                      {idea.body.length > 0 ? (
                        <p className="idea-body">{idea.body}</p>
                      ) : null}

                      <IdeaTags idea={idea} onPatch={(patch) => writeIdea(idea.id, patch)} />

                      <fieldset className="idea-status">
                        <legend className="visually-hidden">Status</legend>
                        {IDEA_STATUSES.map((value: IdeaStatus) => (
                          <label key={value} className="idea-status-option">
                            <input
                              type="radio"
                              name={`idea-status-${idea.id}`}
                              value={value}
                              checked={idea.status === value}
                              onChange={() => changeStatus(idea, value)}
                            />
                            <span>{STATUS_LABEL[value]}</span>
                          </label>
                        ))}
                      </fieldset>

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

                      <ActionLine idea={idea} onPatch={writeIdea} />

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
                    </>
                  )}
                </article>
              </li>
            );
          })}
        </ul>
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
  const inputId = `idea-tag-${idea.id}`;

  const add = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const tag = draft.trim();
    if (tag.length === 0) return;
    const tagError = ideaTagError(tag, idea.tags);
    if (tagError) {
      setError(tagError);
      return;
    }
    setError(null);
    setDraft('');
    const result = await onPatch({ tags: [...idea.tags, tag] });
    if (!result.ok) setError(result.detail);
  };

  const remove = async (tag: string) => {
    setError(null);
    const result = await onPatch({ tags: idea.tags.filter((entry) => entry !== tag) });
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
          onChange={(event) => {
            setDraft(event.target.value);
            if (error) setError(null);
          }}
        />
        <button type="submit" className="panel-link" disabled={draft.trim().length === 0}>
          Add
        </button>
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
 * A drop needs a reason, so the status radio opens this line instead of
 * writing at once. Enter or Drop records `idea.status_changed` with the reason;
 * Keep leaves the idea where it was. The reason is trimmed and must be non-empty.
 */
function DropReasonForm({
  idea,
  onSubmit,
  onCancel,
}: {
  idea: Idea;
  onSubmit: (reason: string) => Promise<boolean>;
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
    const ok = await onSubmit(trimmed);
    setSaving(false);
    if (ok) onCancel();
  };

  return (
    <form className="idea-drop" onSubmit={(event) => void submit(event)}>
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
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `idea-drop-error-${idea.id}` : undefined}
          onChange={(event) => {
            setReason(event.target.value);
            if (error) setError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              onCancel();
            }
          }}
        />
        <button type="submit" className="panel-button" disabled={saving}>
          {saving ? 'Dropping…' : 'Drop'}
        </button>
        <button type="button" className="panel-link" onClick={onCancel}>
          Keep
        </button>
      </div>
      {error ? (
        <p className="idea-error" id={`idea-drop-error-${idea.id}`} role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}

/**
 * The action-taken line. It is blank by default and saves on blur or Enter;
 * Escape puts the stored line back and leaves without writing.
 */
function ActionLine({
  idea,
  onPatch,
}: {
  idea: Idea;
  onPatch: (id: string, patch: IdeaPatch) => Promise<IdeaWriteResult>;
}) {
  const [draft, setDraft] = useState(idea.actionTaken);
  const canceled = useRef(false);
  const inputId = `idea-action-${idea.id}`;

  useEffect(() => {
    setDraft(idea.actionTaken);
  }, [idea.actionTaken]);

  const commit = () => {
    const next = draft.trim();
    if (next !== idea.actionTaken) void onPatch(idea.id, { actionTaken: next });
  };

  const onBlur = () => {
    if (canceled.current) {
      canceled.current = false;
      setDraft(idea.actionTaken);
      return;
    }
    commit();
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      event.currentTarget.blur();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      canceled.current = true;
      setDraft(idea.actionTaken);
      event.currentTarget.blur();
    }
  };

  return (
    <div className="idea-action">
      <label className="idea-action-label" htmlFor={inputId}>
        Action taken
      </label>
      <input
        id={inputId}
        className="idea-input idea-action-input"
        value={draft}
        placeholder="Blank until something is done"
        autoComplete="off"
        onChange={(event) => setDraft(event.target.value)}
        onBlur={onBlur}
        onKeyDown={onKeyDown}
      />
    </div>
  );
}
