import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from 'react';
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
import { DAY_START_HOUR, MINUTES_PER_DAY } from '../service/day.mjs';
import type { BlockPatch, DayBlock } from './api';
import {
  DAY_MINUTES,
  MIN_DURATION_MINUTES,
  blockAtMinute,
  blockHeight,
  blockTop,
  conflictIds,
  createRange,
  layoutDay,
  moveRange,
  resizeRange,
  snappedMinutesAtOffset,
  type MinuteRange,
} from './blocks';
import { OUTCOME_LABEL, coverageLabel } from './coverage';
import { formatDayMinutes } from './time';
import { focusBlock as focusBlockRef } from './app/focus';
import { withPendingPatches, type BlockActionResult } from './app/writes';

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

interface DraftBlock {
  id: string;
  startMin: number;
  endMin: number;
  title: string;
  status: 'editing' | 'saving' | 'failed';
}

interface DragPreview {
  id: string;
  mode: 'move' | 'resize';
  startMin: number;
  endMin: number;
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
  /** Overlays pinned to the grid coordinates, such as the now line. */
  children?: ReactNode;
}

/**
 * The interactive day. A plain hour grid until the pointer touches it:
 * click an empty spot to create, drag the body to move, drag the bottom
 * handle to resize. Every coordinate is minutes since midnight, snapped to 15.
 */
export function DayGrid({
  day,
  blocks,
  nowMinutes,
  unsavedIds,
  runningId,
  elapsed,
  sealed,
  pendingPatches,
  onToggleSession,
  onCreate,
  onPatch,
  onRemove,
  onDuplicate,
  lastRemoved,
  onUndoRemove,
  onDismissRemoved,
  children,
}: DayGridProps) {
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
  const [justCreatedId, setJustCreatedId] = useState<string | null>(null);
  const [sessionStartId, setSessionStartId] = useState<string | null>(null);
  const prevRunningId = useRef<string | null>(null);

  const gridRef = useRef<HTMLDivElement | null>(null);
  const blockRefs = useRef(new Map<string, HTMLElement>());
  const dragCleanup = useRef<(() => void) | null>(null);
  const draftRef = useRef<DraftBlock | null>(null);
  draftRef.current = draft;

  const orderedBlocks = useMemo(
    () => [...blocks].sort((a, b) => a.startMin - b.startMin || a.id.localeCompare(b.id)),
    [blocks],
  );

  // A new day is a new plan: nobody's selection or half-typed title carries over.
  useEffect(() => {
    setSelectedId(null);
    setEditingId(null);
    setDraft(null);
    setDrag(null);
    setNotice(null);
    setUndoError(null);
    setActionBusy(null);
    setJustCreatedId(null);
    setSessionStartId(null);
  }, [day]);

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

  const applyRange = useCallback(
    (block: DayBlock, range: MinuteRange) => {
      if (sealed) return;
      if (range.startMin === block.startMin && range.endMin === block.endMin) return;

      if (range.startMin !== block.startMin) {
        // A move shifts both edges; the service records block_moved.
        onPatch(block.id, { startMin: range.startMin, endMin: range.endMin });
        return;
      }
      // Only the bottom edge moved; the service records block_resized.
      onPatch(block.id, { endMin: range.endMin });
    },
    [onPatch, sealed],
  );

  // ---------------- inline editing (title and time) ----------------

  const startEditing = useCallback(
    (block: DayBlock) => {
      if (sealed) return;
      setSelectedId(block.id);
      setNotice((current) => (current?.kind === 'running' ? null : current));
      setEditingId(block.id);
      setEditTitle(block.title);
      setEditStartMin(block.startMin);
      setEditEndMin(block.endMin);
      setEditError(null);
      setEditBusy(false);
    },
    [sealed],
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
    const block = blocks.find((candidate) => candidate.id === id);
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
  }, [blocks, closeEditing, editBusy, editEndMin, editStartMin, editTitle, editingId, onPatch]);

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
      if (sealed || actionBusy) return;
      if (runningId === block.id) {
        setNotice({ kind: 'running', block });
        return;
      }
      void runRemove(block, 'remove');
    },
    [actionBusy, runRemove, runningId, sealed],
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
    [onToggleSession, runDuplicate, runRemove, runningId, startEditing],
  );

  // ---------------- keyboard ----------------

  /**
   * The block's keys, on its own aria-keyshortcuts: S start or stop, E or
   * Enter edit title and time, D duplicate, Delete remove. Ctrl+Z undoes the
   * last removal from anywhere in the grid. Plain letters act only with the
   * block focused and no modifier held, like S has always worked; arrows
   * keep their selection and geometry meanings.
   */
  const onBlockKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>, block: DayBlock) => {
      if (editingId === block.id) return;

      if (event.ctrlKey && !event.altKey && !event.metaKey && (event.key === 'z' || event.key === 'Z')) {
        if (lastRemoved && onUndoRemove) {
          event.preventDefault();
          void runUndo();
        }
        return;
      }

      // Tab is not ours. It moves focus out of the grid like it does everywhere
      // else, so a keyboard user is never trapped in the plan.

      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        moveSelection(event.key === 'ArrowRight' ? 1 : -1);
        return;
      }

      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        event.preventDefault();
        const direction = event.key === 'ArrowDown' ? 1 : -1;
        if (event.shiftKey) {
          applyRange(block, resizeRange(block, direction * MIN_DURATION_MINUTES));
        } else {
          applyRange(block, moveRange(block, direction * MIN_DURATION_MINUTES));
        }
        return;
      }

      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (actionBusy || editBusy) return;

      if (event.key === 's' || event.key === 'S') {
        if (sealed) return;
        event.preventDefault();
        onToggleSession(block);
        return;
      }

      if (event.key === 'Enter' || event.key === 'e' || event.key === 'E') {
        if (sealed) return;
        event.preventDefault();
        startEditing(block);
        return;
      }

      if (event.key === 'd' || event.key === 'D') {
        if (sealed || !onDuplicate) return;
        event.preventDefault();
        void runDuplicate(block);
        return;
      }

      if (event.key === 'Delete') {
        if (sealed || !onRemove) return;
        event.preventDefault();
        attemptRemove(block);
      }
    },
    [
      actionBusy,
      applyRange,
      attemptRemove,
      editBusy,
      editingId,
      lastRemoved,
      moveSelection,
      onDuplicate,
      onRemove,
      onToggleSession,
      onUndoRemove,
      runDuplicate,
      runUndo,
      sealed,
      startEditing,
    ],
  );

  // ---------------- pointer drag (SDK bindDrag) ----------------

  const beginDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>, block: DayBlock, mode: 'move' | 'resize') => {
      if (sealed) return;
      if (event.button !== 0) return;
      if (editingId === block.id) return;

      event.preventDefault();
      event.stopPropagation();

      setSelectedId(block.id);
      blockRefs.current.get(block.id)?.focus();

      dragCleanup.current?.();
      const element = event.currentTarget;
      const downY = event.clientY;
      const origin: MinuteRange = { startMin: block.startMin, endMin: block.endMin };
      let next = origin;
      let started = false;

      dragCleanup.current = bindDrag(element, event.nativeEvent, {
        threshold: dragThreshold,
        cancelOnEscape: true,
        onStart: () => {
          started = true;
          setDrag({ id: block.id, mode, ...origin });
          return true;
        },
        onMove: (sample) => {
          const delta = snappedMinutesAtOffset(sample.y - downY, HOUR_HEIGHT);
          next = mode === 'move' ? moveRange(origin, delta) : resizeRange(origin, delta);
          setDrag({ id: block.id, mode, ...next });
        },
        onEnd: (_up, canceled) => {
          dragCleanup.current = null;
          setDrag(null);
          if (!started || canceled) return;
          applyRange(block, next);
        },
      });
    },
    [applyRange, editingId, sealed],
  );

  // ---------------- creation ----------------

  const commitDraft = useCallback(async () => {
    const current = draftRef.current;
    if (!current || current.status !== 'editing') return;

    const title = current.title.trim();
    if (title.length === 0) {
      draftRef.current = null;
      setDraft(null);
      return;
    }

    const saving: DraftBlock = { ...current, status: 'saving' };
    draftRef.current = saving;
    setDraft(saving);

    const created = await onCreate(
      { startMin: current.startMin, endMin: current.endMin },
      title,
    );
    if (created) {
      draftRef.current = null;
      setDraft(null);
      setSelectedId(created.id);
      setJustCreatedId(created.id);
      window.setTimeout(() => {
        setJustCreatedId((current) => (current === created.id ? null : current));
      }, 220);
      // The block arrives from the caller's state; focus it on the next paint.
      requestAnimationFrame(() => focusBlock(created.id));
      return;
    }

    // The write failed, but the block must not vanish from the screen.
    const failed: DraftBlock = { ...saving, status: 'failed' };
    draftRef.current = failed;
    setDraft(failed);
  }, [focusBlock, onCreate]);

  // Escape on a new block's title throws the draft away. The input unmounts
  // with it, so focus goes back to the grid the draft was started from.
  const cancelDraft = useCallback(() => {
    draftRef.current = null;
    setDraft(null);
    requestAnimationFrame(() => gridRef.current?.focus());
  }, []);

  const startDraft = useCallback((minute: number) => {
    // An unsaved draft stays until the person deliberately starts another.
    // That keeps a failed write from deadlocking creation for the session.
    const range = createRange(minute);
    const next: DraftBlock = {
      id: `draft-${crypto.randomUUID()}`,
      startMin: range.startMin,
      endMin: range.endMin,
      title: '',
      status: 'editing',
    };
    draftRef.current = next;
    setDraft(next);
  }, []);

  const onDraftKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      event.stopPropagation();
      if (event.key === 'Enter') {
        event.preventDefault();
        void commitDraft();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        cancelDraft();
      }
    },
    [cancelDraft, commitDraft],
  );

  const onDraftBlur = useCallback(() => {
    if (draftRef.current?.status === 'editing') void commitDraft();
  }, [commitDraft]);

  const pending = pendingPatches ?? EMPTY_PATCHES;

  const onGridKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      // A block or a title input owns its own keys; only the grid itself acts.
      if (event.target !== event.currentTarget) return;

      if (event.ctrlKey && !event.altKey && !event.metaKey && (event.key === 'z' || event.key === 'Z')) {
        if (lastRemoved && onUndoRemove) {
          event.preventDefault();
          void runUndo();
        }
        return;
      }

      if (event.key === 'Enter') {
        event.preventDefault();
        if (sealed || nowMinutes === null) return;
        const latest = DAY_MINUTES - MIN_DURATION_MINUTES;
        const now = Math.min(Math.max(nowMinutes, 0), latest);
        const nextQuarter = Math.min(
          Math.ceil(now / MIN_DURATION_MINUTES) * MIN_DURATION_MINUTES,
          latest,
        );
        startDraft(nextQuarter);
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
    [lastRemoved, moveSelection, nowMinutes, onUndoRemove, runUndo, sealed, startDraft],
  );

  const onGridClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (sealed) return;
      const target = event.target;
      if (target instanceof Element && target.closest('.block')) return;
      // While a title is open, the click only blurs it (which commits or
      // cancels); a failed draft is replaced when the person starts a new one.
      if (draftRef.current && draftRef.current.status !== 'failed') return;

      const grid = gridRef.current;
      if (!grid) return;
      const rect = grid.getBoundingClientRect();
      const minute = snappedMinutesAtOffset(event.clientY - rect.top, HOUR_HEIGHT);

      const occupied = blockAtMinute(blocks, minute);
      if (occupied) {
        select(occupied.id);
        return;
      }
      startDraft(minute);
    },
    [blocks, sealed, select, startDraft],
  );

  // ---------------- render ----------------

  // A drag previews where the block will go; a patch already sent keeps the
  // block where the person put it while the service answers. Both are drawn
  // marks, never a claim that the record has changed.
  const displayedBlocks = useMemo(
    () =>
      withPendingPatches(blocks, pending).map((block) =>
        drag && drag.id === block.id
          ? { ...block, startMin: drag.startMin, endMin: drag.endMin }
          : block,
      ),
    [blocks, drag, pending],
  );

  const conflicts = useMemo(() => {
    const ranges = displayedBlocks.map((block) => ({
      id: block.id,
      startMin: block.startMin,
      endMin: block.endMin,
    }));
    if (draft) {
      ranges.push({ id: draft.id, startMin: draft.startMin, endMin: draft.endMin });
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
    return layoutDay(ranges);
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

  const isEmpty = blocks.length === 0 && !draft;

  const draftRange = draft
    ? { startMin: draft.startMin, endMin: draft.endMin }
    : null;

  return (
    <div
      className="day-grid"
      ref={gridRef}
      style={{ height: GRID_HEIGHT }}
      role="group"
      aria-label="Day schedule"
      aria-describedby={sealed ? SEALED_NOTE_ID : undefined}
      data-sealed={sealed ? 'true' : undefined}
      tabIndex={0}
      onKeyDown={onGridKeyDown}
    >
      <div className="grid-notices">
        {sealed ? null : (
        <p className="block-key-help">
          Block keys: <kbd>S</kbd> start/stop · <kbd>E</kbd> edit · <kbd>D</kbd>{' '}
          duplicate · <kbd>Delete</kbd> remove · <kbd>Ctrl+Z</kbd> undo removal
        </p>
        )}
        {lastRemoved && onUndoRemove ? (
          <div className="block-notice" data-kind="removed" role="status">
            <span>
              Removed “{lastRemoved.title}”, {formatDayMinutes(lastRemoved.startMin)} –{' '}
              {formatDayMinutes(lastRemoved.endMin)}
              {sealed ? '. This day is sealed, so it cannot be restored.' : '.'}
            </span>
            <Button
              type="button"
              className="block-action-btn"
              disabled={undoBusy || sealed}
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
        {notice?.kind === 'status' ? (
          <div className="block-notice" data-kind="status" role="status">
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

      <div className="block-layer" onClick={onGridClick}>
        {displayedBlocks.map((block, index) => {
          const conflict = conflicts.has(block.id);
          const selected = selectedId === block.id;
          const editing = editingId === block.id;
          const dragging = drag?.id === block.id;
          const unsaved = unsavedIds.has(block.id);
          const saving = !unsaved && pending.has(block.id);
          const running = runningId === block.id;
          // A block picked from an idea carries that idea's id, not a task id.
          const fromIdea = block.ideaId !== null;
          // One pair of values drives both the spoken label and the drawn
          // times, including while a drag previews a new position.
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
          const inProgress = running;
          const later = !running && block.outcome === null && knownOutcome;
          const busyAction = actionBusy?.blockId === block.id ? actionBusy.action : null;
          const editInvalid =
            editing && (editTitle.trim().length === 0 || editEndMin <= editStartMin);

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
              data-dragging={dragging ? 'true' : undefined}
              data-unsaved={unsaved ? 'true' : undefined}
              data-saving={saving ? 'true' : undefined}
              data-running={running ? 'true' : undefined}
              data-session-start={sessionStartId === block.id ? 'true' : undefined}
              data-just-created={justCreatedId === block.id ? 'true' : undefined}
              data-candidate={fromIdea ? 'true' : undefined}
              data-outcome={block.outcome ?? undefined}
              data-coverage={coveragePercent ?? undefined}
              data-later={later ? 'true' : undefined}
              data-compact={blockHeight(range, HOUR_HEIGHT) < 44 ? 'true' : undefined}
              data-editing={editing ? 'true' : undefined}
              data-action-busy={busyAction ?? undefined}
              aria-busy={busyAction !== null || undefined}
              tabIndex={selected || (selectedId === null && index === 0) ? 0 : -1}
              // A block is an article, not a grid cell: `aria-current` is the
              // selection a screen reader can read on it, `data-selected` is the
              // outline the page draws.
              aria-current={selected ? 'true' : undefined}
              aria-keyshortcuts={sealed ? undefined : 'S E D Delete Enter'}
              aria-label={`${block.title}, ${formatDayMinutes(range.startMin)} to ${formatDayMinutes(range.endMin)}${coverage ? `, ${coverage}` : ''}${later ? ', later' : ''}${conflict ? ', overlap' : ''}${saving ? ', saving' : ''}${unsaved ? ', not saved' : ''}${running ? ', running' : ''}${busyAction ? `, ${busyAction === 'duplicate' ? 'duplicating' : busyAction === 'stop-remove' ? 'stopping' : 'removing'}` : ''}${fromIdea ? ', picked from an idea' : ''}${sealed ? '' : '; keyboard: S start or stop, E or Enter edit, D duplicate, Delete remove'}`}
              onPointerDown={(event) => beginDrag(event, block, 'move')}
              onFocus={() => setSelectedId(block.id)}
              onKeyDown={(event) => onBlockKeyDown(event, block)}
            >
              {editing ? (
                <form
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
                      className="block-action-btn"
                      disabled={editBusy || editInvalid}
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
                    <span className="block-editor-keys">Enter saves · Escape cancels</span>
                  </div>
                </form>
              ) : (
                <>
                  <h2 className="block-title">{block.title}</h2>
                  <p className="block-time">
                    {formatDayMinutes(range.startMin)} – {formatDayMinutes(range.endMin)}
                    {outcomeWord ? (
                      <span className="block-outcome"> · {outcomeWord}</span>
                    ) : null}
                    {later ? <span className="block-later"> · later</span> : null}
                  </p>
                  {coveragePercent !== null ? (
                    <>
                      <span className="block-coverage" aria-hidden="true">
                        <span
                          style={{
                            width: '100%',
                            clipPath: `inset(0 ${100 - coveragePercent}% 0 0)`,
                          }}
                        />
                      </span>
                      <span className="block-coverage-label" aria-hidden="true">
                        {coverage}
                      </span>
                    </>
                  ) : null}
                  {conflict ? <span className="block-overlap">overlap</span> : null}
                  {running && elapsed ? (
                    <span className="block-timer mono" aria-hidden="true">
                      {elapsed}
                      {inProgress ? <span className="block-timer-state">in progress</span> : null}
                    </span>
                  ) : null}
                  {later ? <span className="block-later-mark">later</span> : null}
                  {saving ? <span className="block-saving-mark">saving…</span> : null}
                  {unsaved ? <span className="block-unsaved-mark">not saved</span> : null}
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
                    <Menu onAction={(value) => handleMenuAction(block, value)}>
                      <MenuTrigger
                        className="block-actions-trigger"
                        aria-label={`Actions for ${block.title}`}
                      >
                        <span className="block-actions-trigger-label">Actions</span>
                        <Icon name="chevron" size={16} className="block-actions-chevron" />
                      </MenuTrigger>
                      <MenuContent className="block-menu" align="end" aria-label={`Actions for ${block.title}`}>
                        <MenuItem value="toggle" shortcut="S" disabled={sealed && !running}>
                          <Icon name={running ? 'pause' : 'play'} size={16} />
                          <span>{running ? 'Stop session' : 'Start session'}</span>
                        </MenuItem>
                        <MenuItem value="edit" shortcut="E" disabled={sealed}>
                          <Icon name="edit" size={16} />
                          <span>Edit title and time</span>
                        </MenuItem>
                        <MenuItem
                          value="duplicate"
                          shortcut="D"
                          disabled={sealed || !onDuplicate || busyAction !== null}
                        >
                          <Icon name="duplicate" size={16} />
                          <span>Duplicate block</span>
                        </MenuItem>
                        <MenuSeparator />
                        <MenuItem
                          value="remove"
                          shortcut="Delete"
                          className="block-menu-remove"
                          disabled={sealed || !onRemove || busyAction !== null}
                        >
                          <Icon name="remove" size={16} />
                          <span>Remove block</span>
                        </MenuItem>
                      </MenuContent>
                    </Menu>
                  </span>
                  <span
                    className="block-handle"
                    aria-hidden="true"
                    onPointerDown={(event) => beginDrag(event, block, 'resize')}
                  />
                </>
              )}
            </article>
          );
        })}

        {draft && draftRange ? (
          <article
            className={`block block-draft${conflicts.has(draft.id) ? ' block-conflict' : ''}${draft.status === 'failed' ? ' block-unsaved' : ''}`}
            style={{
              ...columnStyle(draft.id),
              top: blockTop(draftRange.startMin, HOUR_HEIGHT),
              height: blockHeight(draftRange, HOUR_HEIGHT),
            }}
            data-conflict={conflicts.has(draft.id) ? 'true' : undefined}
            data-draft-status={draft.status}
            data-compact={blockHeight(draftRange, HOUR_HEIGHT) < 44 ? 'true' : undefined}
            aria-label={`New block, ${formatDayMinutes(draftRange.startMin)} to ${formatDayMinutes(draftRange.endMin)}`}
          >
            {draft.status === 'editing' ? (
              <input
                className="block-title-input"
                value={draft.title}
                autoFocus
                placeholder="Name this block"
                aria-label="Block title"
                onChange={(event) => {
                  const next = { ...draft, title: event.target.value };
                  draftRef.current = next;
                  setDraft(next);
                }}
                onKeyDown={onDraftKeyDown}
                onBlur={onDraftBlur}
              />
            ) : (
              <h2 className="block-title">{draft.title}</h2>
            )}
            <p className="block-time">
              {formatDayMinutes(draftRange.startMin)} – {formatDayMinutes(draftRange.endMin)}
            </p>
            {conflicts.has(draft.id) ? <span className="block-overlap">overlap</span> : null}
            {draft.status === 'failed' ? (
              <span className="block-unsaved-mark">not saved</span>
            ) : null}
          </article>
        ) : null}

        {isEmpty ? (
          <p className="grid-empty" id={sealed ? SEALED_NOTE_ID : undefined}>
            {sealed
              ? 'This day is sealed. Its plan cannot change.'
              : 'No blocks yet. Click an hour, or focus the grid and press Enter.'}
          </p>
        ) : sealed ? (
          <p className="grid-sealed" id={SEALED_NOTE_ID} role="status">
            Sealed · this plan cannot change
          </p>
        ) : null}
      </div>

      {children}
    </div>
  );
}
