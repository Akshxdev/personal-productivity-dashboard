import { describe, expect, it } from 'vitest';
import {
  GLOBAL_SHORTCUT_KEYS,
  KEYBOARD_MAP,
  cardListAction,
  escapeStage,
  globalShortcutAction,
  hasOpenModalDialog,
  isEditableTarget,
  type GlobalShortcutId,
} from './keyboard';

/**
 * The keyboard map, asserted row by row: a test per shortcut. The decision
 * functions are pure, so the whole table — including the contexts in which
 * a key must rest — is pinned here; the manual renders the same rows, and
 * Manual.test asserts every row reaches it.
 */

const free = { editable: false, modalOpen: false, modified: false };

describe('the global table', () => {
  it('lists exactly the global shortcuts, in the order they are taught', () => {
    const globals = KEYBOARD_MAP.filter((row) => row.scope === 'global');
    expect(globals.map((row) => row.id)).toEqual([
      'day',
      'week',
      'month',
      'cadence',
      'backlog',
      'habits',
      'log',
      'session',
      'note',
      'manual',
    ]);
    // The sdk keys the registrations dispatch from are the table's own.
    expect(GLOBAL_SHORTCUT_KEYS).toEqual({
      day: 'd',
      week: 'w',
      month: 'm',
      cadence: 'c',
      backlog: 'b',
      habits: 'h',
      log: 'l',
      session: 's',
      note: '/',
      manual: '?',
    });
  });

  it.each([
    ['d', 'day'],
    ['w', 'week'],
    ['m', 'month'],
    ['c', 'cadence'],
    ['b', 'backlog'],
    ['h', 'habits'],
    ['l', 'log'],
    ['s', 'session'],
    ['/', 'note'],
    ['?', 'manual'],
  ] as [string, GlobalShortcutId][])(
    'pressing %s nowhere-typed reaches %s',
    (key, action) => {
      expect(globalShortcutAction(key, free)).toBe(action);
    },
  );

  it('reads the letter keys case-insensitively, as a person with Caps Lock would', () => {
    for (const key of ['D', 'W', 'M', 'C', 'B', 'H', 'L', 'S']) {
      expect(globalShortcutAction(key, free)).not.toBeNull();
    }
  });

  it.each(['d', 'w', 'm', 'c', 'b', 'h', 'l', 's', '/', '?'])(
    'pressing %s while a field owns the key types instead of acting',
    (key) => {
      expect(globalShortcutAction(key, { ...free, editable: true })).toBeNull();
    },
  );

  it.each(['d', 'w', 'm', 'c', 'b', 'h', 'l', 's', '/', '?'])(
    'pressing %s behind an open dialog reaches nothing under it',
    (key) => {
      expect(globalShortcutAction(key, { ...free, modalOpen: true })).toBeNull();
    },
  );

  it('never fires a plain global key with Ctrl, Command or Alt held', () => {
    for (const key of ['d', 'w', 's', '/', '?']) {
      expect(globalShortcutAction(key, { ...free, modified: true })).toBeNull();
    }
  });

  it('claims no per-surface key for the page: j, k, e, x and r rest globally', () => {
    for (const key of ['j', 'k', 'e', 'x', 'r']) {
      expect(globalShortcutAction(key, free)).toBeNull();
    }
  });
});

describe('which elements own their keys', () => {
  it('treats every field kind as editable, and nothing else', () => {
    for (const tagName of ['INPUT', 'TEXTAREA', 'SELECT']) {
      expect(isEditableTarget({ tagName })).toBe(true);
    }
    expect(isEditableTarget({ tagName: 'input' })).toBe(true);
    expect(isEditableTarget({ tagName: 'DIV', isContentEditable: true })).toBe(true);
    for (const tagName of ['BUTTON', 'ARTICLE', 'A', 'DIV', 'SECTION']) {
      expect(isEditableTarget({ tagName })).toBe(false);
    }
    expect(isEditableTarget(null)).toBe(false);
    expect(isEditableTarget(undefined)).toBe(false);
  });

  it('asks the document only about open modal dialogs', () => {
    const seen: string[] = [];
    const open = hasOpenModalDialog({
      querySelector: (selector: string) => {
        seen.push(selector);
        return {} as Element;
      },
    });
    expect(open).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain('[aria-modal="true"]');
    expect(seen[0]).toContain(':not([data-closed])');

    expect(hasOpenModalDialog({ querySelector: () => null })).toBe(false);
  });
});

describe('the Escape ladder', () => {
  const base = { fieldOwnsEscape: false, editable: false, drawerOpen: false, view: 'day' };

  it('leaves a plain field first, even with a drawer open behind it', () => {
    expect(escapeStage({ ...base, editable: true, drawerOpen: true, view: 'cadence' })).toBe(
      'leave-field',
    );
  });

  it('never pre-empts a field whose own handler owns Escape', () => {
    expect(
      escapeStage({ ...base, fieldOwnsEscape: true, editable: true, drawerOpen: true }),
    ).toBeNull();
  });

  it('closes the drawer next, before any return to the Day', () => {
    expect(escapeStage({ ...base, drawerOpen: true, view: 'week' })).toBe('close-drawer');
  });

  it('returns to the Day last, from any other view', () => {
    for (const view of ['week', 'month', 'cadence']) {
      expect(escapeStage({ ...base, view })).toBe('return-day');
    }
  });

  it('does nothing on the Day with nothing open', () => {
    expect(escapeStage(base)).toBeNull();
  });
});

describe('card lists (ideas and the cadence archive)', () => {
  it('maps j/k to movement, e to edit and x to toggle-done', () => {
    const at = { inField: false, modified: false };
    expect(cardListAction({ key: 'j', ...at })).toBe('next');
    expect(cardListAction({ key: 'k', ...at })).toBe('prev');
    expect(cardListAction({ key: 'e', ...at })).toBe('edit');
    expect(cardListAction({ key: 'x', ...at })).toBe('toggle-done');
    expect(cardListAction({ key: 'J', ...at })).toBe('next');
  });

  it('rests while typing in a field or with a modifier held', () => {
    for (const key of ['j', 'k', 'e', 'x']) {
      expect(cardListAction({ key, inField: true, modified: false })).toBeNull();
      expect(cardListAction({ key, inField: false, modified: true })).toBeNull();
    }
  });

  it('the table scopes those keys to the surfaces that own them', () => {
    const byScope = (scope: string) =>
      KEYBOARD_MAP.filter((row) => row.scope === scope).map((row) => row.keys.join(' '));
    expect(byScope('ideas')).toContain('J K');
    expect(byScope('ideas')).toContain('E');
    expect(byScope('ideas')).toContain('X');
    expect(byScope('cadence')).toContain('J K');
    expect(byScope('cadence')).toContain('E');
    // X toggles an idea done, and the archive holds no such verb.
    expect(byScope('cadence')).not.toContain('X');
  });
});