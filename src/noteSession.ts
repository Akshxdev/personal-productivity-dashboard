import type { DayNote } from './api';
import { isRefused } from './api';
import { applyChecksToText, checkStateInText, setCheckboxInText } from './markdown';
import {
  clearDraft,
  draftTabId,
  readDraft,
  readDrafts,
  writeDraft,
  type DraftRead,
} from './noteDraft';

/**
 * The note's write state, away from the DOM.
 *
 * The drawer is a view over this object: it owns the text, the debounce, the
 * order the writes land in, and the one sentence the person reads about them.
 * Nothing here touches the document, so the rules that matter — `Saved` only
 * after the record answered, a tick only after its write landed, a draft that
 * survives a reload and two tabs — are tested directly.
 *
 * Three facts are kept apart on purpose:
 * - `text` is what the editor shows;
 * - `confirmed` is the text the record last acknowledged;
 * - `writes` counts writes queued or in flight. While it is above zero nothing
 *   on screen may read as saved, because the record can still change under it.
 *
 * Nothing is claimed before it is true: `clean` requires a settled write and a
 * draft equal to it, and `clearDraft` runs only then.
 */

/**
 * Where the draft stands relative to the record:
 * - `clean`: the text on screen is what the record has.
 * - `dirty`: it is not, and no write is in flight.
 * - `saving`: a write is queued or in flight.
 * - `refused`: the record answered a 4xx; the change will not land.
 * - `offline`: the record could not be reached.
 * - `conflict`: the record moved under this tab's edits (another tab
 *   committed from the same base), so this tab's text was not written over
 *   it. The words stay on screen and in the draft; nothing was overwritten.
 */
export type SaveState = 'clean' | 'dirty' | 'saving' | 'refused' | 'offline' | 'conflict';

export type LoadState = 'loading' | 'ready' | 'unread';

/** How long typing settles before it is written. */
export const SAVE_DEBOUNCE_MS = 500;

export interface NoteSessionView {
  load: LoadState;
  save: SaveState;
  /** The optional plain title the editor shows (empty when unused). */
  title: string;
  /** The text the editor shows. */
  text: string;
  /** The record's answer to the last settled write or read. */
  note: DayNote | null;
  /**
   * Ticks whose write is still in flight, held at the value the record has.
   * A box may not look ticked before the record says it is.
   */
  pendingChecks: Readonly<Record<string, boolean>>;
  /** False when this browser refused to keep a draft at all. */
  draftKept: boolean;
}

export interface NoteSessionDeps {
  /** The date whose note this is. */
  day: string;
  /** Read the record. */
  read: () => Promise<DayNote>;
  /** Write the text (and title, when enabled) and answer with the record. */
  write: (markdown: string, title?: string) => Promise<DayNote>;
  /** Track an optional plain-text title alongside the markdown body. */
  withTitle?: boolean;
  /** The settle window for typing. Defaults to `SAVE_DEBOUNCE_MS`. */
  debounceMs?: number;
  /**
   * This tab's draft identity. Defaults to the page's; a test makes two.
   * `refused` when the browser will not keep one — drafts then claim
   * nothing, and `draftKept` says so.
   */
  tab?: string | null;
}

const EMPTY_CHECK_HOLD: Readonly<Record<string, boolean>> = {};

function initialView(): NoteSessionView {
  return {
    load: 'loading',
    save: 'clean',
    title: '',
    text: '',
    note: null,
    pendingChecks: EMPTY_CHECK_HOLD,
    draftKept: true,
  };
}

export class NoteSession {
  private readonly deps: NoteSessionDeps;
  private readonly debounceMs: number;
  private readonly withTitle: boolean;
  private readonly tab: string | null;
  private readonly tabKept: boolean;
  private readonly listeners = new Set<() => void>();

  private view: NoteSessionView = initialView();

  private timer: ReturnType<typeof setTimeout> | null = null;
  private chain: Promise<void> = Promise.resolve();
  /** Writes queued or in flight. */
  private writes = 0;
  /** The text of the newest write handed to the record. */
  private queued: string | null = null;
  /** The title of the newest write handed to the record. */
  private queuedTitle: string | null = null;
  /** The record's text as last acknowledged. */
  private confirmed = '';
  /** The record's title as last acknowledged. */
  private confirmedTitle = '';
  /**
   * The record moved away from `confirmed` while this tab held uncommitted
   * text against it. While set, no write is sent: sending it would overwrite
   * the other tab's commit with the whole note.
   */
  private conflicted = false;
  private writeId = 0;
  private started = false;
  private startSettled = false;
  private disposed = false;
  /** Keys whose tick write is in flight, and the value the record has for them. */
  private readonly tickHold = new Map<
    string,
    { count: number; value: boolean; failed: boolean }
  >();

  constructor(deps: NoteSessionDeps) {
    this.deps = deps;
    this.debounceMs = deps.debounceMs ?? SAVE_DEBOUNCE_MS;
    this.withTitle = deps.withTitle === true;
    if (deps.tab !== undefined) {
      this.tab = deps.tab;
      this.tabKept = deps.tab !== null;
    } else {
      const identity = draftTabId();
      this.tabKept = identity.status === 'kept';
      this.tab = identity.status === 'kept' ? identity.tab : null;
    }
  }

  readonly getSnapshot = (): NoteSessionView => this.view;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private set(patch: Partial<NoteSessionView>): void {
    this.view = { ...this.view, ...patch };
    for (const listener of this.listeners) listener();
  }

  private holdsChecks(): Readonly<Record<string, boolean>> {
    if (this.tickHold.size === 0) return EMPTY_CHECK_HOLD;
    const held: Record<string, boolean> = {};
    for (const [key, hold] of this.tickHold) held[key] = hold.value;
    return held;
  }

  private savedDrafts(): { status: DraftRead['status']; text: string | null; base: string | null } {
    if (!this.tabKept || this.tab === null) return { status: 'refused', text: null, base: null };
    const own = readDraft(this.deps.day, this.tab);
    if (own.status === 'found') return { status: 'found', text: own.draft.text, base: own.draft.base };
    if (own.status === 'refused') return { status: 'refused', text: null, base: null };
    // This tab kept nothing. A draft from a tab that has since closed is the
    // only copy of those words left, so adopt the newest one for this record
    // state rather than letting a closed window take them with it. The base
    // travels with the text: a closed tab's draft typed against an older
    // record is stale and must not be restored over the committed note.
    const all = readDrafts(this.deps.day);
    if (all.status === 'refused') return { status: 'refused', text: null, base: null };
    if (all.status !== 'found') return { status: 'none', text: null, base: null };
    const restorableDrafts = all.drafts.filter((draft) => draft.tab !== this.tab);
    const newest = restorableDrafts[restorableDrafts.length - 1];
    return newest !== undefined
      ? { status: 'found', text: newest.text, base: newest.base }
      : { status: 'none', text: null, base: null };
  }

  private rememberDraft(text: string, base: string | null): void {
    if (!this.tabKept || this.tab === null) {
      this.set({ draftKept: false });
      return;
    }
    const result = writeDraft(this.deps.day, text, base, this.tab);
    this.set({ draftKept: result === 'kept' });
  }

  private forgetDraft(): void {
    if (!this.tabKept || this.tab === null) return;
    clearDraft(this.deps.day, this.tab);
  }

  /** Read the record and settle the opening state. */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    const stored = this.savedDrafts();
    this.set({
      load: 'loading',
      save: 'clean',
      draftKept: this.tabKept && stored.status !== 'refused',
    });

    try {
      const payload = await this.deps.read();
      if (this.disposed) return;

      const folded = applyChecksToText(payload.markdown, payload.checks);
      const recordTitle = this.withTitle ? (payload.title ?? '') : '';
      this.confirmed = folded;
      this.confirmedTitle = recordTitle;

      // Someone may have typed while this read was in flight (the editor is
      // usable from the first paint). Their words win over the record's, and
      // the debounce is armed so they are written.
      const typed = this.view.text;
      const typedTitle = this.view.title;
      const restored = restorable(stored, payload.updatedAt, folded);
      const text = typed.length > 0 ? typed : (restored ?? folded);
      const title = this.withTitle && typedTitle.length > 0 ? typedTitle : recordTitle;
      const clean = text === folded && title === recordTitle;

      this.set({
        load: 'ready',
        note: payload,
        title,
        text,
        save: clean ? 'clean' : 'dirty',
      });

      if (clean) {
        // A draft whose words are the record is not a draft any more; nothing
        // unsent is lost by removing it, whoever typed it.
        if (stored.status === 'found' && stored.text === folded) {
          this.forgetDraft();
        }
        this.startSettled = true;
        return;
      }
      // The draft is the newer thing to show, so keep it, now against this
      // record state.
      this.rememberDraft(text, payload.updatedAt);
      if (typed.length > 0 || (this.withTitle && typedTitle.length > 0)) this.arm();
      this.startSettled = true;
    } catch {
      if (this.disposed) return;
      // The page still opens. A reload's draft is handed back, the editor stays
      // usable, and the first save says what happened instead of pretending.
      const draft = stored.status === 'found' ? (stored.text ?? '') : '';
      const text = this.view.text.length > 0 ? this.view.text : draft;
      this.startSettled = true;
      this.set({
        load: 'unread',
        save: 'offline',
        title: this.withTitle ? this.view.title : '',
        text,
        note: null,
      });
    }
  }

  /** Adopt typed text: draft store, save state and the debounce, in one place. */
  adopt(text: string): void {
    if (this.disposed || text === this.view.text) return;
    this.set({ text, save: this.stateForEdit(text) });
    this.rememberDraft(text, this.view.note?.updatedAt ?? null);
    this.arm();
  }

  /** Adopt a typed title; a no-op unless the session tracks a title. */
  adoptTitle(title: string): void {
    if (!this.withTitle || this.disposed || title === this.view.title) return;
    this.set({ title, save: this.stateForEdit(this.view.text, title) });
    this.arm();
  }

  /**
   * Flip one checkbox line. A tick is an edit of the text (ADR 0003), written
   * at once, so a reload reads it out of the line it belongs to. The box keeps
   * showing the record's value until that write lands.
   */
  tick(key: string, checked: boolean): void {
    if (this.disposed) return;
    const existing = this.tickHold.get(key);
    const current = this.view.text;
    const next = setCheckboxInText(current, key, checked);

    if (next === current) {
      // The text already carries the state. After a refusal that is a retry:
      // the box is held at the record's value, so the click asks again. While
      // a write is in flight it is a second press for the state already sent,
      // and there is nothing more to queue.
      if (existing?.failed && checked !== existing.value) {
        this.rememberDraft(current, this.view.note?.updatedAt ?? null);
        void this.persist(current, key);
      }
      return;
    }

    if (existing === undefined) {
      // Hold the box at the value the record has — `false` when the record has
      // no such box yet — so an uncommitted tick never draws as ticked.
      const confirmedState = checkStateInText(this.confirmed, key);
      this.tickHold.set(key, { count: 0, value: confirmedState ?? false, failed: false });
    }
    // A second press while the first write is in flight is queued behind it,
    // not dropped: `holdTick` counts it and `persist` chains the writes in
    // press order, so a reload agrees with the last press on screen. The box
    // stays at the record's value until the last one lands.
    this.set({ text: next, save: this.stateForEdit(next), pendingChecks: this.holdsChecks() });
    this.rememberDraft(next, this.view.note?.updatedAt ?? null);
    this.clearTimer();
    void this.persist(next, key);
  }

  /** Write now: the debounce's deadline, a blur, the button, the way out. */
  flush(): void {
    if (this.disposed) return;
    this.clearTimer();
    const text = this.view.text;
    const title = this.withTitle ? this.view.title : '';
    const differs =
      text !== this.confirmed || (this.withTitle && title !== this.confirmedTitle);
    // A conflicted edit is refused, not written: the record holds another
    // tab's commit from this tab's base, and overwriting it with the whole
    // note would lose that commit silently.
    if (this.conflicted && differs) {
      this.set({ save: 'conflict' });
      return;
    }
    // Nothing is owed: the record already has this text and no write can still
    // change it.
    if (!differs && this.writes === 0) return;
    // The same text is already on its way; a blur after a deadline is one write.
    if (this.writes > 0 && this.queued === text && this.queuedTitle === title) return;
    void this.persist(text, undefined, title);
  }

  /**
   * Read the record again after someone else wrote it, or after it answered
   * once more. Local edits win: a refresh never replaces words this person is
   * still typing, and words typed while the note was unreachable stay on
   * screen and are queued for a write.
   */
  async refresh(): Promise<void> {
    // A refresh races the opening read: start() is still deciding what the
    // note is, and its answer must not be overwritten by a second read
    // landing on top of it. The caller waits for start() to settle.
    if (this.disposed || !this.startSettled || this.writes > 0) return;

    try {
      const before = this.confirmed;
      const beforeTitle = this.confirmedTitle;
      const payload = await this.deps.read();
      if (this.disposed || this.writes > 0) return;

      const folded = applyChecksToText(payload.markdown, payload.checks);
      const recordTitle = this.withTitle ? (payload.title ?? '') : '';
      // The person may have typed while this read was in flight. Their words
      // stay; the record becomes the base they belong to, and the debounce is
      // armed so they are written.
      const typed = this.withTitle
        ? !(this.view.text === before && this.view.title === beforeTitle) &&
          !(this.view.text === folded && this.view.title === recordTitle)
        : this.view.text !== before && this.view.text !== folded;
      // Base-version check: this tab typed against `before`. If the record
      // has moved away from that base (another tab committed from it) and
      // this tab had actually loaded a base to type against, the typed
      // words and the record are two commits from one ancestor. Adopting
      // the record as the new base and arming the debounce would overwrite
      // the other tab's commit with this whole note, so refuse: keep the
      // words on screen and in the draft, say conflict, and write nothing.
      // A tab that never loaded a base (the note was unreadable at open)
      // has no ancestor to protect, and its typed words keep the old path.
      const diverged =
        this.view.note !== null &&
        (folded !== before || (this.withTitle && recordTitle !== beforeTitle));
      if (typed && diverged) {
        this.conflicted = true;
        this.set({ load: 'ready', save: 'conflict' });
        this.rememberDraft(this.view.text, this.view.note?.updatedAt ?? null);
        return;
      }
      this.conflicted = false;
      this.confirmed = folded;
      this.confirmedTitle = recordTitle;

      if (typed) {
        this.set({ load: 'ready', note: payload, save: 'dirty' });
        this.arm();
        return;
      }

      this.set({
        load: 'ready',
        note: payload,
        title: recordTitle,
        text: folded,
        save: 'clean',
      });
      // This tab's draft was the old text; the record has moved on.
      this.forgetDraft();
    } catch {
      // The note on screen stays; the next write says what happened.
    }
  }

  /** Leaving: write what is owed, then stop painting. */
  close(): void {
    this.flush();
    this.dispose();
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.listeners.clear();
  }

  private stateForEdit(text: string, title: string = this.view.title): SaveState {
    // A write on its way can still change the record, so nothing on screen is
    // `clean` until it lands and no later edit is waiting.
    if (this.writes > 0) return 'saving';
    if (text === this.confirmed && (!this.withTitle || title === this.confirmedTitle)) {
      // Reverting to the record's own text ends the conflict with it: there
      // is nothing left here that would overwrite the other commit.
      this.conflicted = false;
      return 'clean';
    }
    return this.conflicted ? 'conflict' : 'dirty';
  }

  private arm(): void {
    this.clearTimer();
    if (this.view.text === this.confirmed && this.writes === 0) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, this.debounceMs);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private holdTick(key: string): void {
    const hold = this.tickHold.get(key);
    if (hold) {
      // A retry of a failed tick is the one outstanding write for this box:
      // the failed attempt is history, so the count restarts at one and the
      // release when it lands removes the hold.
      hold.count = hold.failed ? 1 : hold.count + 1;
      hold.failed = false;
    }
    if (this.tickHold.size > 0) this.set({ pendingChecks: this.holdsChecks() });
  }

  /**
   * A tick write failed. Keep the hold, at the record's value, and mark it
   * failed, so the box waits for an explicit retry instead of snapping to
   * whatever text the failed write left behind.
   */
  private failTick(key: string): void {
    const hold = this.tickHold.get(key);
    if (!hold) return;
    hold.failed = true;
    this.set({ pendingChecks: this.holdsChecks() });
  }

  private releaseTick(key: string): void {
    const hold = this.tickHold.get(key);
    if (!hold) return;
    hold.count -= 1;
    if (hold.count <= 0) this.tickHold.delete(key);
    this.set({ pendingChecks: this.holdsChecks() });
  }

  /**
   * Hand one text to the record, queued behind whatever is already in flight so
   * the writes land in the order the edits were made. Only the newest write may
   * paint the outcome; an older one is history by the time it answers.
   */
  private persist(
    text: string,
    tickKey?: string,
    title: string = this.withTitle ? this.view.title : '',
  ): Promise<void> {
    const id = this.writeId + 1;
    this.writeId = id;
    this.writes += 1;
    // The text this write expects the record to hold just before it lands:
    // the newest write already queued ahead of it, or the last acknowledged
    // record when nothing is queued. Checked again at the head of the queue,
    // so a commit from another tab that landed while this tab typed (or
    // while an earlier write was in flight) is refused instead of being
    // overwritten by this whole note.
    const expectedBase = this.queued ?? this.confirmed;
    const expectedTitle = this.queuedTitle ?? this.confirmedTitle;
    this.queued = text;
    this.queuedTitle = this.withTitle ? title : null;
    if (tickKey !== undefined) this.holdTick(tickKey);
    this.set({ save: 'saving' });

    const run = this.chain.then(async () => {
      try {
        // Base-version check, at the head of the queue rather than at
        // enqueue time: refresh() may have bailed while a write was in
        // flight, and that write's own landing is what a queued write is
        // based on. A re-read that cannot be answered skips the check and
        // lets the write itself say what happened; a re-read that answers
        // with anything other than the expected base is a conflict. Only a
        // tab that has loaded a base can conflict: with no loaded note
        // there is no ancestor text to diverge from.
        let currentFolded: string | null = null;
        let currentTitle: string | null = null;
        try {
          const current = await this.deps.read();
          currentFolded = applyChecksToText(current.markdown, current.checks);
          currentTitle = this.withTitle ? (current.title ?? '') : '';
        } catch {
          currentFolded = null;
        }
        if (
          currentFolded !== null &&
          this.view.note !== null &&
          (currentFolded !== expectedBase ||
            (this.withTitle && currentTitle !== expectedTitle))
        ) {
          this.conflicted = true;
          if (tickKey !== undefined) this.failTick(tickKey);
          if (this.writeId === id && !this.disposed) {
            this.set({ load: 'ready', save: 'conflict' });
            this.rememberDraft(this.view.text, this.view.note?.updatedAt ?? null);
          }
          return;
        }

        const saved = this.withTitle
          ? await this.deps.write(text, title)
          : await this.deps.write(text);
        this.conflicted = false;
        this.confirmed = saved.markdown;
        this.confirmedTitle = this.withTitle ? (saved.title ?? '') : '';

        if (this.disposed) {
          // The drawer is gone but the write landed; its draft is the record.
          if (this.view.text === saved.markdown) this.forgetDraft();
          return;
        }

        this.set({ load: 'ready', note: saved });

        if (this.writeId !== id) {
          // A newer edit is already queued behind this one; it decides.
          this.set({ save: 'saving' });
          return;
        }
        if (
          this.view.text === saved.markdown &&
          (!this.withTitle || this.view.title === this.confirmedTitle)
        ) {
          this.set({ save: 'clean' });
          this.forgetDraft();
        } else {
          // The person kept typing while this write was in flight.
          this.set({ save: 'dirty' });
          this.rememberDraft(this.view.text, saved.updatedAt);
        }
      } catch (error) {
        if (this.disposed) return;
        if (tickKey !== undefined) this.failTick(tickKey);
        if (this.writeId === id) {
          this.set({ save: isRefused(error) ? 'refused' : 'offline' });
          this.rememberDraft(this.view.text, this.view.note?.updatedAt ?? null);
        }
      } finally {
        this.writes -= 1;
        if (this.queued === text) {
          this.queued = null;
          this.queuedTitle = null;
        }
        // A failed tick keeps its hold until a retry settles it; a landed one
        // releases it, because the text now agrees with the record.
        if (tickKey !== undefined && !this.disposed && !this.tickHold.get(tickKey)?.failed) {
          this.releaseTick(tickKey);
        }
      }
    });

    this.chain = run.catch(() => undefined);
    return run;
  }
}

/**
 * A saved draft's text, when it says something the record does not. A draft
 * typed against another version of the record is stale: the record that
 * answered is newer and wins. The draft is left in place, never deleted.
 */
function restorable(
  stored: { status: DraftRead['status']; text: string | null; base: string | null },
  updatedAt: string | null,
  folded: string,
): string | null {
  if (stored.status !== 'found' || stored.text === null) return null;
  if (stored.base !== updatedAt) return null;
  return stored.text === folded ? null : stored.text;
}
