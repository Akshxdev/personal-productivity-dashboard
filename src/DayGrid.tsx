import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  FocusEvent as ReactFocusEvent,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { bindDrag, dragThreshold } from '@ui-sdk/core';
import { Button } from '@ui-sdk/react/button';
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from '@ui-sdk/react/menu';
import { Icon } from './ui/Icon';
import { FieldHint } from './app/FieldHint';
import { DAY_START_HOUR, MINUTES_PER_DAY } from '../service/day.mjs';
import type { BlockPatch, DayBlock } from './api';
import {
  DAY_MINUTES,
  MIN_DURATION_MINUTES,
  SNAP_MINUTES,
  blockAtMinute,
  blockHeight,
  blockTop,
  clampRange,
  conflictIds,
  fitCreateRange,
  layoutDay,
  minVisualSpanMinutes,
  moveRange,
  nextFreeRange,
  overlapsOf,
  planPush,
  resizeRange,
  resizeRangeTop,
  roundRangeToGrid,
  snappedDeltaMinutes,
  snappedMinutesAtOffset,
  type MinuteRange,
  type PushPlan,
} from './blocks';
import { OUTCOME_LABEL, coverageLabel, formatDuration } from './coverage';
import { formatDayMinutes } from './time';
import { focusBlock as focusBlockRef } from './app/focus';
import { withPendingPatches, type BlockActionResult } from './app/writes';
import type { BacklogDropResult } from './backlog';

/**
 * The clock label lives in a pure module (src/time.ts) so alert, backlog and
 * log code can format a time without importing the grid. Re-exported here
 * because the grid is where every caller has always found it.
 */
export { formatDayMinutes };

export const HOUR_HEIGHT = 54;
export const GRID_HEIGHT = MINUTES_PER_DAY * (HOUR_HEIGHT / 60);

/** The sealed notice's id, so the grid can point at the sentence. */
const SEALED_NOTE_ID = 'day-grid-sealed';
/** The explicit Off-day notice's id, so the grid can point at its card. */
const OFF_NOTE_ID = 'day-grid-off';
/** No pending patches, in one object, so the memo is not rebuilt each render. */
const EMPTY_PATCHES: ReadonlyMap<string, BlockPatch> = new Map();

/** Every grid time, for the inline editor's start and end selects. */
const QUARTER_MINUTES: readonly number[] = Array.from({ length: 97 }, (_, i) => i * 15);

/**
 * What the grid is saying outside a block: a confirmed outcome, a refusal, or
 * the running block's stop-then-remove offer. The undo offer is not here: it
 * follows the workspace's last removal, so it survives this grid re-rendering.
 */
type GridNotice =
  | { kind: 'status'; text: string }
  | { kind: 'error'; text: string }
  | { kind: 'running'; block: DayBlock };

/** The clock an editor option reads: the day's last edge is 24:00, not 00:00. */
function quarterLabel(minutes: number): string {
  return minutes === DAY_MINUTES ? '24:00' : formatDayMinutes(minutes);
}

// One rule per hour, plus the closing rule at 24:00.
const HOUR_OFFSETS = Array.from({ length: MINUTES_PER_DAY / 60 + 1 }, (_, index) => index);

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function rangeLabel(range: MinuteRange): string {
  return `${formatDayMinutes(range.startMin)} – ${formatDayMinutes(range.endMin)}`;
}

function rangeDuration(range: MinuteRange): string {
  return formatDuration(range.endMin - range.startMin);
}

/** Only the edges that changed, so a move stays a move and a resize a resize. */
function timePatch(from: MinuteRange, to: MinuteRange): BlockPatch {
  const patch: BlockPatch = {};
  if (to.startMin !== from.startMin) patch.startMin = to.startMin;
  if (to.endMin !== from.endMin) patch.endMin = to.endMin;
  return patch;
}

/** The backlog panel under the pointer, if any. */
function backlogUnderPointer(x: number, y: number): boolean {
  if (typeof document === 'undefined') return false;
  const element = document.elementFromPoint(x, y);
  return element instanceof Element && element.closest('[data-block-drop="backlog"]') !== null;
}

interface DraftBlock {
  id: string;
  startMin: number;
  endMin: number;
  title: string;
  status: 'editing' | 'saving' | 'failed';
  error: string | null;
}

type DragMode = 'move' | 'resize-start' | 'resize-end';

interface DragPreview {
  id: string;
  mode: DragMode;
  origin: MinuteRange;
  range: MinuteRange;
  /** Shift is held: the preview is exact, the commit returns to the grid. */
  exact: boolean;
  /** What a move would do to the blocks under it. Null while resizing. */
  push: PushPlan | null;
  /** The reason the current preview cannot be committed, if it cannot. */
  refusal: string | null;
  /** The pointer is over the backlog row. */
  dropTarget: 'backlog' | null;
  /** Viewport pointer coordinates used for floating drop-target portal ghost. */
  pointerX?: number;
  pointerY?: number;
}

/** One block's before and after, kept so the last move can be undone. */
interface MoveChange {
  id: string;
  title: string;
  from: MinuteRange;
  to: MinuteRange;
}

interface LastMove {
  label: string;
  changes: MoveChange[];
}

export interface DayGridProps {
  /** The displayed day key. Blocks belong to it. */
  day: string;
  /** Blocks for the displayed day, from the cache or the service. */
  blocks: readonly DayBlock[];
  /** Minutes since midnight, used to place a keyboard-created block. Null
   * on a day that is not today: there is no present minute to start from. */
  nowMinutes: number | null;
  /** Ids whose last write was refused; each carries a 'not saved' mark. */
  unsavedIds: ReadonlySet<string>;
  /** The block with an open session, if any. */
  runningId: string | null;
  /** hh:mm:ss of the open session, or null when nothing runs. */
  elapsed: string | null;
  /** A sealed day is over and immutable: every write is refused. */
  sealed: boolean;
  /** An explicit Off day is muted and read-only until resumed. */
  markedOff?: boolean;
  /**
   * Blocks whose patch the service has not answered yet. Each is drawn where
   * the person put it and marked as pending; nothing here says saved.
   */
  pendingPatches?: ReadonlyMap<string, BlockPatch> | undefined;
  /** Start or stop the block's session; the caller decides which. Resolves
   * true when the session actually started or stopped, so stop-then-remove
   * chains on the answer rather than on hope. */
  onToggleSession: (block: DayBlock) => Promise<boolean> | void;
  /** Persist a new block; resolves with it, or null when the write failed. */
  onCreate: (range: MinuteRange, title: string) => Promise<DayBlock | null>;
  /** Persist a move, resize, rename or retime. Resolves true only when the
   * service confirmed the change; the row changes when the answer does. */
  onPatch: (id: string, patch: BlockPatch) => Promise<boolean>;
  /** Remove a block as a recorded event. Resolves with the service's answer:
   * the removed snapshot, or the refusal sentence. Absent hides the action. */
  onRemove?: ((block: DayBlock) => Promise<BlockActionResult>) | undefined;
  /** Duplicate a block. Absent hides the action. */
  onDuplicate?: ((block: DayBlock) => Promise<BlockActionResult>) | undefined;
  /** The block whose removal the service last confirmed, offered for undo. */
  lastRemoved?: DayBlock | null | undefined;
  /** Undo the last removal. Absent hides the undo offer. */
  onUndoRemove?: (() => Promise<BlockActionResult>) | undefined;
  /** Let the last removal stand, taking the undo offer away. */
  onDismissRemoved?: (() => void) | undefined;
  /** Send a block to the backlog, where it becomes (or reopens) an item.
   * Absent hides the drag target and the B key. */
  onSendToBacklog?: ((block: DayBlock) => Promise<BacklogDropResult>) | undefined;
  /** The backlog lights up while a block is over it. */
  onBacklogDropTargetChange?: ((active: boolean) => void) | undefined;
  /** Overlays pinned to the grid coordinates, such as the now line. */
  children?: ReactNode;
  sealedNoteId?: string | undefined;
  offNoteId?: string | undefined;
  /** Resume an explicit Off day from the empty/off card. */
  onResumeDay?: (() => void | Promise<void>) | undefined;
  resumeBusy?: boolean | undefined;
  /**
   * Bumped by the Schedule task action. Each change opens a fresh
   * draft (or focuses the open one), even when the grid was hidden behind
   * another view on the previous paint.
   */
  createSignal?: number | undefined;
  onConsumeCreateSignal?: (() => void) | undefined;
  /** Preview of a backlog row currently being dragged over this DayGrid. */
  externalDropPreview?:
    | { title: string; day: string; startMin: number; endMin: number }
    | null
    | undefined;
  /** Active "Pick on timeline" mode for placing a backlog item with one click. */
  placingItem?:
    | { id: string; title: string; durationMinutes: number }
    | null
    | undefined;
  onPlaceItem?: ((startMin: number) => Promise<boolean | string>) | undefined;
  onCancelPlace?: (() => void) | undefined;
}

/**
 * The interactive day. A plain hour grid until the pointer touches it:
 * click an empty spot to create, drag the body to move, drag either edge to
 * resize. Every coordinate is minutes since midnight, snapped to 15 unless
 * Shift asks for exact minutes. A move that lands on other blocks shows what
 * it would push before release; a resize that would overlap refuses with a
 * reason instead of writing an overlap.
 */
export function DayGrid({
  day,
  blocks,
  nowMinutes,
  unsavedIds,
  runningId,
  elapsed,
  sealed,
  markedOff = false,
  pendingPatches,
  onToggleSession,
  onCreate,
  onPatch,
  onRemove,
  onDuplicate,
  lastRemoved,
  onUndoRemove,
  onDismissRemoved,
  onSendToBacklog,
  onBacklogDropTargetChange,
  children,
  sealedNoteId = SEALED_NOTE_ID,
  offNoteId = OFF_NOTE_ID,
  onResumeDay,
  resumeBusy = false,
  createSignal = 0,
  onConsumeCreateSignal,
  externalDropPreview = null,
  placingItem = null,
  onPlaceItem,
  onCancelPlace,
}: DayGridProps) {
  const locked = sealed || markedOff;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editStartMin, setEditStartMin] = useState(0);
  const [editEndMin, setEditEndMin] = useState(0);
  const [editBusy, setEditBusy] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState<{
    blockId: string;
    action: 'remove' | 'duplicate' | 'stop-remove';
  } | null>(null);
  const [notice, setNotice] = useState<GridNotice | null>(null);
  const [undoBusy, setUndoBusy] = useState(false);
  const [undoError, setUndoError] = useState<string | null>(null);
  const [draft, setDraft] = useState<DraftBlock | null>(null);
  const [drag, setDrag] = useState<DragPreview | null>(null);
  const [hoverMin, setHoverMin] = useState<number | null>(null);
  const [placeBusy, setPlaceBusy] = useState(false);
  const [placeError, setPlaceError] = useState<string | null>(null);
  const [justCreatedId, setJustCreatedId] = useState<string | null>(null);
  const [sessionStartId, setSessionStartId] = useState<string | null>(null);
  const prevRunningId = useRef<string | null>(null);
  // The move's own undo: one level, the last committed drag or keyboard move.
  const [lastMove, setLastMove] = useState<LastMove | null>(null);
  const [moveBusy, setMoveBusy] = useState(false);
  const [moveError, setMoveError] = useState<string | null>(null);
  const [backlogBusyId, setBacklogBusyId] = useState<string | null>(null);
  // Synchronous guard: two key repeats in one frame must not send two moves
  // from the same origin before the busy state renders.
  const moveInFlight = useRef(false);

  const gridRef = useRef<HTMLDivElement | null>(null);
  const blockRefs = useRef(new Map<string, HTMLElement>());
  const dragCleanup = useRef<(() => void) | null>(null);
  const draftRef = useRef<DraftBlock | null>(null);
  draftRef.current = draft;
  const dragRef = useRef<DragPreview | null>(null);
  // Mirrored so a drag handler does not re-subscribe on every parent render.
  const backlogTargetChange = useRef(onBacklogDropTargetChange);
  backlogTargetChange.current = onBacklogDropTargetChange;

  const showDrag = useCallback((next: DragPreview | null) => {
    dragRef.current = next;
    setDrag(next);
  }, []);

  // Blocks displaced by interruption stay in the day projection so worked
  // minutes remain attributed, but they are not active slots: the timeline
  // never draws, lays out, focuses or overlaps them again.
  const activeBlocks = useMemo(
    () => blocks.filter((block) => !block.interrupted),
    [blocks],
  );

  const orderedBlocks = useMemo(
    () => [...activeBlocks].sort((a, b) => a.startMin - b.startMin || a.id.localeCompare(b.id)),
    [activeBlocks],
  );

  // A new day is a new plan: nobody's selection or half-typed title carries over.
  useEffect(() => {
    setSelectedId(null);
    setEditingId(null);
    setDraft(null);
    setDrag(null);
    setLastMove(null);
    setMoveError(null);
    setNotice(null);
    setUndoError(null);
    setActionBusy(null);
    setJustCreatedId(null);
    setSessionStartId(null);
    setPlaceError(null);
    backlogTargetChange.current?.(false);
  }, [day]);

  useEffect(() => {
    setPlaceError(null);
    setPlaceBusy(false);
  }, [placingItem?.id]);

  // Session start is a state change; mark it so the motion plays once, never on
  // first paint and never on a keyboard-repeat action.
  useEffect(() => {
    const prev = prevRunningId.current;
    prevRunningId.current = runningId;
    if (runningId && runningId !== prev) {
      setSessionStartId(runningId);
      const timer = window.setTimeout(() => {
        setSessionStartId((current) => (current === runningId ? null : current));
      }, 220);
      return () => window.clearTimeout(timer);
    }
    if (!runningId) setSessionStartId(null);
    return;
  }, [runningId]);

  useEffect(() => {
    return () => {
      dragCleanup.current?.();
      backlogTargetChange.current?.(false);
    };
  }, []);

  const focusBlock = useCallback((id: string) => {
    blockRefs.current.get(id)?.focus();
  }, []);

  const select = useCallback(
    (id: string) => {
      setSelectedId(id);
      focusBlock(id);
    },
    [focusBlock],
  );

  const moveSelection = useCallback(
    (step: number): boolean => {
      if (orderedBlocks.length === 0) return false;
      const index = orderedBlocks.findIndex((block) => block.id === selectedId);
      const nextIndex = index === -1 ? (step > 0 ? 0 : orderedBlocks.length - 1) : index + step;
      const next = orderedBlocks[nextIndex];
      if (!next) return false;
      select(next.id);
      return true;
    },
    [orderedBlocks, selectedId, select],
  );

  /**
   * The blocks a range would newly overlap. An overlap that was already there
   * is not this edit's doing: the existing mark stays, and the edit is judged
   * only on what it adds.
   */
  const freshOverlaps = useCallback(
    (block: DayBlock, range: MinuteRange): DayBlock[] => {
      const existing = new Set(overlapsOf(block, activeBlocks, block.id).map((other) => other.id));
      return overlapsOf(range, activeBlocks, block.id).filter((other) => !existing.has(other.id));
    },
    [activeBlocks],
  );

  /** Why a resize cannot land, in the words the notice will show. */
  const resizeRefusal = useCallback(
    (block: DayBlock, range: MinuteRange): string | null => {
      const first = freshOverlaps(block, range)[0];
      if (!first) return null;
      return `“${first.title}” is already at ${rangeLabel(first)}. Shorten this block or move the other one.`;
    },
    [freshOverlaps],
  );

  /**
   * Apply a set of time changes in order, one answer at a time. Nothing says
   * saved before the service confirms; whatever landed is kept for undo even
   * when a later change is refused.
   */
  const commitChanges = useCallback(
    async (label: string, changes: { block: DayBlock; from: MinuteRange; to: MinuteRange }[]) => {
      if (locked || moveBusy || moveInFlight.current) return;
      const real = changes.filter(
        (change) =>
          change.from.startMin !== change.to.startMin ||
          change.from.endMin !== change.to.endMin,
      );
      if (real.length === 0) return;

      moveInFlight.current = true;
      setMoveBusy(true);
      setMoveError(null);
      const done: MoveChange[] = [];
      let failure: string | null = null;

      for (const change of real) {
        const patch = timePatch(change.from, change.to);
        const saved = await onPatch(change.block.id, patch).catch(() => false);
        if (!saved) {
          failure = `“${change.block.title}” was not saved. The record did not confirm the change.`;
          break;
        }
        done.push({
          id: change.block.id,
          title: change.block.title,
          from: change.from,
          to: change.to,
        });
      }

      moveInFlight.current = false;
      setMoveBusy(false);
      if (done.length > 0) {
        setLastMove({ label, changes: done });
        setNotice(null);
      }
      if (failure) {
        setMoveError(failure);
        setNotice({ kind: 'error', text: failure });
      }
    },
    [locked, moveBusy, onPatch],
  );

  /** Resize through the same refusal rule as the pointer. */
  const commitResize = useCallback(
    (block: DayBlock, range: MinuteRange) => {
      const target = roundRangeToGrid(range);
      const refusal = resizeRefusal(block, target);
      if (refusal) {
        setNotice({ kind: 'error', text: refusal });
        return;
      }
      void commitChanges(`Resized “${block.title}” to ${rangeLabel(target)}`, [
        { block, from: { startMin: block.startMin, endMin: block.endMin }, to: target },
      ]);
    },
    [commitChanges, resizeRefusal],
  );

  const runUndoMove = useCallback(async () => {
    if (!lastMove || moveBusy || moveInFlight.current) return;
    moveInFlight.current = true;
    setMoveBusy(true);
    setMoveError(null);
    const remaining: MoveChange[] = [];
    let failure: string | null = null;

    for (const change of lastMove.changes) {
      const saved = await onPatch(change.id, {
        startMin: change.from.startMin,
        endMin: change.from.endMin,
      }).catch(() => false);
      if (!saved) {
        remaining.push(change);
        failure = `“${change.title}” could not be put back. The record did not confirm it.`;
      }
    }

    moveInFlight.current = false;
    setMoveBusy(false);
    setLastMove(remaining.length > 0 ? { ...lastMove, changes: remaining } : null);
    if (failure) {
      setMoveError(failure);
      setNotice({ kind: 'error', text: failure });
    } else {
      setNotice({ kind: 'status', text: 'The move was undone.' });
    }
  }, [lastMove, moveBusy, onPatch]);

  // ---------------- inline editing (title and time) ----------------

  const startEditing = useCallback(
    (block: DayBlock) => {
      if (locked) return;
      setSelectedId(block.id);
      setNotice((current) => (current?.kind === 'running' ? null : current));
      setEditingId(block.id);
      setEditTitle(block.title);
      setEditStartMin(block.startMin);
      setEditEndMin(block.endMin);
      setEditError(null);
      setEditBusy(false);
    },
    [locked],
  );

  const closeEditing = useCallback(
    (id: string | null, restoreFocus: boolean) => {
      setEditingId(null);
      setEditError(null);
      setEditBusy(false);
      if (id && restoreFocus) {
        requestAnimationFrame(() => focusBlockRef(blockRefs.current, id));
      }
    },
    [],
  );

  /**
   * Save the inline edit. The editor stays open, busy, while the service
   * answers: it closes only on the confirmed answer, and a refusal leaves the
   * typed values in place with the reason, ready to try again. Nothing here
   * says saved before that answer.
   */
  const saveEditing = useCallback(async () => {
    const id = editingId;
    const block = activeBlocks.find((candidate) => candidate.id === id);
    if (!id || !block || editBusy) return;

    const title = editTitle.trim();
    if (title.length === 0) {
      setEditError('Give the block a title.');
      return;
    }
    if (editEndMin <= editStartMin) {
      setEditError('End time must be after the start time.');
      return;
    }

    const patch: BlockPatch = {};
    if (title !== block.title) patch.title = title;
    if (editStartMin !== block.startMin) patch.startMin = editStartMin;
    if (editEndMin !== block.endMin) patch.endMin = editEndMin;
    if (Object.keys(patch).length === 0) {
      closeEditing(id, true);
      return;
    }

    setEditBusy(true);
    setEditError(null);
    const saved = await onPatch(id, patch).catch(() => false);
    if (saved) {
      closeEditing(id, true);
      setNotice({ kind: 'status', text: `Saved “${title}”.` });
    } else {
      setEditBusy(false);
      setEditError('Not saved. The service did not confirm this change. Try again.');
    }
  }, [activeBlocks, closeEditing, editBusy, editEndMin, editStartMin, editTitle, editingId, locked, onPatch]);

  const cancelEditing = useCallback(() => {
    if (editBusy) return;
    closeEditing(editingId, true);
  }, [closeEditing, editBusy, editingId]);

  const onEditKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      event.stopPropagation();
      if (event.key === 'Escape') {
        event.preventDefault();
        cancelEditing();
      }
    },
    [cancelEditing],
  );

  // ---------------- block actions: remove, undo, duplicate ----------------

  /** Put focus on the block after the one that just went, or on the grid. */
  const focusAfterRemoval = useCallback(
    (removedId: string, orderedIds: readonly string[]) => {
      const removedIndex = orderedIds.indexOf(removedId);
      const neighbour =
        orderedIds.slice(removedIndex + 1).find((id) => id !== removedId) ??
        orderedIds.slice(0, removedIndex).reverse().find((id) => id !== removedId);
      requestAnimationFrame(() => {
        if (neighbour && focusBlockRef(blockRefs.current, neighbour)) return;
        gridRef.current?.focus();
      });
    },
    [],
  );

  const runRemove = useCallback(
    async (block: DayBlock, action: 'remove' | 'stop-remove'): Promise<BlockActionResult> => {
      if (!onRemove) return { ok: false, detail: 'Removal is not available here.' };
      const orderedIds = orderedBlocks.map((candidate) => candidate.id);
      setActionBusy({ blockId: block.id, action });
      const result = await onRemove(block);
      setActionBusy(null);
      if (result.ok) {
        // The removal is now the newest edit: Ctrl+Z must undo it, not the
        // move that came before it.
        setLastMove(null);
        setNotice(null);
        focusAfterRemoval(block.id, orderedIds);
      } else {
        setNotice({ kind: 'error', text: result.detail });
      }
      return result;
    },
    [focusAfterRemoval, onRemove, orderedBlocks],
  );

  /**
   * Stop a running block's session, then remove it — in that order, each on
   * its own answer. The stop is not claimed until the service confirms it,
   * and the removal only starts after that.
   */
  const runStopThenRemove = useCallback(
    async (block: DayBlock) => {
      setActionBusy({ blockId: block.id, action: 'stop-remove' });
      let stopped = false;
      try {
        stopped = (await onToggleSession(block)) === true;
      } catch {
        stopped = false;
      }
      if (stopped !== true) {
        setActionBusy(null);
        setNotice({
          kind: 'error',
          text: `The session for “${block.title}” was not stopped, so the block was not removed.`,
        });
        return;
      }
      setActionBusy({ blockId: block.id, action: 'remove' });
      await runRemove(block, 'stop-remove');
    },
    [onToggleSession, runRemove],
  );

  /**
   * Remove, with the running refusal answered in the open: a running block is
   * not sent to the service at all from here, and the offer is stop, then
   * remove, as two recorded acts.
   */
  const attemptRemove = useCallback(
    (block: DayBlock) => {
      if (locked || actionBusy) return;
      if (runningId === block.id) {
        setNotice({ kind: 'running', block });
        return;
      }
      void runRemove(block, 'remove');
    },
    [actionBusy, locked, runRemove, runningId],
  );

  const runDuplicate = useCallback(
    async (block: DayBlock): Promise<BlockActionResult> => {
      if (!onDuplicate) return { ok: false, detail: 'Duplicating is not available here.' };
      setActionBusy({ blockId: block.id, action: 'duplicate' });
      const result = await onDuplicate(block);
      setActionBusy(null);
      if (result.ok) {
        setSelectedId(result.block.id);
        setJustCreatedId(result.block.id);
        window.setTimeout(() => {
          setJustCreatedId((current) => (current === result.block.id ? null : current));
        }, 220);
        setNotice({ kind: 'status', text: `Duplicated “${block.title}”.` });
        requestAnimationFrame(() => focusBlock(result.block.id));
      } else {
        setNotice({ kind: 'error', text: result.detail });
      }
      return result;
    },
    [focusBlock, onDuplicate],
  );

  const runUndo = useCallback(async () => {
    if (!onUndoRemove || undoBusy) return;
    setUndoBusy(true);
    setUndoError(null);
    const result = await onUndoRemove();
    setUndoBusy(false);
    if (result.ok) {
      setNotice({ kind: 'status', text: `Restored “${result.block.title}”.` });
      setSelectedId(result.block.id);
      requestAnimationFrame(() => focusBlock(result.block.id));
    } else {
      setUndoError(result.detail);
    }
  }, [focusBlock, onUndoRemove, undoBusy]);

  const dismissUndo = useCallback(() => {
    onDismissRemoved?.();
    setUndoError(null);
    requestAnimationFrame(() => gridRef.current?.focus());
  }, [onDismissRemoved]);

  /**
   * Undo, in the order the person made the facts: the last move first, then
   * the last removal. Both offers may be on screen; the most recent edit wins.
   */
  const undoLast = useCallback(() => {
    if (lastMove) {
      void runUndoMove();
      return;
    }
    if (lastRemoved && onUndoRemove) void runUndo();
  }, [lastMove, lastRemoved, onUndoRemove, runUndo, runUndoMove]);

  // ---------------- backlog and reschedule, by pointer or key ----------------

  const sendToBacklog = useCallback(
    async (block: DayBlock) => {
      if (!onSendToBacklog || backlogBusyId !== null || locked) return;
      if (runningId === block.id) {
        setNotice({
          kind: 'error',
          text: 'Stop the session before sending this block to the backlog.',
        });
        return;
      }
      setBacklogBusyId(block.id);
      const result = await onSendToBacklog(block).catch(
        (): BacklogDropResult => ({ ok: false, detail: 'The service did not answer.' }),
      );
      setBacklogBusyId(null);
      setNotice({ kind: result.ok ? 'status' : 'error', text: result.detail });
      if (result.ok) {
        // The block may have left the day. The backlog row takes focus when it
        // can; this only rescues focus when nothing else claimed it.
        requestAnimationFrame(() => {
          const active = document.activeElement;
          if (!active || active === document.body || active === gridRef.current) {
            gridRef.current?.focus();
          }
        });
      }
    },
    [backlogBusyId, locked, onSendToBacklog, runningId],
  );

  /** The keyboard's schedule: the next free slot on this day. */
  const reschedule = useCallback(
    (block: DayBlock) => {
      if (locked) return;
      const duration = block.endMin - block.startMin;
      const next = nextFreeRange(activeBlocks, duration, block.endMin, block.id);
      if (!next) {
        setNotice({ kind: 'error', text: 'No free slot is left on this day.' });
        return;
      }
      void commitChanges(`Moved “${block.title}” to ${rangeLabel(next)}`, [
        { block, from: { startMin: block.startMin, endMin: block.endMin }, to: next },
      ]);
    },
    [activeBlocks, commitChanges, locked],
  );

  const handleMenuAction = useCallback(
    async (block: DayBlock, value: string) => {
      if (value === 'toggle') {
        onToggleSession(block);
        return;
      }
      if (value === 'edit') {
        startEditing(block);
        return;
      }
      if (value === 'backlog') {
        void sendToBacklog(block);
        return;
      }
      if (value === 'reschedule') {
        reschedule(block);
        return;
      }
      if (value === 'duplicate') {
        const result = await runDuplicate(block);
        if (!result.ok) throw new Error(result.detail);
        return;
      }
      if (value === 'remove') {
        if (runningId === block.id) {
          setNotice({ kind: 'running', block });
          return;
        }
        const result = await runRemove(block, 'remove');
        if (!result.ok) throw new Error(result.detail);
      }
    },
    [onToggleSession, reschedule, runDuplicate, runRemove, runningId, sendToBacklog, startEditing],
  );

  // ---------------- keyboard ----------------

  /**
   * The block's keys, on its own aria-keyshortcuts: S start or stop, E or
   * Enter edit title and time, D duplicate, Delete remove, B send to the
   * backlog, R reschedule into the next free slot, Alt+Arrow resize (Shift for
   * the top edge). Ctrl+Z undoes the last move, or the last removal from
   * anywhere in the grid. Plain letters act only with the block focused and
   * no modifier held; arrows keep their selection and geometry meanings.
   */
  const onBlockKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>, block: DayBlock) => {
      if (editingId === block.id) return;

      if (event.ctrlKey && !event.altKey && !event.metaKey && (event.key === 'z' || event.key === 'Z')) {
        if (lastMove || (lastRemoved && onUndoRemove)) {
          event.preventDefault();
          undoLast();
        }
        return;
      }

      // Tab is not ours. It moves focus out of the grid like it does everywhere
      // else, so a keyboard user is never trapped in the plan.

      if (event.altKey && !event.metaKey && !event.ctrlKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
        event.preventDefault();
        const direction = event.key === 'ArrowDown' ? 1 : -1;
        const delta = direction * MIN_DURATION_MINUTES;
        const range = event.shiftKey
          ? resizeRangeTop(block, delta)
          : resizeRange(block, delta);
        commitResize(block, range);
        return;
      }

      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        moveSelection(event.key === 'ArrowRight' ? 1 : -1);
        return;
      }

      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        event.preventDefault();
        const direction = event.key === 'ArrowDown' ? 1 : -1;
        void commitChanges(`Moved “${block.title}”`, [
          {
            block,
            from: { startMin: block.startMin, endMin: block.endMin },
            to: roundRangeToGrid(moveRange(block, direction * MIN_DURATION_MINUTES)),
          },
        ]);
        return;
      }

      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (actionBusy || editBusy || moveBusy) return;

      if (event.key === 's' || event.key === 'S') {
        if (locked) return;
        event.preventDefault();
        onToggleSession(block);
        return;
      }

      if (event.key === 'Enter' || event.key === 'e' || event.key === 'E') {
        if (locked) return;
        event.preventDefault();
        startEditing(block);
        return;
      }

      if (event.key === 'b' || event.key === 'B') {
        if (locked || !onSendToBacklog) return;
        event.preventDefault();
        event.stopPropagation();
        void sendToBacklog(block);
        return;
      }

      if (event.key === 'r' || event.key === 'R') {
        if (locked) return;
        event.preventDefault();
        reschedule(block);
        return;
      }

      if (event.key === 'd' || event.key === 'D') {
        if (locked || !onDuplicate) return;
        event.preventDefault();
        void runDuplicate(block);
        return;
      }

      if (event.key === 'Delete') {
        if (locked || !onRemove) return;
        event.preventDefault();
        attemptRemove(block);
      }
    },
    [
      actionBusy,
      attemptRemove,
      commitChanges,
      commitResize,
      editBusy,
      editingId,
      lastMove,
      lastRemoved,
      moveBusy,
      moveSelection,
      onDuplicate,
      onRemove,
      onSendToBacklog,
      onToggleSession,
      onUndoRemove,
      reschedule,
      runDuplicate,
      locked,
      sendToBacklog,
      startEditing,
      undoLast,
    ],
  );

  // ---------------- pointer drag (SDK bindDrag) ----------------

  const beginDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>, block: DayBlock, mode: DragMode) => {
      if (locked || moveBusy) return;
      if (event.button !== 0) return;
      if (editingId === block.id) return;

      event.preventDefault();
      event.stopPropagation();

      setSelectedId(block.id);
      blockRefs.current.get(block.id)?.focus();

      dragCleanup.current?.();
      const element = event.currentTarget;
      const scrollContainer = element.closest('.shell-day-scroll');
      const downScrollTop = scrollContainer?.scrollTop ?? 0;
      const downY = event.clientY;
      const origin: MinuteRange = { startMin: block.startMin, endMin: block.endMin };
      let started = false;

      dragCleanup.current = bindDrag(element, event.nativeEvent, {
        threshold: dragThreshold,
        cancelOnEscape: true,
        onStart: () => {
          started = true;
          showDrag({
            id: block.id,
            mode,
            origin,
            range: origin,
            exact: false,
            push: null,
            refusal: null,
            dropTarget: null,
          });
          return true;
        },
        onMove: (sample) => {
          const step = sample.event.shiftKey ? 1 : SNAP_MINUTES;
          const scrollDelta = (scrollContainer?.scrollTop ?? 0) - downScrollTop;
          const delta = snappedDeltaMinutes(sample.y - downY + scrollDelta, HOUR_HEIGHT, step);
          const range =
            mode === 'move'
              ? moveRange(origin, delta, step)
              : mode === 'resize-end'
                ? resizeRange(origin, delta, step)
                : resizeRangeTop(origin, delta, step);
          const dropTarget = backlogUnderPointer(sample.x, sample.y) ? 'backlog' : null;
          backlogTargetChange.current?.(dropTarget !== null);

          if (mode === 'move') {
            const push = planPush(roundRangeToGrid(range), activeBlocks, block.id);
            showDrag({
              id: block.id,
              mode,
              origin,
              range,
              exact: step !== SNAP_MINUTES,
              push,
              refusal: push.kind === 'refused' ? push.reason : null,
              dropTarget,
              pointerX: sample.x,
              pointerY: sample.y,
            });
            return;
          }

          showDrag({
            id: block.id,
            mode,
            origin,
            range,
            exact: step !== SNAP_MINUTES,
            push: null,
            refusal: resizeRefusal(block, range),
            dropTarget,
            pointerX: sample.x,
            pointerY: sample.y,
          });
        },
        onEnd: (_up, canceled) => {
          dragCleanup.current = null;
          const preview = dragRef.current;
          showDrag(null);
          backlogTargetChange.current?.(false);
          if (!started || canceled || !preview) return;

          if (preview.dropTarget === 'backlog') {
            void sendToBacklog(block);
            return;
          }
          if (preview.refusal) {
            setNotice({ kind: 'error', text: preview.refusal });
            return;
          }
          if (mode === 'move' && preview.push) {
            if (preview.push.kind === 'refused') {
              setNotice({ kind: 'error', text: preview.push.reason });
              return;
            }
            // A press that did not actually move the block must not rearrange
            // the blocks it already overlapped.
            if (
              preview.push.range.startMin === origin.startMin &&
              preview.push.range.endMin === origin.endMin
            ) {
              return;
            }
            const pushed = preview.push.shifts
              .map((shift) => {
                const other = activeBlocks.find((candidate) => candidate.id === shift.id);
                return other
                  ? { block: other, from: shift.from, to: shift.to }
                  : null;
              })
              .filter((change): change is { block: DayBlock; from: MinuteRange; to: MinuteRange } => change !== null);
            void commitChanges(`Moved “${block.title}” to ${rangeLabel(preview.push.range)}`, [
              { block, from: origin, to: preview.push.range },
              ...pushed,
            ]);
            return;
          }
          const target = roundRangeToGrid(preview.range);
          // Rounding can land on a neighbour the exact preview missed, so the
          // refusal rule is asked once more on the value that would be written.
          if (mode !== 'move') {
            const refusal = resizeRefusal(block, target);
            if (refusal) {
              setNotice({ kind: 'error', text: refusal });
              return;
            }
          }
          void commitChanges(
            mode === 'move'
              ? `Moved “${block.title}” to ${rangeLabel(target)}`
              : `Resized “${block.title}” to ${rangeLabel(target)}`,
            [{ block, from: origin, to: target }],
          );
        },
      });
    },
    [activeBlocks, commitChanges, editingId, locked, moveBusy, resizeRefusal, sendToBacklog, showDrag],
  );

  // ---------------- creation ----------------

  const updateDraftRange = useCallback((range: MinuteRange) => {
    const current = draftRef.current;
    if (!current || current.status !== 'editing') return;
    const next: DraftBlock = { ...current, ...clampRange(range), error: null };
    draftRef.current = next;
    setDraft(next);
  }, []);

  const commitDraft = useCallback(
    async (options: { emptyCancels?: boolean } = {}) => {
      if (locked) return;
      const current = draftRef.current;
      if (!current || current.status !== 'editing') return;

      const title = current.title.trim();
      if (title.length === 0) {
        if (options.emptyCancels) {
          draftRef.current = null;
          setDraft(null);
          return;
        }
        const next: DraftBlock = { ...current, error: 'Give the block a title.' };
        draftRef.current = next;
        setDraft(next);
        return;
      }

      const target = roundRangeToGrid({ startMin: current.startMin, endMin: current.endMin });
      // A fresh block may share time with another one: stacking at a minute is
      // how a burst is planned, and the day already marks the overlap. The
      // refusal rule belongs to resizing and moving, which change a block that
      // was somewhere else. The new overlap is named, never silent.
      const overlaps = overlapsOf(target, activeBlocks);

      const saving: DraftBlock = { ...current, ...target, status: 'saving', error: null };
      draftRef.current = saving;
      setDraft(saving);

      const created = await onCreate(target, title);
      if (created) {
        draftRef.current = null;
        setDraft(null);
        setSelectedId(created.id);
        setJustCreatedId(created.id);
        window.setTimeout(() => {
          setJustCreatedId((current) => (current === created.id ? null : current));
        }, 220);
        const first = overlaps[0];
        if (first) {
          setNotice({
            kind: 'status',
            text: `“${title}” overlaps “${first.title}”${overlaps.length > 1 ? ` and ${overlaps.length - 1} more` : ''} · both are marked.`,
          });
        }
        // The block arrives from the caller's state; focus it on the next paint.
        requestAnimationFrame(() => focusBlock(created.id));
        return;
      }

      // The write failed, but the block must not vanish from the screen.
      const failed: DraftBlock = {
        ...saving,
        status: 'failed',
        error: 'Not saved. The service did not confirm the new block.',
      };
      draftRef.current = failed;
      setDraft(failed);
    },
    [activeBlocks, focusBlock, locked, onCreate],
  );

  // Escape on a new block's title throws the draft away. The input unmounts
  // with it, so focus goes back to the grid the draft was started from.
  const cancelDraft = useCallback(() => {
    draftRef.current = null;
    setDraft(null);
    requestAnimationFrame(() => gridRef.current?.focus());
  }, []);

  const startDraft = useCallback((minute: number) => {
    if (locked) return;
    setHoverMin(null);
    // An unsaved draft stays until the person deliberately starts another.
    // That keeps a failed write from deadlocking creation for the session.
    const range = fitCreateRange(minute, activeBlocks);
    const next: DraftBlock = {
      id: `draft-${crypto.randomUUID()}`,
      startMin: range.startMin,
      endMin: range.endMin,
      title: '',
      status: 'editing',
      error: null,
    };
    draftRef.current = next;
    setDraft(next);
  }, [activeBlocks, locked]);

  /**
   * The title field is a field, not a keyboard trap: typing keys stay typing,
   * while the editor's own keys (Enter, Escape, Alt+Arrow) still act on the
   * draft around it.
   */
  const onDraftKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      if (event.altKey && !event.metaKey && !event.ctrlKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
        event.preventDefault();
        const current = draftRef.current;
        if (!current) return;
        const direction = event.key === 'ArrowDown' ? 1 : -1;
        const delta = direction * MIN_DURATION_MINUTES;
        updateDraftRange(
          event.shiftKey ? resizeRangeTop(current, delta) : resizeRange(current, delta),
        );
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        void commitDraft();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancelDraft();
      }
    },
    [cancelDraft, commitDraft, updateDraftRange],
  );

  const onDraftBlur = useCallback(
    (event: ReactFocusEvent<HTMLInputElement>) => {
      const related = event.relatedTarget;
      if (related instanceof Node && event.currentTarget.closest('.block-draft')?.contains(related)) {
        return;
      }
      if (draftRef.current?.status === 'editing') void commitDraft({ emptyCancels: true });
    },
    [commitDraft],
  );

  /** The draft's two edges (or body to reposition) before it is committed. */
  const beginDraftResize = useCallback(
    (event: ReactPointerEvent<HTMLElement>, edge: 'start' | 'end' | 'move') => {
      const current = draftRef.current;
      if (!current || current.status !== 'editing' || locked) return;
      if (event.button !== 0) return;

      event.preventDefault();
      event.stopPropagation();

      dragCleanup.current?.();
      const element = event.currentTarget;
      const scrollContainer = element.closest('.shell-day-scroll');
      const downScrollTop = scrollContainer?.scrollTop ?? 0;
      const downY = event.clientY;
      const origin: MinuteRange = { startMin: current.startMin, endMin: current.endMin };

      dragCleanup.current = bindDrag(element, event.nativeEvent, {
        threshold: dragThreshold,
        cancelOnEscape: true,
        onMove: (sample) => {
          const step = sample.event.shiftKey ? 1 : SNAP_MINUTES;
          const scrollDelta = (scrollContainer?.scrollTop ?? 0) - downScrollTop;
          const delta = snappedDeltaMinutes(sample.y - downY + scrollDelta, HOUR_HEIGHT, step);
          updateDraftRange(
            edge === 'move'
              ? moveRange(origin, delta, step)
              : edge === 'end'
                ? resizeRange(origin, delta, step)
                : resizeRangeTop(origin, delta, step),
          );
        },
        onEnd: (_up, canceled) => {
          dragCleanup.current = null;
          if (canceled) updateDraftRange(origin);
        },
      });
    },
    [locked, updateDraftRange],
  );

  const pending = pendingPatches ?? EMPTY_PATCHES;

  const defaultCreateMinute = useMemo(() => {
    const latest = DAY_MINUTES - MIN_DURATION_MINUTES;
    if (nowMinutes === null) return 9 * 60;
    const clamped = Math.min(Math.max(nowMinutes, 0), latest);
    return Math.min(
      Math.ceil(clamped / MIN_DURATION_MINUTES) * MIN_DURATION_MINUTES,
      latest,
    );
  }, [nowMinutes]);

  // The header's `+ Add block`: a signal from outside the grid. It starts at
  // zero so a first mount never opens a draft by itself; any later bump (or a
  // remount while a click is pending) opens one on the default quarter hour.
  const createSignalRef = useRef(0);
  useEffect(() => {
    const previous = createSignalRef.current;
    createSignalRef.current = createSignal;
    if (createSignal === previous || createSignal === 0) return;
    onConsumeCreateSignal?.();
    if (locked) return;
    const input = gridRef.current?.querySelector<HTMLInputElement>('.block-title-input');
    if (input) {
      input.focus();
      input.select();
      return;
    }
    startDraft(defaultCreateMinute);
  }, [createSignal, defaultCreateMinute, locked, onConsumeCreateSignal, startDraft]);

  const onGridKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'Escape' && placingItem && !event.defaultPrevented) {
        event.preventDefault();
        event.stopPropagation();
        onCancelPlace?.();
        return;
      }
      // A block or a title input owns its own keys; only the grid itself acts.
      if (event.target !== event.currentTarget) return;

      if (event.ctrlKey && !event.altKey && !event.metaKey && (event.key === 'z' || event.key === 'Z')) {
        if (lastMove || (lastRemoved && onUndoRemove)) {
          event.preventDefault();
          undoLast();
        }
        return;
      }

      if (event.key === 'Enter') {
        event.preventDefault();
        if (locked || nowMinutes === null) return;
        startDraft(defaultCreateMinute);
        return;
      }

      if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
        if (moveSelection(1)) event.preventDefault();
        return;
      }

      if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
        if (moveSelection(-1)) event.preventDefault();
      }
    },
    [
      defaultCreateMinute,
      lastMove,
      lastRemoved,
      moveSelection,
      nowMinutes,
      onCancelPlace,
      locked,
      onUndoRemove,
      placingItem,
      startDraft,
      undoLast,
    ],
  );

  const onGridClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (locked) return;
      const target = event.target;
      if (target instanceof Element && target.closest('.block, .block-ghost')) return;
      if (target instanceof Element && target.closest('.grid-notices')) return;
      // While a title is open, the click only blurs it (which commits or
      // cancels); a failed draft is replaced when the person starts a new one.
      if (draftRef.current && draftRef.current.status !== 'failed') return;

      const grid = gridRef.current;
      if (!grid) return;
      const rect = grid.getBoundingClientRect();
      const minute = snappedMinutesAtOffset(event.clientY - rect.top, HOUR_HEIGHT);

      if (placingItem && onPlaceItem) {
        if (placeBusy) return;
        const duration = Math.max(MIN_DURATION_MINUTES, placingItem.durationMinutes);
        const startMin = Math.max(0, Math.min(DAY_MINUTES - duration, minute));
        setPlaceBusy(true);
        setPlaceError(null);
        void onPlaceItem(startMin).then((res) => {
          setPlaceBusy(false);
          if (res !== true) {
            setPlaceError(typeof res === 'string' ? res : 'Could not schedule here.');
          }
        });
        return;
      }

      const occupied = blockAtMinute(activeBlocks, minute);
      if (occupied) {
        select(occupied.id);
        return;
      }
      startDraft(minute);
    },
    [activeBlocks, locked, onPlaceItem, placeBusy, placingItem, select, startDraft],
  );

  // ---------------- render ----------------

  // A patch already sent keeps the block where the person put it while the
  // service answers. The drag preview is a ghost on top, never the block
  // itself: the block stays at the range the record holds until the answer.
  const displayedBlocks = useMemo(
    () => withPendingPatches(activeBlocks, pending),
    [activeBlocks, pending],
  );

  const conflicts = useMemo(() => {
    const ranges = displayedBlocks.map((block) => ({
      id: block.id,
      startMin: block.startMin,
      endMin: block.endMin,
      interrupted: Boolean(block.interrupted),
    }));
    if (draft) {
      ranges.push({
        id: draft.id,
        startMin: draft.startMin,
        endMin: draft.endMin,
        interrupted: false,
      });
    }
    return conflictIds(ranges);
  }, [displayedBlocks, draft]);

  // Overlapping blocks share the width: every one is visible, clickable and
  // draggable at the same time. The draft joins the layout so it cannot hide
  // the block underneath it while its title is being typed.
  const layout = useMemo(() => {
    const ranges = displayedBlocks.map((block) => ({
      id: block.id,
      startMin: block.startMin,
      endMin: block.endMin,
    }));
    if (draft) {
      ranges.push({ id: draft.id, startMin: draft.startMin, endMin: draft.endMin });
    }
    return layoutDay(ranges, minVisualSpanMinutes(HOUR_HEIGHT));
  }, [displayedBlocks, draft]);

  const columnStyle = useCallback(
    (id: string) => {
      const column = layout.get(id);
      if (!column) return undefined;
      // A 2px gutter keeps two touching columns readable as two blocks.
      return {
        left: `calc(${column.left}% + 1px)`,
        width: `calc(${column.width}% - 2px)`,
      };
    },
    [layout],
  );

  const isEmpty = activeBlocks.length === 0 && !draft;

  const draftRange = draft
    ? { startMin: draft.startMin, endMin: draft.endMin }
    : null;

  const draggedBlock = drag ? activeBlocks.find((block) => block.id === drag.id) ?? null : null;
  const ghostTitle = draggedBlock?.title ?? 'Block';
  const ghostBelow = drag ? drag.range.startMin < 60 : false;
  const titleOfBlock = (id: string) => activeBlocks.find((block) => block.id === id)?.title ?? 'the next block';

  const onBlockLayerPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (
        locked ||
        draft !== null ||
        drag !== null ||
        event.pointerType !== 'mouse' ||
        event.target !== event.currentTarget
      ) {
        if (hoverMin !== null) setHoverMin(null);
        return;
      }
      const rect = event.currentTarget.getBoundingClientRect();
      const y = event.clientY - rect.top;
      if (y < 0 || y > GRID_HEIGHT) {
        if (hoverMin !== null) setHoverMin(null);
        return;
      }
      const snapped = snappedMinutesAtOffset(y, HOUR_HEIGHT, SNAP_MINUTES);
      const clamped = Math.max(0, Math.min(DAY_MINUTES - MIN_DURATION_MINUTES, snapped));
      if (clamped !== hoverMin) setHoverMin(clamped);
    },
    [drag, draft, hoverMin, locked],
  );

  const onBlockLayerPointerLeave = useCallback(() => {
    setHoverMin(null);
  }, []);

  const hoverRange = useMemo(() => {
    if (hoverMin === null || locked || draft !== null || drag !== null) return null;
    if (placingItem) {
      const duration = Math.max(MIN_DURATION_MINUTES, placingItem.durationMinutes);
      const startMin = Math.max(0, Math.min(DAY_MINUTES - duration, hoverMin));
      return { startMin, endMin: startMin + duration };
    }
    const candidate = fitCreateRange(hoverMin, displayedBlocks);
    const overlapsExisting = displayedBlocks.some(
      (b) => !b.interrupted && candidate.startMin < b.endMin && candidate.endMin > b.startMin,
    );
    return overlapsExisting ? null : candidate;
  }, [displayedBlocks, drag, draft, hoverMin, locked, placingItem]);

  return (
    <div
      className="day-grid"
      ref={gridRef}
      style={{ height: GRID_HEIGHT }}
      role="group"
      aria-label="Day schedule"
      aria-describedby={sealed ? sealedNoteId : markedOff ? offNoteId : undefined}
      data-sealed={sealed ? 'true' : undefined}
      data-off={markedOff ? 'true' : undefined}
      data-day={day}
      data-hour-height={HOUR_HEIGHT}
      tabIndex={0}
      onKeyDown={onGridKeyDown}
    >
      <div className="grid-notices">
        {placingItem ? (
          <div className="block-notice block-placing-banner" data-kind="placing" role="status">
            <span>
              {sealed
                ? `“${placingItem.title}” cannot be placed on a sealed day — switch to an open day.`
                : markedOff
                  ? `“${placingItem.title}” cannot be placed on an off day — resume the day first.`
                : placeBusy
                  ? `Scheduling “${placingItem.title}”…`
                  : `Click a time on the timeline to place “${placingItem.title}” (${formatDuration(placingItem.durationMinutes)}).`}
              {placeError ? ` ${placeError}` : ''}
            </span>
            <Button
              type="button"
              className="block-action-btn"
              disabled={placeBusy}
              onClick={() => onCancelPlace?.()}
            >
              Cancel
            </Button>
          </div>
        ) : null}
        {/* The block keys are advertised on each block's own aria-label and
            aria-keyshortcuts, and listed in the manual; a permanent line in
            the grid restated both on every open day. */}
        {lastRemoved && onUndoRemove ? (
          <div className="block-notice" data-kind="removed" role="status">
            <span>
              Removed “{lastRemoved.title}”, {formatDayMinutes(lastRemoved.startMin)} –{' '}
              {formatDayMinutes(lastRemoved.endMin)}
              {sealed
                ? '. This day is sealed, so it cannot be restored.'
                : markedOff
                  ? '. This day is off, so it cannot be restored.'
                  : '.'}
            </span>
            <Button
              type="button"
              className="block-action-btn"
              disabled={undoBusy || locked}
              aria-busy={undoBusy || undefined}
              aria-keyshortcuts="Control+Z"
              onClick={() => void runUndo()}
            >
              <Icon name="undo" size={16} />
              <span>{undoBusy ? 'Restoring…' : 'Undo removal'}</span>
            </Button>
            <Button
              type="button"
              className="block-action-btn"
              disabled={undoBusy}
              onClick={dismissUndo}
            >
              Keep removed
            </Button>
            {undoError ? (
              <span className="block-notice-error" role="alert">
                {undoError}
              </span>
            ) : null}
          </div>
        ) : null}
        <span className="visually-hidden" role="status">
          {notice?.kind === 'status' ? notice.text : lastMove ? lastMove.label : ''}
        </span>
        {moveError && notice?.kind !== 'error' ? (
          <div className="block-notice" data-kind="error" role="alert">
            <span>{moveError}</span>
            <Button
              type="button"
              className="block-action-btn"
              onClick={() => setMoveError(null)}
            >
              Dismiss
            </Button>
          </div>
        ) : null}
        {notice?.kind === 'running' ? (
          <div className="block-notice" data-kind="running" role="group" aria-label="Remove a running block">
            <span>
              “{notice.block.title}” is running. It cannot be removed while its session runs.
            </span>
            <Button
              type="button"
              className="block-action-btn"
              disabled={actionBusy !== null}
              aria-busy={actionBusy?.action === 'stop-remove' || undefined}
              onClick={() => void runStopThenRemove(notice.block)}
            >
              {actionBusy?.action === 'stop-remove'
                ? 'Stopping…'
                : actionBusy
                  ? 'Removing…'
                  : 'Stop session and remove'}
            </Button>
            <Button
              type="button"
              className="block-action-btn"
              disabled={actionBusy !== null}
              onClick={() => setNotice(null)}
            >
              Not now
            </Button>
          </div>
        ) : null}
        {notice?.kind === 'error' ? (
          <div className="block-notice" data-kind="error" role="alert">
            <span>{notice.text}</span>
            <Button type="button" className="block-action-btn" onClick={() => setNotice(null)}>
              Dismiss
            </Button>
          </div>
        ) : null}
      </div>

      <div className="hour-lines">
        {HOUR_OFFSETS.map((offset) => {
          const hour = DAY_START_HOUR + offset;
          return (
            <div
              key={offset}
              className="hour-rule"
              style={
                offset === HOUR_OFFSETS.length - 1
                  ? { bottom: 0 }
                  : { top: offset * HOUR_HEIGHT }
              }
            >
              {offset < HOUR_OFFSETS.length - 1 ? (
                <span className="hour-label">{pad2(hour % 24)}:00</span>
              ) : null}
            </div>
          );
        })}
      </div>

      <div
        className="block-layer"
        onClick={onGridClick}
        onPointerMove={onBlockLayerPointerMove}
        onPointerLeave={onBlockLayerPointerLeave}
      >
        {hoverRange ? (
          <div
            className="grid-hover-slot"
            data-placing={placingItem ? 'true' : undefined}
            style={{
              top: blockTop(hoverRange.startMin, HOUR_HEIGHT),
              height: blockHeight(hoverRange, HOUR_HEIGHT),
            }}
            aria-hidden="true"
          >
            <span className="grid-hover-slot-time mono">{rangeLabel(hoverRange)}</span>
            <span className="grid-hover-slot-cta">
              {placingItem ? `Place “${placingItem.title}”` : '+ Schedule'}
            </span>
          </div>
        ) : null}
        {externalDropPreview && externalDropPreview.day === day ? (
          <div
            className="block-external-drop"
            style={{
              top: blockTop(externalDropPreview.startMin, HOUR_HEIGHT),
              height: blockHeight(
                { startMin: externalDropPreview.startMin, endMin: externalDropPreview.endMin },
                HOUR_HEIGHT,
              ),
            }}
            aria-hidden="true"
          >
            <span className="block-external-drop-title">{externalDropPreview.title}</span>
            <span className="block-external-drop-time mono">
              {rangeLabel(externalDropPreview)} · Drop to schedule
            </span>
          </div>
        ) : null}
        {displayedBlocks.map((block, index) => {
          const conflict = conflicts.has(block.id);
          const selected = selectedId === block.id;
          const editing = editingId === block.id;
          const moving = drag?.id === block.id;
          const unsaved = unsavedIds.has(block.id);
          const saving = !unsaved && pending.has(block.id);
          const running = runningId === block.id;
          const urgent = block.urgent === true;
          // A block picked from an idea carries that idea's id, not a task id.
          const fromIdea = block.ideaId !== null;
          // One pair of values drives both the spoken label and the drawn
          // times. The drag ghost is a separate layer: this stays the record's.
          const range: MinuteRange = { startMin: block.startMin, endMin: block.endMin };
          // The service owns coverage and outcome. A null outcome means the
          // block is in progress or not due yet, so the render adds no stripes
          // and no band word; it reports the state instead.
          const coverage = coverageLabel(block.coverage, block.outcome);
          const coveragePercent =
            coverage === null
              ? null
              : Math.round(Math.min(1, Math.max(0, block.coverage ?? 0)) * 100);
          const outcomeWord = block.outcome === null ? null : OUTCOME_LABEL[block.outcome];
          const knownOutcome = block.outcome !== null || block.coverage !== null;
          const later = !running && block.outcome === null && knownOutcome;
          const busyAction = actionBusy?.blockId === block.id ? actionBusy.action : null;
          const editingInvalid =
            editing && (editTitle.trim().length === 0 || editEndMin <= editStartMin);
          const sending = backlogBusyId === block.id;

          return (
            <article
              key={block.id}
              ref={(element) => {
                if (element) blockRefs.current.set(block.id, element);
                else blockRefs.current.delete(block.id);
              }}
              className={`block${conflict ? ' block-conflict' : ''}${unsaved ? ' block-unsaved' : ''}`}
              style={{
                ...columnStyle(block.id),
                top: blockTop(range.startMin, HOUR_HEIGHT),
                height: editing ? undefined : blockHeight(range, HOUR_HEIGHT),
              }}
              data-selected={selected ? 'true' : undefined}
              data-conflict={conflict ? 'true' : undefined}
              data-dragging={moving ? 'true' : undefined}
              data-unsaved={unsaved ? 'true' : undefined}
              data-saving={saving ? 'true' : undefined}
              data-running={running ? 'true' : undefined}
              data-urgent={urgent ? 'true' : undefined}
              data-session-start={sessionStartId === block.id ? 'true' : undefined}
              data-just-created={justCreatedId === block.id ? 'true' : undefined}
              data-candidate={fromIdea ? 'true' : undefined}
              data-outcome={block.outcome ?? undefined}
              data-coverage={coveragePercent ?? undefined}
              data-later={later ? 'true' : undefined}
              data-compact={blockHeight(range, HOUR_HEIGHT) < 44 ? 'true' : undefined}
              data-editing={editing ? 'true' : undefined}
              data-action-busy={busyAction ?? undefined}
              aria-busy={busyAction !== null || sending || undefined}
              tabIndex={selected || (selectedId === null && index === 0) ? 0 : -1}
              // A block is an article, not a grid cell: `aria-current` is the
              // selection a screen reader can read on it, `data-selected` is the
              // outline the page draws.
              aria-current={selected ? 'true' : undefined}
              aria-keyshortcuts={locked ? undefined : 'S E D B R Delete Enter Alt+ArrowUp Alt+ArrowDown'}
              aria-label={`${block.title}, ${formatDayMinutes(range.startMin)} to ${formatDayMinutes(range.endMin)}${coverage ? `, ${coverage}` : ''}${later ? ', later' : ''}${conflict ? ', overlap' : ''}${urgent ? ', urgent' : ''}${saving ? ', saving' : ''}${unsaved ? ', not saved' : ''}${running ? ', running' : ''}${sending ? ', sending to the backlog' : ''}${busyAction ? `, ${busyAction === 'duplicate' ? 'duplicating' : busyAction === 'stop-remove' ? 'stopping' : 'removing'}` : ''}${fromIdea ? ', picked from an idea' : ''}${locked ? '' : '; keyboard: S start or stop, E or Enter edit, D duplicate, B send to backlog, R reschedule, Delete remove, Alt+Arrow resize'}`}
              onPointerDown={(event) => beginDrag(event, block, 'move')}
              onFocus={() => setSelectedId(block.id)}
              onKeyDown={(event) => onBlockKeyDown(event, block)}
            >
              {editing ? (
                <form
                  data-escape-handles="true"
                  className="block-editor"
                  aria-label={`Edit ${block.title}`}
                  onSubmit={(event) => {
                    event.preventDefault();
                    void saveEditing();
                  }}
                  onKeyDown={onEditKeyDown}
                  onPointerDown={(event) => event.stopPropagation()}
                >
                  <label className="block-editor-field">
                    <span>Title</span>
                    <input
                      className="block-title-input"
                      value={editTitle}
                      autoFocus
                      disabled={editBusy}
                      aria-label={`Title for ${block.title}`}
                      aria-describedby="block-editor-keys"
                      onChange={(event) => {
                        setEditTitle(event.target.value);
                        if (editError) setEditError(null);
                      }}
                    />
                  </label>
                  <div className="block-editor-times">
                    <label className="block-editor-field">
                      <span>Start</span>
                      <select
                        value={editStartMin}
                        disabled={editBusy}
                        aria-label={`Start time for ${block.title}`}
                        aria-describedby="block-editor-keys"
                        onChange={(event) => {
                          setEditStartMin(Number(event.target.value));
                          if (editError) setEditError(null);
                        }}
                      >
                        {QUARTER_MINUTES.filter((minute) => minute < DAY_MINUTES).map(
                          (minute) => (
                            <option key={minute} value={minute}>
                              {quarterLabel(minute)}
                            </option>
                          ),
                        )}
                      </select>
                    </label>
                    <label className="block-editor-field">
                      <span>End</span>
                      <select
                        value={editEndMin}
                        disabled={editBusy}
                        aria-label={`End time for ${block.title}`}
                        aria-describedby="block-editor-keys"
                        onChange={(event) => {
                          setEditEndMin(Number(event.target.value));
                          if (editError) setEditError(null);
                        }}
                      >
                        {QUARTER_MINUTES.filter((minute) => minute > 0).map((minute) => (
                          <option key={minute} value={minute}>
                            {quarterLabel(minute)}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  {editTitle.trim().length === 0 ? (
                    <p className="block-editor-hint">Give the block a title.</p>
                  ) : editEndMin <= editStartMin ? (
                    <p className="block-editor-hint">End time must be after the start time.</p>
                  ) : null}
                  {editError ? (
                    <p className="block-editor-error" role="alert">
                      {editError}
                    </p>
                  ) : null}
                  <div className="block-editor-actions">
                    <Button
                      type="submit"
                      className="block-action-btn block-action-primary"
                      disabled={editBusy || editingInvalid}
                      aria-busy={editBusy || undefined}
                    >
                      {editBusy ? 'Saving…' : 'Save changes'}
                    </Button>
                    <Button
                      type="button"
                      className="block-action-btn"
                      disabled={editBusy}
                      onClick={cancelEditing}
                    >
                      Cancel
                    </Button>
                    <span className="block-editor-keys" id="block-editor-keys">Enter saves · Escape cancels</span>
                  </div>
                </form>
              ) : (
                <>
                  <div className="block-head">
                    <div className="block-title-group">
                      {urgent ? (
                        <span className="block-urgent-icon" aria-hidden="true">
                          <Icon name="flame" size={16} />
                        </span>
                      ) : null}
                      <h2 className="block-title">{block.title}</h2>
                    </div>
                    <div className="block-head-right">
                      {urgent ? <span className="block-urgent-badge">Urgent</span> : null}
                      {conflict ? <span className="block-overlap">overlap</span> : null}
                      {running && elapsed ? (
                        <span className="block-timer mono" aria-hidden="true">
                          {elapsed}
                        </span>
                      ) : null}
                      {later ? <span className="block-later-mark">later</span> : null}
                      {coveragePercent !== null ? (
                        <span className="block-coverage-label" aria-hidden="true">
                          {coverage}
                        </span>
                      ) : null}
                      {saving ? <span className="block-saving-mark">saving…</span> : null}
                      {unsaved ? <span className="block-unsaved-mark">not saved</span> : null}
                      {sending ? <span className="block-saving-mark">sending…</span> : null}
                      {busyAction ? (
                        <span className="block-saving-mark">
                          {busyAction === 'duplicate'
                            ? 'duplicating…'
                            : busyAction === 'stop-remove'
                              ? 'stopping…'
                              : 'removing…'}
                        </span>
                      ) : null}
                      <span
                        className="block-actions"
                        onPointerDown={(event) => event.stopPropagation()}
                      >
                        {!locked || running ? (
                          <button
                            type="button"
                            className="block-quick-toggle motion-press"
                            data-running={running ? 'true' : undefined}
                            aria-label={
                              running ? `Stop ${block.title}` : `Start ${block.title}`
                            }
                            title={running ? 'Stop session (S)' : 'Start session (S)'}
                            onClick={(event) => {
                              event.stopPropagation();
                              void onToggleSession(block);
                            }}
                          >
                            <Icon name={running ? 'pause' : 'play'} size={16} />
                            <span className="block-quick-toggle-label">
                              {running ? 'Stop' : 'Start'}
                            </span>
                          </button>
                        ) : null}
                        <Menu onAction={(value) => handleMenuAction(block, value)}>
                          <MenuTrigger
                            className="block-actions-trigger"
                            aria-label={`Actions for ${block.title}`}
                          >
                            <Icon name="more" size={16} />
                          </MenuTrigger>
                          <MenuContent className="block-menu" align="end" aria-label={`Actions for ${block.title}`}>
                            <MenuItem value="toggle" shortcut="S" disabled={locked && !running}>
                              <Icon name={running ? 'pause' : 'play'} size={16} />
                              <span>{running ? 'Stop session' : 'Start session'}</span>
                            </MenuItem>
                            <MenuItem value="edit" shortcut="E" disabled={locked}>
                              <Icon name="edit" size={16} />
                              <span>Edit title and time</span>
                            </MenuItem>
                            <MenuItem value="reschedule" shortcut="R" disabled={locked || moveBusy}>
                              <Icon name="day" size={16} />
                              <span>Reschedule to the next free slot</span>
                            </MenuItem>
                            <MenuItem
                              value="duplicate"
                              shortcut="D"
                              disabled={locked || !onDuplicate || busyAction !== null}
                            >
                              <Icon name="duplicate" size={16} />
                              <span>Duplicate block</span>
                            </MenuItem>
                            <MenuSeparator />
                            <MenuItem
                              value="backlog"
                              shortcut="B"
                              disabled={locked || !onSendToBacklog || sending || moveBusy}
                            >
                              <Icon name="backlog" size={16} />
                              <span>Send to the backlog</span>
                            </MenuItem>
                            <MenuItem
                              value="remove"
                              shortcut="Delete"
                              className="block-menu-remove"
                              disabled={locked || !onRemove || busyAction !== null}
                            >
                              <Icon name="remove" size={16} />
                              <span>Remove block</span>
                            </MenuItem>
                          </MenuContent>
                        </Menu>
                      </span>
                    </div>
                  </div>
                  <p className="block-time">
                    {formatDayMinutes(range.startMin)} – {formatDayMinutes(range.endMin)}
                    {outcomeWord ? (
                      <span className="block-outcome"> · {outcomeWord}</span>
                    ) : null}
                    {later ? <span className="block-later"> · later</span> : null}
                  </p>
                  {coveragePercent !== null ? (
                    <span className="block-coverage" aria-hidden="true">
                      <span
                        style={{
                          width: '100%',
                          clipPath: `inset(0 ${100 - coveragePercent}% 0 0)`,
                        }}
                      />
                    </span>
                  ) : null}
                  <span
                    className="block-handle block-handle-start"
                    aria-hidden="true"
                    onPointerDown={(event) => beginDrag(event, block, 'resize-start')}
                  />
                  <span
                    className="block-handle block-handle-end"
                    aria-hidden="true"
                    onPointerDown={(event) => beginDrag(event, block, 'resize-end')}
                  />
                </>
              )}
            </article>
          );
        })}
        {drag && drag.dropTarget !== 'backlog' ? (
          <div
            className="block-ghost"
            style={{
              ...columnStyle(drag.id),
              top: blockTop(drag.range.startMin, HOUR_HEIGHT),
              height: blockHeight(drag.range, HOUR_HEIGHT),
            }}
            data-mode={drag.mode}
            data-refused={drag.refusal ? 'true' : undefined}
            data-drop={drag.dropTarget ?? undefined}
            aria-hidden="true"
          >
            <span className="block-ghost-title">{ghostTitle}</span>
            <span
              className="block-ghost-tooltip"
              data-side={ghostBelow ? 'below' : 'above'}
            >
              <span className="block-ghost-time mono">
                {rangeLabel(drag.range)} · {rangeDuration(drag.range)}
                {drag.exact ? ' · exact' : ''}
              </span>
              {drag.refusal ? (
                <span className="block-ghost-line block-ghost-refusal">{drag.refusal}</span>
              ) : drag.push?.kind === 'push' ? (
                <span className="block-ghost-line">
                  Pushes “{titleOfBlock(drag.push.shifts[0]?.id ?? '')}” to{' '}
                  {drag.push.shifts[0]
                    ? formatDayMinutes(drag.push.shifts[0].to.startMin)
                    : ''}
                  {drag.push.shifts.length > 1 ? ` and ${drag.push.shifts.length - 1} more` : ''}
                </span>
              ) : drag.exact ? (
                <span className="block-ghost-line">
                  Snaps to {rangeLabel(roundRangeToGrid(drag.range))} on release
                </span>
              ) : null}
            </span>
          </div>
        ) : null}
        {drag?.dropTarget === 'backlog' &&
        drag.pointerX !== undefined &&
        drag.pointerY !== undefined &&
        typeof document !== 'undefined'
          ? createPortal(
              <div
                className="backlog-drag-ghost"
                style={{ left: drag.pointerX + 14, top: drag.pointerY + 14 }}
                data-over="true"
                aria-hidden="true"
              >
                <span className="backlog-drag-ghost-title">{ghostTitle}</span>
                <span className="backlog-drag-ghost-time mono">Drop to send to backlog</span>
              </div>,
              document.body,
            )
          : null}

        {draft && draftRange ? (
          <article
            className={`block block-draft motion-slot-enter${conflicts.has(draft.id) ? ' block-conflict' : ''}${draft.status === 'failed' ? ' block-unsaved' : ''}`}
            style={{
              ...columnStyle(draft.id),
              top: blockTop(draftRange.startMin, HOUR_HEIGHT),
              height: blockHeight(draftRange, HOUR_HEIGHT),
            }}
            data-conflict={conflicts.has(draft.id) ? 'true' : undefined}
            data-draft-status={draft.status}
            data-compact={blockHeight(draftRange, HOUR_HEIGHT) < 44 ? 'true' : undefined}
            data-composer-side={draftRange.endMin >= 22 * 60 ? 'top' : undefined}
            aria-label={`New block, ${formatDayMinutes(draftRange.startMin)} to ${formatDayMinutes(draftRange.endMin)}`}
            onPointerDown={(event) => {
              if (draft.status !== 'editing') return;
              if (
                event.target instanceof Element &&
                event.target.closest('input, button, .block-draft-composer, .block-handle')
              ) {
                return;
              }
              beginDraftResize(event, 'move');
            }}
          >
            {draft.status === 'editing' ? (
              <>
                <input
                  className="block-title-input"
                  value={draft.title}
                  autoFocus
                  placeholder="Name this block"
                  aria-label="Block title"
                  data-escape-handles="true"
                  aria-describedby={draft.error ? 'draft-keys draft-error' : 'draft-keys'}
                  onChange={(event) => {
                    const next = { ...draft, title: event.target.value, error: null };
                    draftRef.current = next;
                    setDraft(next);
                  }}
                  onKeyDown={onDraftKeyDown}
                  onBlur={onDraftBlur}
                />
                <div
                  className="block-draft-composer"
                  onPointerDown={(event) => event.stopPropagation()}
                >
                  <div className="block-draft-durations" role="group" aria-label="Duration">
                    {[15, 30, 45, 60, 90].map((mins) => {
                      const activeDur = draftRange.endMin - draftRange.startMin === mins;
                      return (
                        <button
                          key={mins}
                          type="button"
                          className="block-draft-dur-btn"
                          data-active={activeDur ? 'true' : undefined}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() =>
                            updateDraftRange(
                              clampRange({
                                startMin: draftRange.startMin,
                                endMin: draftRange.startMin + mins,
                              }),
                            )
                          }
                        >
                          {mins}m
                        </button>
                      );
                    })}
                  </div>
                  <div className="block-draft-actions">
                    <FieldHint id="draft-keys">
                      {rangeLabel(draftRange)} · Enter saves · Esc discards
                    </FieldHint>
                    <div className="block-draft-action-group">
                      <button
                        type="button"
                        className="block-draft-cancel"
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={cancelDraft}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="block-draft-save"
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => void commitDraft()}
                      >
                        Save
                      </button>
                    </div>
                  </div>
                </div>
              </>
            ) : (
              <h2 className="block-title">{draft.title}</h2>
            )}
            <p className="block-time">
              {rangeLabel(draftRange)} · {rangeDuration(draftRange)}
            </p>
            <span className="block-draft-readout mono" aria-hidden="true">
              {rangeDuration(draftRange)}
            </span>
            {conflicts.has(draft.id) ? <span className="block-overlap">overlap</span> : null}
            {draft.status === 'failed' ? (
              <span className="block-unsaved-mark">not saved</span>
            ) : null}
            {draft.error ? (
              <p className="block-editor-error" id="draft-error" role="alert">
                {draft.error}
              </p>
            ) : null}
            {draft.status === 'editing' ? (
              <>
                <span
                  className="block-handle block-handle-start"
                  aria-hidden="true"
                  onPointerDown={(event) => beginDraftResize(event, 'start')}
                />
                <span
                  className="block-handle block-handle-end"
                  aria-hidden="true"
                  onPointerDown={(event) => beginDraftResize(event, 'end')}
                />
              </>
            ) : null}
          </article>
        ) : null}

        {isEmpty ? (
          <div
            className={`grid-empty${markedOff && !sealed ? ' grid-off' : ''}`}
            id={sealed ? sealedNoteId : markedOff ? offNoteId : undefined}
          >
            {sealed ? (
              <>
                <p className="grid-empty-text">
                  This day is sealed. Its plan cannot change.
                </p>
              </>
            ) : markedOff ? (
              <>
                <p className="grid-empty-text">Off day — streak stays intact</p>
                {onResumeDay ? (
                  <Button
                    type="button"
                    className="block-action-btn grid-empty-action grid-off-resume"
                    disabled={resumeBusy}
                    aria-busy={resumeBusy || undefined}
                    onClick={(event) => {
                      event.stopPropagation();
                      void onResumeDay();
                    }}
                  >
                    {resumeBusy ? 'Resuming…' : 'Resume day'}
                  </Button>
                ) : null}
              </>
            ) : (
              <>
                <p className="grid-empty-text">
                  No blocks yet. Click an hour, or add one now.
                </p>
                <Button
                  type="button"
                  className="block-action-btn grid-empty-action"
                  onClick={(event) => {
                    event.stopPropagation();
                    startDraft(defaultCreateMinute);
                  }}
                >
                  Add a block
                </Button>
              </>
            )}
          </div>
        ) : markedOff && !sealed ? (
          <p className="grid-off-note" id={offNoteId} role="status">
            Off day — streak stays intact
          </p>
        ) : sealed ? (
          <p className="grid-sealed" id={sealedNoteId} role="status">
            Sealed · this plan cannot change
          </p>
        ) : null}
      </div>

      {children}
    </div>
  );
}
