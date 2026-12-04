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
import { STATUS_LABEL, type IdeaWriteResult } from './ideas';

/**
 * The standing surface for ideas. It is not a schedule: an idea has a title,
 * a body, a status and an action-taken line that stays blank until something
 * is actually done. Open ideas can be picked into the day as candidate
 * blocks; dropping one records the time instead of deleting it.
 *
 * Every state the panel can be in is written: reading, no ideas yet, the
 * service down with and without a cached list, an answer the page cannot read,
 * a refused change, an uncached list, and full.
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

  const [pickingId, setPickingId] = useState<string | null>(null);
  // One alert area per card. A refused patch and a refused pick both use it;
  // the next attempt for that idea clears it.
  const [cardErrors, setCardErrors] = useState<Record<string, string>>({});
  const editButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  // Per-idea write attempts. A slower, older answer must not put its error on
  // a card that a newer attempt already answered.
  const writeTokens = useRef(new Map<string, number>());

  const openCount = ideas ? ideas.filter((idea) => idea.status === 'open').length : 0;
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

  const saveEdit = async (event: FormEvent<HTMLFormElement>, idea: Idea) => {
    event.preventDefault();
    const title = editTitle.trim();
    if (title.length === 0) {
      setEditError('An idea needs a title.');
      return;
    }
    stopEditing(idea.id);
    await writeIdea(idea.id, { title, body: editBody.trim() });
  };

  const onEditBodyKeyDown = (
    event: ReactKeyboardEvent<HTMLTextAreaElement>,
    idea: Idea,
  ) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      const title = editTitle.trim();
      if (title.length === 0) {
        setEditError('An idea needs a title.');
        return;
      }
      stopEditing(idea.id);
      void writeIdea(idea.id, { title, body: editBody.trim() });
    }
  };

  const pick = async (idea: Idea) => {
    if (sealed) return;
    const token = nextWriteToken(idea.id);
    setPickingId(idea.id);
    clearCardError(idea.id);

    const result = await onPick(idea.id);
    setPickingId(null);
    if (!result.ok && writeTokens.current.get(idea.id) === token) {
      showCardError(idea.id, result.detail);
    }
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
      ) : (
        <ul className="idea-list">
          {ideas.map((idea) => {
            const editing = editingId === idea.id;
            const unsaved = unsavedIds.has(idea.id);
            const cardError = cardErrors[idea.id];
            const titleId = `idea-title-${idea.id}`;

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
                          if (event.key === 'Escape') {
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
                          if (event.key === 'Escape') {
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
                        <button type="submit" className="panel-button">
                          Save
                        </button>
                        <button
                          type="button"
                          className="panel-link"
                          onClick={() => stopEditing(idea.id)}
                        >
                          Cancel
                        </button>
                      </div>
                    </form>
                  ) : (
                    <>
                      <div className="idea-card-head">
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

                      <fieldset className="idea-status">
                        <legend className="visually-hidden">Status</legend>
                        {IDEA_STATUSES.map((value: IdeaStatus) => (
                          <label key={value} className="idea-status-option">
                            <input
                              type="radio"
                              name={`idea-status-${idea.id}`}
                              value={value}
                              checked={idea.status === value}
                              onChange={() => {
                                if (idea.status !== value) {
                                  void writeIdea(idea.id, { status: value });
                                }
                              }}
                            />
                            <span>{STATUS_LABEL[value]}</span>
                          </label>
                        ))}
                      </fieldset>

                      {idea.status === 'dropped' ? (
                        <p className="idea-when mono">
                          {idea.droppedAt
                            ? `dropped ${formatStamp(idea.droppedAt)}`
                            : 'dropped'}
                        </p>
                      ) : null}

                      <ActionLine idea={idea} onPatch={writeIdea} />

                      {idea.picks.length > 0 ? (
                        <p className="idea-picks mono">
                          {idea.picks.map((pick) => (
                            <span key={pick.blockId} className="idea-pick">
                              picked {pick.day === day ? 'today' : pick.day}{' '}
                              {formatDayMinutes(pick.startMin)}–
                              {formatDayMinutes(pick.endMin)}
                            </span>
                          ))}
                        </p>
                      ) : null}

                      <div className="idea-card-foot">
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
