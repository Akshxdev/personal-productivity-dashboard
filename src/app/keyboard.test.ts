import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GLOBAL_SHORTCUT_KEYS,
  KEYBOARD_MAP,
  cardListAction,
  escapeStage,
  formatGlobalShortcutKeys,
  hasOpenModalDialog,
  hasOtherOpenModalDialog,
  isEditableTarget,
  leaveEditableTarget,
  pageShortcutsAllowed,
  type GlobalShortcutId,
} from './keyboard';

/**
 * The keyboard map, asserted row by row: a test per shortcut. The decision
 * functions and the real @ui-sdk/core shortcut registry are pinned here; the
 * manual renders the same rows, and Manual.test asserts every row reaches it.
 */

function makeDoc(opts: {
  activeElement?: unknown;
  openSelectors?: string[];
} = {}) {
  const open = new Set(opts.openSelectors ?? []);
  return {
    activeElement: (opts.activeElement ?? null) as Element | null,
    querySelector: (selector: string) => {
      for (const marker of open) {
        if (marker === 'log-drawer' && !selector.includes(':not(#log-drawer)')) {
          return {} as Element;
        }
        if (marker === 'note-drawer' || marker === 'alertdialog') {
          return {} as Element;
        }
      }
      return null;
    },
  };
}

describe('the global table', () => {
  it('lists exactly the global shortcuts, in the order they are taught', () => {
    const globals = KEYBOARD_MAP.filter((row) => row.scope === 'global');
    expect(globals.map((row) => row.id)).toEqual([
      'day',
      'week',
      'cadence',
      'backlog',
      'habits',
      'log',
      'session',
      'note',
      'manual',
    ]);
    // The redundant Month tab and its `m` shortcut are gone; the rail
    // mini-calendar handles month navigation.
    expect(globals.map((row) => row.id)).not.toContain('month');
    expect(globals.some((row) => row.keys.includes('M'))).toBe(false);
    // The sdk keys the registrations dispatch from are the table's own.
    expect(GLOBAL_SHORTCUT_KEYS).toEqual({
      day: 'd',
      week: 'w',
      cadence: 'c',
      backlog: 'b',
      habits: 'h',
      log: 'l',
      session: 's',
      note: '/',
      manual: '?',
    });
    expect(formatGlobalShortcutKeys()).toBe('D, W, C, B, H, L, S, / and ?');
  });

  it('guards every global shortcut via pageShortcutsAllowed when free vs typing vs behind a modal', () => {
    expect(pageShortcutsAllowed(makeDoc())).toBe(true);
    expect(pageShortcutsAllowed(makeDoc({ activeElement: { tagName: 'INPUT', type: 'text' } }))).toBe(
      false,
    );
    expect(pageShortcutsAllowed(makeDoc({ activeElement: { tagName: 'INPUT', type: 'radio' } }))).toBe(
      true,
    );
    expect(pageShortcutsAllowed(makeDoc({ openSelectors: ['note-drawer'] }))).toBe(false);
    expect(pageShortcutsAllowed(makeDoc({ openSelectors: ['log-drawer'] }))).toBe(false);
  });

  it('allows L to toggle-close the Log drawer when only #log-drawer is open and nothing editable is focused', () => {
    expect(
      pageShortcutsAllowed(makeDoc({ openSelectors: ['log-drawer'] }), {
        allowOpenDialogId: 'log-drawer',
      }),
    ).toBe(true);
    expect(
      pageShortcutsAllowed(
        makeDoc({
          openSelectors: ['log-drawer'],
          activeElement: { tagName: 'INPUT', type: 'date' },
        }),
        { allowOpenDialogId: 'log-drawer' },
      ),
    ).toBe(false);
    expect(
      pageShortcutsAllowed(
        makeDoc({
          openSelectors: ['log-drawer', 'alertdialog'],
        }),
        { allowOpenDialogId: 'log-drawer' },
      ),
    ).toBe(false);
  });
});

describe('which elements own their keys', () => {
  it('treats text, date/time, slider, file, textarea, select and contenteditable as editable, and excludes non-text input controls', () => {
    for (const tagName of ['INPUT', 'TEXTAREA', 'SELECT']) {
      expect(isEditableTarget({ tagName })).toBe(true);
    }
    for (const type of ['text', 'search', 'date', 'time', 'range', 'file', 'email']) {
      expect(isEditableTarget({ tagName: 'INPUT', type })).toBe(true);
    }
    expect(isEditableTarget({ tagName: 'input' })).toBe(true);
    expect(isEditableTarget({ tagName: 'DIV', isContentEditable: true })).toBe(true);
    for (const type of ['radio', 'checkbox', 'button', 'submit', 'reset', 'image', 'RADIO', 'Checkbox']) {
      expect(isEditableTarget({ tagName: 'INPUT', type })).toBe(false);
    }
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

    const excludedSeen: string[] = [];
    hasOtherOpenModalDialog(
      {
        querySelector: (selector: string) => {
          excludedSeen.push(selector);
          return null;
        },
      },
      'log-drawer',
    );
    expect(excludedSeen[0]).toContain(':not(#log-drawer)');
  });
});

describe('leaving an editable field on Escape stage one', () => {
  it('moves focus to the enclosing modal dialog instead of dropping to body', () => {
    const blur = vi.fn();
    const modalFocus = vi.fn();
    const doc = { activeElement: null as unknown };
    const modal = { focus: modalFocus };
    const target = {
      blur,
      ownerDocument: doc,
      closest: (selector: string) =>
        selector.includes('[role="dialog"]') ? modal : null,
    };
    doc.activeElement = target;
    modalFocus.mockImplementation(() => {
      doc.activeElement = modal;
    });

    expect(leaveEditableTarget(target)).toBe('modal');
    expect(modalFocus).toHaveBeenCalledWith({ preventScroll: true });
    expect(blur).not.toHaveBeenCalled();
  });

  it('moves focus to the enclosing desktop Backlog or Habits panel when not inside a modal', () => {
    const backlogFocus = vi.fn();
    const habitsFocus = vi.fn();
    const backlogTarget = {
      blur: vi.fn(),
      closest: (selector: string) =>
        selector.includes('.backlog') ? { id: '', focus: backlogFocus } : null,
    };
    const habitsTarget = {
      blur: vi.fn(),
      closest: (selector: string) =>
        selector.includes('#habits-panel')
          ? { id: 'habits-panel', focus: habitsFocus }
          : null,
    };

    expect(leaveEditableTarget(backlogTarget)).toBe('backlog');
    expect(backlogFocus).toHaveBeenCalledWith({ preventScroll: true });
    expect(leaveEditableTarget(habitsTarget)).toBe('habits');
    expect(habitsFocus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it('blurs to the page when outside any modal or desktop panel, or if a container cannot take focus', () => {
    const plainBlur = vi.fn();
    expect(
      leaveEditableTarget({
        blur: plainBlur,
        closest: () => null,
      }),
    ).toBeNull();
    expect(plainBlur).toHaveBeenCalledTimes(1);

    const fallbackBlur = vi.fn();
    const doc = { activeElement: null as unknown };
    const stuckTarget = {
      blur: fallbackBlur,
      ownerDocument: doc,
      closest: () => ({ focus: vi.fn() }),
    };
    doc.activeElement = stuckTarget;
    leaveEditableTarget(stuckTarget);
    expect(fallbackBlur).toHaveBeenCalledTimes(1);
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
    for (const view of ['week', 'cadence']) {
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

describe('@ui-sdk/core shortcuts integration (pinned 0.1.0-beta.24 behavior)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  async function mountShortcutsHarness() {
    vi.resetModules();
    const docTarget = new EventTarget();
    let activeEl: Element | null = null;
    let modalOpen: 'none' | 'note' | 'log' = 'none';
    const fakeDoc = Object.assign(docTarget, {
      get activeElement(): Element | null {
        return activeEl;
      },
      querySelector(selector: string) {
        if (modalOpen === 'note') return {} as Element;
        if (modalOpen === 'log' && !selector.includes(':not(#log-drawer)')) {
          return {} as Element;
        }
        return null;
      },
    });
    vi.stubGlobal('window', {});
    vi.stubGlobal('document', fakeDoc);
    vi.stubGlobal('navigator', { platform: 'Linux x86_64', userAgent: 'vitest' });

    const { shortcuts } = await import('@ui-sdk/core/shortcuts');
    const fired: string[] = [];
    const unsubs: Array<() => void> = [];
    const guard = () => pageShortcutsAllowed(fakeDoc);

    for (const [id, key] of Object.entries(GLOBAL_SHORTCUT_KEYS) as Array<
      [GlobalShortcutId, string]
    >) {
      unsubs.push(
        shortcuts.register(key, () => fired.push(id), {
          when:
            id === 'log'
              ? () =>
                  pageShortcutsAllowed(
                    fakeDoc,
                    modalOpen === 'log' ? { allowOpenDialogId: 'log-drawer' } : undefined,
                  )
              : guard,
        }),
      );
    }
    unsubs.push(
      shortcuts.register('escape', () => fired.push('escape'), { allowInInput: true }),
    );

    const press = (
      key: string,
      target: unknown = { tagName: 'BODY' },
      mods: { ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; shiftKey?: boolean } = {},
    ) => {
      activeEl = target as Element | null;
      const event = Object.assign(new Event('keydown', { cancelable: true }), {
        key,
        code: '',
        ctrlKey: mods.ctrlKey ?? false,
        metaKey: mods.metaKey ?? false,
        altKey: mods.altKey ?? false,
        shiftKey: mods.shiftKey ?? false,
        repeat: false,
        isComposing: false,
        keyCode: 0,
        composedPath: () => [target],
      });
      fakeDoc.dispatchEvent(event);
      return event;
    };

    const cleanup = () => {
      for (const off of unsubs) off();
      shortcuts.destroy();
    };

    return {
      fired,
      press,
      cleanup,
      setModal: (next: 'none' | 'note' | 'log') => {
        modalOpen = next;
      },
    };
  }

  it.each(
    Object.entries(GLOBAL_SHORTCUT_KEYS) as Array<[GlobalShortcutId, string]>,
  )(
    'fires %s (%s) via @ui-sdk/core when free, and rests while typing or behind a modal',
    async (id, key) => {
      const harness = await mountShortcutsHarness();
      try {
        harness.press(key, { tagName: 'DIV' });
        expect(harness.fired).toEqual([id]);

        harness.fired.length = 0;
        harness.press(key, { tagName: 'INPUT', type: 'text' });
        harness.press(key, { tagName: 'TEXTAREA' });
        harness.press(key, { tagName: 'SELECT' });
        expect(harness.fired).toEqual([]);

        harness.setModal('note');
        harness.press(key, { tagName: 'DIV' });
        expect(harness.fired).toEqual([]);
      } finally {
        harness.cleanup();
      }
    },
  );

  it('registers, matches, guards modifiers/radios/Escape, and toggles #log-drawer with L', async () => {
    const harness = await mountShortcutsHarness();
    try {
      // Modified global letters do not fire plain single-key actions.
      harness.press('d', { tagName: 'DIV' }, { ctrlKey: true });
      harness.press('w', { tagName: 'DIV' }, { metaKey: true });
      harness.press('s', { tagName: 'DIV' }, { altKey: true });
      expect(harness.fired).toEqual([]);

      // Non-text inputs (radio/checkbox) do not block Escape.
      harness.press('Escape', { tagName: 'INPUT', type: 'radio' });
      expect(harness.fired).toEqual(['escape']);

      // Escape with allowInInput still reaches the handler inside a text input.
      harness.fired.length = 0;
      harness.press('Escape', { tagName: 'INPUT', type: 'text' });
      expect(harness.fired).toEqual(['escape']);

      // When only #log-drawer is open, L toggles it closed unless typing.
      harness.fired.length = 0;
      harness.setModal('log');
      harness.press('d', { tagName: 'DIV' });
      harness.press('l', { tagName: 'INPUT', type: 'date' });
      harness.press('l', { tagName: 'BUTTON' });
      expect(harness.fired).toEqual(['log']);
    } finally {
      harness.cleanup();
    }
  });
});