/**
 * The keyboard map: one table for the whole page, decided here and read
 * everywhere else (the manual renders it, the tests assert it, the shell and
 * the workspace dispatch from it).
 *
 * The rules the table encodes:
 *
 * - Global keys (the tabs, the panels, /, ?, S) fire only when no
 *   editable element owns the key and no modal dialog is open. While a field
 *   has focus the letters are typing, and the field says so in its hint line.
 * - Per-surface keys (a focused block's, an idea card's, an archive card's)
 *   act only on the focused thing inside their surface, and rest while a
 *   field inside that surface is being edited.
 * - Escape is a ladder, one step per press, never two at once: leave the
 *   field, close the drawer or panel, return to the Day.
 */

export type KeyboardScope =
  | 'global'
  | 'escape'
  | 'day-grid'
  | 'ideas'
  | 'cadence'
  | 'fields';

export interface KeyboardRow {
  /** Stable name a test or a handler can point at. */
  id: string;
  /** The keys as the manual draws them, one part per kbd element. */
  keys: readonly string[];
  /** The ui-sdk shortcut spelling, for rows the SDK dispatches. */
  sdkKeys?: string | undefined;
  scope: KeyboardScope;
  /** What the keys do; the manual prints this verbatim. */
  label: string;
}

export const KEYBOARD_MAP: readonly KeyboardRow[] = [
  // Everywhere, while nothing is being typed in and no dialog is open.
  {
    id: 'day',
    keys: ['D'],
    sdkKeys: 'd',
    scope: 'global',
    label: 'Opens the Day. On a focused block, D duplicates it instead.',
  },
  {
    id: 'week',
    keys: ['W'],
    sdkKeys: 'w',
    scope: 'global',
    label: 'Opens the Week; press W again for the Day.',
  },
  {
    id: 'month',
    keys: ['M'],
    sdkKeys: 'm',
    scope: 'global',
    label: 'Opens the Month; press M again for the Day.',
  },
  {
    id: 'cadence',
    keys: ['C'],
    sdkKeys: 'c',
    scope: 'global',
    label:
      'Opens Cadence, every note and every idea in one place. Press C again there to put the cursor in its search box.',
  },
  {
    id: 'backlog',
    keys: ['B'],
    sdkKeys: 'b',
    scope: 'global',
    label: 'Toggles the Backlog. On a focused block, B sends that block to the backlog instead.',
  },
  {
    id: 'habits',
    keys: ['H'],
    sdkKeys: 'h',
    scope: 'global',
    label: 'Toggles Habits.',
  },
  {
    id: 'log',
    keys: ['L'],
    sdkKeys: 'l',
    scope: 'global',
    label: "Opens (or closes) the day's event log.",
  },
  {
    id: 'session',
    keys: ['S'],
    sdkKeys: 's',
    scope: 'global',
    label:
      'Starts or stops the session at this moment. On a focused block, S acts on that block instead.',
  },
  {
    id: 'note',
    keys: ['/'],
    sdkKeys: '/',
    scope: 'global',
    label: 'Opens the note for the day on screen.',
  },
  {
    id: 'manual',
    keys: ['?'],
    sdkKeys: '?',
    scope: 'global',
    label: 'Opens this manual.',
  },
  // Escape, the ladder.
  {
    id: 'escape',
    keys: ['Escape'],
    scope: 'escape',
    label:
      'One step per press: leave the field you are typing in, close the open drawer or panel, then return to the Day.',
  },
  // The Day grid, on a focused block or on the grid itself.
  {
    id: 'block-edit',
    keys: ['E'],
    scope: 'day-grid',
    label: 'On a focused block: edit its title and time, in place.',
  },
  {
    id: 'block-reschedule',
    keys: ['R'],
    scope: 'day-grid',
    label: 'On a focused block: move it to the next free slot on the day.',
  },
  {
    id: 'block-remove',
    keys: ['Delete'],
    scope: 'day-grid',
    label:
      'On a focused block: remove it. The removal is recorded in the log, and can be undone. A running block is refused until its session stops.',
  },
  {
    id: 'undo-remove',
    keys: ['Ctrl', 'Z'],
    scope: 'day-grid',
    label: 'Undo the last block removal.',
  },
  {
    id: 'grid-new',
    keys: ['Enter'],
    scope: 'day-grid',
    label: 'On the grid: a new block at the next quarter hour. On a block: edit its title and time.',
  },
  {
    id: 'block-move-horizontal',
    keys: ['\u2190', '\u2192'],
    scope: 'day-grid',
    label: 'Move between blocks.',
  },
  {
    id: 'block-move',
    keys: ['\u2191', '\u2193'],
    scope: 'day-grid',
    label: 'Move the focused block by 15 minutes.',
  },
  {
    id: 'block-resize',
    keys: ['Alt', '\u2191', '\u2193'],
    scope: 'day-grid',
    label:
      'Resize the focused block by 15 minutes; hold Shift to move its top edge. While dragging, hold Shift for exact minutes \u2014 the record keeps quarter hours, so the release returns to the grid.',
  },
  {
    id: 'week-move-block',
    keys: ['Alt', '\u2190', '\u2192'],
    scope: 'day-grid',
    label: 'In the week, move the focused block to the previous or next day.',
  },
  // Ideas, on a focused idea card.
  {
    id: 'ideas-move',
    keys: ['J', 'K'],
    scope: 'ideas',
    label: 'On a focused idea card: J moves to the next idea, K to the previous.',
  },
  {
    id: 'ideas-edit',
    keys: ['E'],
    scope: 'ideas',
    label: 'On a focused idea card: edit it in place.',
  },
  {
    id: 'ideas-toggle-done',
    keys: ['X'],
    scope: 'ideas',
    label: 'On a focused idea card: mark it done, or reopen it.',
  },
  // Cadence, on a focused archive card. The archive is read, not edited:
  // E opens a note, and an idea card has no E or X because editing and
  // ticking ideas happen in Ideas, where those verbs live.
  {
    id: 'cadence-move',
    keys: ['J', 'K'],
    scope: 'cadence',
    label: 'On a focused archive card: J and K move between notes and ideas.',
  },
  {
    id: 'cadence-open',
    keys: ['E'],
    scope: 'cadence',
    label: 'On a focused note card: open that note.',
  },
  // While typing.
  {
    id: 'field-typing',
    keys: ['Esc'],
    scope: 'fields',
    label:
      'Leaves the field (above). Until then, letters, digits and punctuation type there, and no global shortcut fires.',
  },
  {
    id: 'field-enter',
    keys: ['Enter'],
    scope: 'fields',
    label:
      'Commits the line being edited: start it, add it, save it, schedule it. In a note, Enter makes a new line instead.',
  },
  {
    id: 'field-save',
    keys: ['Ctrl', 'Enter'],
    scope: 'fields',
    label:
      'Saves the note. Ctrl on Windows and Linux, Command on macOS. In an idea\u2019s body, the same keys save the edit.',
  },
];

export const KEYBOARD_SCOPES: { id: KeyboardScope; heading: string }[] = [
  { id: 'global', heading: 'Everywhere, when nothing is being typed in' },
  { id: 'escape', heading: 'Escape' },
  { id: 'day-grid', heading: 'Day grid' },
  { id: 'ideas', heading: 'Ideas' },
  { id: 'cadence', heading: 'Cadence' },
  { id: 'fields', heading: 'While typing' },
];

/** A global row's description, for the shortcut it registers. */
export function shortcutDescription(id: string): string {
  return KEYBOARD_MAP.find((row) => row.id === id)?.label ?? id;
}

/**
 * The global shortcut keys formatted as a human-readable list directly from
 * `KEYBOARD_MAP`, so field hints and the manual never drift from the table.
 */
export function formatGlobalShortcutKeys(): string {
  const keys = KEYBOARD_MAP.filter((row) => row.scope === 'global').flatMap(
    (row) => row.keys,
  );
  if (keys.length <= 1) return keys[0] ?? '';
  return `${keys.slice(0, -1).join(', ')} and ${keys[keys.length - 1]}`;
}

export type GlobalShortcutId =
  | 'day'
  | 'week'
  | 'month'
  | 'cadence'
  | 'backlog'
  | 'habits'
  | 'log'
  | 'session'
  | 'note'
  | 'manual';

/** The keys that reach each global action, read off the table's global rows. */
export const GLOBAL_SHORTCUT_KEYS: Readonly<Record<GlobalShortcutId, string>> = Object.freeze(
  Object.fromEntries(
    KEYBOARD_MAP.filter(
      (row): row is KeyboardRow & { sdkKeys: string } =>
        row.scope === 'global' && row.sdkKeys !== undefined,
    ).map((row) => [row.id, row.sdkKeys]),
  ) as Record<GlobalShortcutId, string>,
);

const NON_EDITABLE_INPUT_TYPES = new Set([
  'radio',
  'checkbox',
  'button',
  'submit',
  'reset',
  'image',
]);

export const MODAL_DIALOG_SELECTOR = '[role="dialog"], [role="alertdialog"]';
export const BACKLOG_PANEL_SELECTOR = '.backlog';
export const HABITS_PANEL_SELECTOR = '#habits-panel';
export const HABITS_DISCLOSURE_SELECTOR = '[aria-label="Habits"]';
export const DESKTOP_PANEL_SELECTOR = `${BACKLOG_PANEL_SELECTOR}, ${HABITS_PANEL_SELECTOR}`;

/**
 * Whether a target is a field that owns its keys: a text box, a select, a
 * date or time picker, a slider, a file picker, or editable text. Non-text
 * buttons and checks (radio, checkbox, button, submit, reset, image) do not
 * own typing or Escape.
 */
export function isEditableTarget(
  target: { tagName?: string; type?: string; isContentEditable?: boolean } | null | undefined,
): boolean {
  if (!target) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName?.toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag !== 'INPUT') return false;
  const inputType = target.type?.toLowerCase() ?? 'text';
  return !NON_EDITABLE_INPUT_TYPES.has(inputType);
}

/**
 * The modal dialogs that own the keyboard while open: the manual, the note
 * and log drawers, and every ui-sdk dialog or alert dialog that is not
 * hidden or closed. A keep-mounted sheet that is shut stands in the page
 * marked closed, and must not count.
 */
export const OPEN_MODAL_SELECTOR =
  '[role="dialog"][aria-modal="true"]:not([hidden]):not([data-closed]), ' +
  '[role="alertdialog"][aria-modal="true"]:not([hidden]):not([data-closed])';

export function hasOpenModalDialog(doc: Pick<Document, 'querySelector'>): boolean {
  return doc.querySelector(OPEN_MODAL_SELECTOR) !== null;
}

/**
 * Whether any modal dialog other than the named one is open. Used both so `L`
 * can toggle `#log-drawer` closed when it is the topmost modal and so
 * `#log-drawer`'s Escape handler yields to a modal stacked above it.
 */
export function hasOtherOpenModalDialog(
  doc: Pick<Document, 'querySelector'>,
  excludedId: string,
): boolean {
  const selector =
    `[role="dialog"][aria-modal="true"]:not([hidden]):not([data-closed]):not(#${excludedId}), ` +
    '[role="alertdialog"][aria-modal="true"]:not([hidden]):not([data-closed])';
  return doc.querySelector(selector) !== null;
}

/**
 * Whether a global shortcut may fire right now: nothing editable owns focus,
 * and no modal dialog blocks the page. When `allowOpenDialogId` is named,
 * that specific dialog is allowed to toggle itself closed while open (unless
 * another modal dialog is open above or beside it).
 */
export function pageShortcutsAllowed(
  doc: Pick<Document, 'querySelector' | 'activeElement'> | null | undefined =
    typeof document === 'undefined' ? null : document,
  options?: { allowOpenDialogId?: string },
): boolean {
  if (!doc) return false;
  if (isEditableTarget(doc.activeElement)) return false;
  if (options?.allowOpenDialogId) {
    return !hasOtherOpenModalDialog(doc, options.allowOpenDialogId);
  }
  return !hasOpenModalDialog(doc);
}

export type LeftFieldContainer = 'modal' | 'backlog' | 'habits' | null;

/**
 * Leaves an editable field on Escape's first step. Inside a modal dialog
 * or a desktop rail panel, focus moves to that enclosing container (which
 * carries `tabIndex={-1}`) instead of dropping onto `document.body` outside
 * the focus trap or panel shortcut boundary.
 */
export function leaveEditableTarget(
  target: {
    closest?: (selector: string) => unknown;
    blur: () => void;
    ownerDocument?: { activeElement: unknown } | null;
  } | null | undefined,
): LeftFieldContainer {
  if (!target) return null;
  const focusContainer = (node: unknown): boolean => {
    if (node && typeof (node as { focus?: unknown }).focus === 'function') {
      (node as { focus: (opts?: FocusOptions) => void }).focus({ preventScroll: true });
      if (target.ownerDocument?.activeElement === target) target.blur();
      return true;
    }
    return false;
  };
  const modal = target.closest?.(MODAL_DIALOG_SELECTOR);
  if (focusContainer(modal)) return 'modal';
  const panel = target.closest?.(DESKTOP_PANEL_SELECTOR);
  if (focusContainer(panel)) {
    return (panel as { id?: string }).id === 'habits-panel' ? 'habits' : 'backlog';
  }
  target.blur();
  return null;
}

export type EscapeStage = 'leave-field' | 'close-drawer' | 'return-day';

export interface EscapeContext {
  /** Focus is in a field that owns this Escape (its handler cancels the edit). */
  fieldOwnsEscape: boolean;
  /** Focus is in any editable element. */
  editable: boolean;
  /** A hand-rolled drawer or desktop panel is open (manual, note, log, backlog, habits). */
  drawerOpen: boolean;
  view: string;
}

/**
 * Escape's one step for this press, in ladder order. A field that owns the
 * key (its handler cancels the edit) is left alone entirely; any other field
 * is left first, then the drawer closes, then the Day comes back. ui-sdk
 * sheets and dialogs close themselves and pause the page shortcut, so they
 * never reach this decision.
 */
export function escapeStage(ctx: EscapeContext): EscapeStage | null {
  if (ctx.fieldOwnsEscape) return null;
  if (ctx.editable) return 'leave-field';
  if (ctx.drawerOpen) return 'close-drawer';
  if (ctx.view !== 'day') return 'return-day';
  return null;
}

export interface EscapeTargetLike {
  tagName?: string;
  type?: string;
  isContentEditable?: boolean;
  closest?: (selector: string) => unknown;
  blur: () => void;
  ownerDocument?: { activeElement: unknown } | null;
}

/**
 * Executes one step of the shell's Escape ladder: leaves a plain field
 * (returning focus to its enclosing modal or desktop panel), closes an open
 * hand-rolled drawer or desktop Backlog/Habits panel, or returns to the Day.
 */
export function executeShellEscape(args: {
  target: EscapeTargetLike | null;
  narrow: boolean;
  manualOpen: boolean;
  noteOpen: boolean;
  logOpen: boolean;
  habitsOpen: boolean;
  backlogOpen: boolean;
  blurredPanel: 'backlog' | 'habits' | null;
  view: string;
  onBlurredPanel: (panel: 'backlog' | 'habits' | null) => void;
  closeManual: () => void;
  closeNote: () => void;
  closeLog: () => void;
  closeHabits: () => void;
  closeBacklog: () => void;
  returnToDay: () => void;
}): EscapeStage | null {
  const { target } = args;
  const desktopHabitsOpen =
    !args.narrow &&
    args.habitsOpen &&
    (target?.closest?.(`${HABITS_PANEL_SELECTOR}, ${HABITS_DISCLOSURE_SELECTOR}`) != null ||
      args.blurredPanel === 'habits');
  const desktopBacklogOpen = !args.narrow && args.backlogOpen;
  const stage = escapeStage({
    fieldOwnsEscape: target?.closest?.('[' + FIELD_ESCAPE_ATTR + ']') != null,
    editable: isEditableTarget(target),
    drawerOpen:
      args.manualOpen ||
      args.noteOpen ||
      args.logOpen ||
      desktopHabitsOpen ||
      desktopBacklogOpen,
    view: args.view,
  });
  if (stage === 'leave-field') {
    const left = leaveEditableTarget(target);
    args.onBlurredPanel(left === 'backlog' || left === 'habits' ? left : null);
  } else if (stage === 'close-drawer') {
    args.onBlurredPanel(null);
    if (args.manualOpen) args.closeManual();
    else if (args.noteOpen) args.closeNote();
    else if (args.logOpen) args.closeLog();
    else if (desktopHabitsOpen) args.closeHabits();
    else if (desktopBacklogOpen) args.closeBacklog();
  } else if (stage === 'return-day') {
    args.onBlurredPanel(null);
    args.returnToDay();
  }
  return stage;
}

/** What a key press on a card list asks for, once it is allowed to act. */
export type CardListAction = 'next' | 'prev' | 'edit' | 'toggle-done';

/**
 * The card lists' keyboard map, decided before any DOM is touched: J/K move,
 * E edits (or opens, in the archive), X toggles done. A press carrying a
 * modifier, or made while the person is typing in a field, is never the
 * list's to take.
 */
export function cardListAction(args: {
  key: string;
  inField: boolean;
  modified: boolean;
}): CardListAction | null {
  if (args.inField || args.modified) return null;
  switch (args.key.toLowerCase()) {
    case 'j':
      return 'next';
    case 'k':
      return 'prev';
    case 'e':
      return 'edit';
    case 'x':
      return 'toggle-done';
    default:
      return null;
  }
}

/**
 * The attribute a field (or its form) carries when its own Escape handler
 * owns the key: cancelling an edit, clearing a line, cancelling a note.
 * The shell's capture-phase stage of the ladder reads it, so those fields
 * keep their one step and the page never takes a second one.
 */
export const FIELD_ESCAPE_ATTR = 'data-escape-handles';

