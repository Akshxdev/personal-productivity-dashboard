import type { DayNote } from './api';
import { isRefused } from './api';
import { applyChecksToText, checkStateInText, setCheckboxInText } from './markdown';
import {
  clearDraft,
  draftTabId,
  readDraft,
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
 */
export type SaveState = 'clean' | 'dirty' | 'saving' | 'refused' | 'offline';

export type LoadState = 'loading' | 'ready' | 'unread';

/** How long typing settles before it is written. */
export const SAVE_DEBOUNCE_MS = 500;

export interface NoteSessionView {
  load: LoadState;
  save: SaveState;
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
  /** Write the text and answer with the record as it now stands. */
  write: (markdown: string) => Promise<DayNote>;
  /** The settle window for typing. Defaults to `SAVE_DEBOUNCE_MS`. */
  debounceMs?: number;
  /** This tab's draft identity. Defaults to the page's; a test makes two. */
  tab?: string;
}

const EMPTY_CHECK_HOLD: Readonly<Record<string, boolean>> = {};

function initialView(): NoteSessionView {
  return {
    load: 'loading',
    save: 'clean',
    text: '',
    note: null,
    pendingChecks: EMPTY_CHECK_HOLD,
    draftKept: true,
  };
}

export class NoteSession {
  private readonly deps: NoteSessionDeps;
  private readonly debounceMs: number;
  private readonly tab: string;
  private readonly listeners = new Set<() => void>();

  private view: NoteSessionView = initialView();

  private timer: ReturnType<typeof setTimeout> | null = null;
  private chain: Promise<void> = Promise.resolve();
  /** Writes queued or in flight. */
  private writes = 0;
  /** The text of the newest write handed to the record. */
  private queued: string | null = null;
  /** The record's text as last acknowledged. */
  private confirmed = '';
  private writeId = 0;
  private started = false;
  private disposed = false;
  /** Keys whose tick write is in flight, and the value the record has for them. */
  private readonly tickHold = new Map<string, { count: number; value: boolean }>();

  constructor(deps: NoteSessionDeps) {
    this.deps = deps;
    this.debounceMs = deps.debounceMs ?? SAVE_DEBOUNCE_MS;
    this.tab = deps.tab ?? draftTabId();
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

  /** Read the record and settle the opening state. */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    const stored = readDraft(this.deps.day, this.tab);
    this.set({ load: 'loading', save: 'clean', draftKept: stored.status !== 'refused' });

    try {
      const payload = await this.deps.read();
      if (this.disposed) return;

      const folded = applyChecksToText(payload.markdown, payload.checks);
      this.confirmed = folded;

      // Someone may have typed while this read was in flight (the editor is
      // usable from the first paint). Their words win over the record's, and
      // the debounce is armed so they are written.
      const typed = this.view.text;
      const restored = restorable(stored, payload, folded);
      const text = typed.length > 0 ? typed : (restored ?? folded);

      this.set({
        load: 'ready',
        note: payload,
        text,
        save: text === folded ? 'clean' : 'dirty',
      });

      if (text === folded) {
        // A draft whose words are the record is not a draft any more; nothing
        // unsent is lost by removing it, whoever typed it.
        if (stored.status === 'found' && stored.draft.text === folded) {
          clearDraft(this.deps.day, this.tab);
        }
        return;
      }
      // The draft is the newer thing to show, so keep it, now against this
      // record state.
      this.remember(text, payload.updatedAt);
      if (typed.length > 0) this.arm();
    } catch {
      if (this.disposed) return;
      // The page still opens. A reload's draft is handed back, the editor stays
      // usable, and the first save says what happened instead of pretending.
      const draft = stored.status === 'found' ? stored.draft.text : '';
      const text = this.view.text.length > 0 ? this.view.text : draft;
      this.set({ load: 'unread', save: 'offline', text, note: null });
    }
  }

  /** Adopt typed text: draft store, save state and the debounce, in one place. */
  adopt(text: string): void {
    if (this.disposed || text === this.view.text) return;
    this.set({ text, save: this.stateForEdit(text) });
    this.remember(text, this.view.note?.updatedAt ?? null);
    this.arm();
  }

  /**
   * Flip one checkbox line. A tick is an edit of the text (ADR 0003), written
   * at once, so a reload reads it out of the line it belongs to. The box keeps
   * showing the record's value until that write lands.
   */
  tick(key: string, checked: boolean): void {
    if (this.disposed) return;
    const current = this.view.text;
    const next = setCheckboxInText(current, key, checked);
    if (next === current) return;

    const confirmedState = checkStateInText(this.confirmed, key);
    if (confirmedState !== null) {
      this.tickHold.set(key, { count: 0, value: confirmedState });
    }

    this.set({ text: next, save: this.stateForEdit(next), pendingChecks: this.holdsChecks() });
    this.remember(next, this.view.note?.updatedAt ?? null);
    this.clearTimer();
    void this.persist(next, key);
  }

  /** Write now: the debounce's deadline, a blur, the button, the way out. */
  flush(): void {
    if (this.disposed) return;
    this.clearTimer();
    const text = this.view.text;
    // Nothing is owed: the record already has this text and no write can still
    // change it.
    if (text === this.confirmed && this.writes === 0) return;
    // The same text is already on its way; a blur after a deadline is one write.
    if (this.writes > 0 && this.queued === text) return;
    void this.persist(text);
  }

  /**
   * Read the record again after someone else wrote it, or after it answered
   * once more. Local edits win: a refresh never replaces words this person is
   * still typing, and words typed while the note was unreachable stay on
   * screen and are queued for a write.
   */
  async refresh(): Promise<void> {
    if (this.disposed || this.writes > 0) return;

    try {
      const before = this.confirmed;
      const payload = await this.deps.read();
      if (this.disposed || this.writes > 0) return;

      const folded = applyChecksToText(payload.markdown, payload.checks);
      // The person may have typed while this read was in flight. Their words
      // stay; the record becomes the base they belong to, and the debounce is
      // armed so they are written.
      const typed = this.view.text !== before && this.view.text !== folded;
      this.confirmed = folded;

      if (typed) {
        this.set({ load: 'ready', note: payload, save: 'dirty' });
        this.arm();
        return;
      }

      this.set({ load: 'ready', note: payload, text: folded, save: 'clean' });
      // This tab's draft was the old text; the record has moved on.
      clearDraft(this.deps.day, this.tab);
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

  private stateForEdit(text: string): SaveState {
    // A write on its way can still change the record, so nothing on screen is
    // `clean` until it lands and no later edit is waiting.
    if (this.writes > 0) return 'saving';
    return text === this.confirmed ? 'clean' : 'dirty';
  }

  private remember(text: string, base: string | null): void {
    const result = writeDraft(this.deps.day, text, base, this.tab);
    this.set({ draftKept: result === 'kept' });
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
    if (hold) hold.count += 1;
    if (this.tickHold.size > 0) this.set({ pendingChecks: this.holdsChecks() });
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
  private persist(text: string, tickKey?: string): Promise<void> {
    const id = this.writeId + 1;
    this.writeId = id;
    this.writes += 1;
    this.queued = text;
    if (tickKey !== undefined) this.holdTick(tickKey);
    this.set({ save: 'saving' });

    const run = this.chain.then(async () => {
      try {
        const saved = await this.deps.write(text);
        this.confirmed = saved.markdown;

        if (this.disposed) {
          // The drawer is gone but the write landed; its draft is the record.
          if (this.view.text === saved.markdown) clearDraft(this.deps.day, this.tab);
          return;
        }

        this.set({ load: 'ready', note: saved });

        if (this.writeId !== id) {
          // A newer edit is already queued behind this one; it decides.
          this.set({ save: 'saving' });
          return;
        }
        if (this.view.text === saved.markdown) {
          this.set({ save: 'clean' });
          clearDraft(this.deps.day, this.tab);
        } else {
          // The person kept typing while this write was in flight.
          this.set({ save: 'dirty' });
          this.remember(this.view.text, saved.updatedAt);
        }
      } catch (error) {
        if (this.disposed) return;
        if (this.writeId === id) {
          this.set({ save: isRefused(error) ? 'refused' : 'offline' });
          this.remember(this.view.text, this.view.note?.updatedAt ?? null);
        }
      } finally {
        this.writes -= 1;
        if (this.queued === text) this.queued = null;
        if (tickKey !== undefined && !this.disposed) this.releaseTick(tickKey);
      }
    });

    this.chain = run.catch(() => undefined);
    return run;
  }
}

/** The draft's text, when it is this record's draft and says something else. */
function restorable(stored: DraftRead, payload: DayNote, folded: string): string | null {
  if (stored.status !== 'found') return null;
  // A draft typed against another version of the record is stale: the record
  // that answered is newer and wins. The draft is left in place, never deleted.
  if (stored.draft.base !== payload.updatedAt) return null;
  return stored.draft.text === folded ? null : stored.draft.text;
}
