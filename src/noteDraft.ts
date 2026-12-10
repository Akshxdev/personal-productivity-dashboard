/**
 * The draft beside the record: what a person typed but the record has not
 * accepted yet, kept in localStorage so a reload or a closed tab hands it back.
 *
 * A draft is not the record. It carries the record state it was typed against
 * (`base`, the note's `updatedAt`) and the tab that typed it, which is what
 * keeps two tabs from destroying each other's words:
 *
 * - a draft is stored under its own tab's key, so a commit in one tab cannot
 *   remove another tab's unsent words;
 * - a draft whose `base` is not the record the page just read is stale, so it
 *   is never restored over a newer committed note, and it is never deleted
 *   either — the words are left where the tab that typed them can find them.
 *
 * The tab identity comes from `sessionStorage`, which belongs to one browser
 * tab and survives its reloads. Every function reports refusal instead of
 * swallowing it: a browser in private mode or over quota does refuse, and the
 * drawer must say so rather than claim the words are kept.
 */

export interface DraftRecord {
  /** The text as it stood in the editor. */
  text: string;
  /** The record's `updatedAt` this draft was typed against; null when never written. */
  base: string | null;
  /** The tab that typed it. */
  tab: string;
}

export type DraftRead =
  | { status: 'found'; draft: DraftRecord }
  | { status: 'none' }
  | { status: 'refused' };

export type DraftWrite = 'kept' | 'refused';
export type DraftClear = 'cleared' | 'kept' | 'refused';

const TAB_KEY = 'ppd.note.tab';

/** A random tab identity, for a browser that will not remember one. */
function newTabId(): string {
  return `t${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
}

let memoTab: string | null = null;

/**
 * This browser tab's identity. `sessionStorage` is the one store scoped to a
 * tab and kept across its reloads, so a reload reads the draft it wrote. When
 * the browser refuses it — private mode, a parked tab — the identity is
 * reported as refused rather than minted fresh each call: a new id per call
 * would scatter one tab's drafts across keys nobody can read back, which
 * reads as "kept" while losing every word.
 */
export type DraftTabId = { status: 'kept'; tab: string } | { status: 'refused' };

export function draftTabId(): DraftTabId {
  if (memoTab !== null) return { status: 'kept', tab: memoTab };
  try {
    const existing = window.sessionStorage.getItem(TAB_KEY);
    if (typeof existing === 'string' && existing.length > 0) {
      memoTab = existing;
      return { status: 'kept', tab: existing };
    }
    const created = newTabId();
    window.sessionStorage.setItem(TAB_KEY, created);
    memoTab = created;
    return { status: 'kept', tab: created };
  } catch {
    memoTab = newTabId();
    return { status: 'refused' };
  }
}

/** The localStorage key a date's draft lives under, for one tab. */
export function draftKey(day: string, tab: string): string {
  return `ppd.note.draft.${day}.${tab}`;
}

/**
 * Every draft still in the store for a date, across the tabs that typed them.
 * A tab that closed never got to write its draft again, and its words are
 * still here: when its own tab is gone the draft is the only copy left, so a
 * reopening tab adopts it rather than losing unsent words to a closed window.
 * Prefixed keys only; a value this module cannot read is skipped, never
 * deleted — guessing at it could replace a real note.
 */
export type DraftsRead =
  | { status: 'found'; drafts: DraftRecord[]; refused: boolean }
  | { status: 'none'; refused: boolean }
  | { status: 'refused' };

export function readDrafts(day: string): DraftsRead {
  const store = storage();
  if (store === null) return { status: 'refused' };

  let keys: string[];
  try {
    keys = [];
    for (let index = 0; index < store.length; index += 1) {
      const key = store.key(index);
      if (key !== null) keys.push(key);
    }
  } catch {
    return { status: 'refused' };
  }

  const prefix = `ppd.note.draft.${day}.`;
  const drafts: DraftRecord[] = [];
  let refused = false;
  for (const key of keys) {
    if (!key.startsWith(prefix)) continue;
    let raw: string | null;
    try {
      raw = store.getItem(key);
    } catch {
      refused = true;
      continue;
    }
    if (raw === null) continue;
    const draft = parseRecord(raw);
    if (draft !== null) drafts.push(draft);
  }
  return drafts.length > 0
    ? { status: 'found', drafts, refused }
    : { status: 'none', refused };
}

/**
 * localStorage can refuse (private mode, a full quota, a blocked origin). A
 * draft is a convenience, so a refusal costs the reload safety net, never the
 * editor; the caller is told so it can say what happened.
 */
function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

function parseRecord(raw: string): DraftRecord | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
    const { text, base, tab } = value as Record<string, unknown>;
    if (typeof text !== 'string') return null;
    return {
      text,
      base: typeof base === 'string' ? base : null,
      tab: typeof tab === 'string' ? tab : '',
    };
  } catch {
    return null;
  }
}

export function readDraft(day: string, tab: string): DraftRead {
  const store = storage();
  if (store === null) return { status: 'refused' };

  let raw: string | null;
  try {
    raw = store.getItem(draftKey(day, tab));
  } catch {
    return { status: 'refused' };
  }
  if (raw === null) return { status: 'none' };

  const draft = parseRecord(raw);
  // A value this module cannot read is not a draft it may adopt. Leaving the
  // key alone loses nothing; guessing at it could replace a real note.
  return draft === null ? { status: 'none' } : { status: 'found', draft };
}

/** Keep a draft, under the record state it was typed against. */
export function writeDraft(
  day: string,
  text: string,
  base: string | null,
  tab: string,
): DraftWrite {
  const store = storage();
  if (store === null) return 'refused';
  try {
    store.setItem(draftKey(day, tab), JSON.stringify({ text, base, tab } satisfies DraftRecord));
    return 'kept';
  } catch {
    return 'refused';
  }
}

/**
 * Remove this tab's draft for a date. Another tab's draft is under another key,
 * so a commit here cannot wipe words somebody else is still typing.
 */
export function clearDraft(day: string, tab: string): DraftClear {
  const store = storage();
  if (store === null) return 'refused';
  try {
    store.removeItem(draftKey(day, tab));
    return 'cleared';
  } catch {
    // A draft that cannot be cleared is only a stale copy.
    return 'refused';
  }
}
