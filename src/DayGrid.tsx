import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from 'react';
import { bindDrag, dragThreshold } from '@ui-sdk/core';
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

export const HOUR_HEIGHT = 54;
export const GRID_HEIGHT = MINUTES_PER_DAY * (HOUR_HEIGHT / 60);

// One rule per hour, plus the closing rule at 05:00 the next morning.
const HOUR_OFFSETS = Array.from({ length: MINUTES_PER_DAY / 60 + 1 }, (_, index) => index);

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * Wall-clock label for a minute offset from the start of the day. Offsets past
 * 24:00 belong to the small hours of the next calendar date and wrap to 00:xx.
 * Placement is never wrapped: the offset is the distance down the grid.
 */
export function formatDayMinutes(minutesSinceDayStart: number): string {
  const absolute = DAY_START_HOUR * 60 + Math.floor(minutesSinceDayStart);
  const hours = Math.floor(absolute / 60) % 24;
  const minutes = absolute % 60;
  return `${pad2(hours)}:${pad2(minutes)}`;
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
  /** Minutes since 05:00, used to place a keyboard-created block. */
  nowMinutes: number;
  /** Ids whose last write was refused; each carries a 'not saved' mark. */
  unsavedIds: ReadonlySet<string>;
  /** The block with an open session, if any. */
  runningId: string | null;
  /** hh:mm:ss of the open session, or null when nothing runs. */
  elapsed: string | null;
  /** A sealed day is over and immutable: every write is refused. */
  sealed: boolean;
  /** Start or stop the block's session; the caller decides which. */
  onToggleSession: (block: DayBlock) => void;
  /** Persist a new block; resolves with it, or null when the write failed. */
  onCreate: (range: MinuteRange, title: string) => Promise<DayBlock | null>;
  /** Persist a move, resize or rename. The caller updates optimistically. */
  onPatch: (id: string, patch: BlockPatch) => void;
  /** Overlays pinned to the grid coordinates, such as the now line. */
  children?: ReactNode;
}

/**
 * The interactive day. A plain hour grid until the pointer touches it:
 * click an empty spot to create, drag the body to move, drag the bottom
 * handle to resize. Every coordinate is minutes since 05:00, snapped to 15.
 */
export function DayGrid({
  day,
  blocks,
  nowMinutes,
  unsavedIds,
  runningId,
  elapsed,
  sealed,
  onToggleSession,
  onCreate,
  onPatch,
  children,
}: DayGridProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [draft, setDraft] = useState<DraftBlock | null>(null);
  const [drag, setDrag] = useState<DragPreview | null>(null);

  const gridRef = useRef<HTMLDivElement | null>(null);
  const blockRefs = useRef(new Map<string, HTMLElement>());
  const dragCleanup = useRef<(() => void) | null>(null);
  const editFinished = useRef(false);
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
  }, [day]);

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

  // ---------------- title editing (existing blocks) ----------------

  const startEditing = useCallback(
    (block: DayBlock) => {
      if (sealed) return;
      editFinished.current = false;
      setSelectedId(block.id);
      setEditingId(block.id);
      setEditTitle(block.title);
    },
    [sealed],
  );

  const finishEditing = useCallback(
    (commit: boolean) => {
      if (editFinished.current) return;
      editFinished.current = true;

      const id = editingId;
      const block = blocks.find((candidate) => candidate.id === id);
      setEditingId(null);
      if (!commit || sealed || !id || !block) return;

      const title = editTitle.trim();
      if (title.length > 0 && title !== block.title) {
        onPatch(id, { title });
      }
    },
    [blocks, editTitle, editingId, onPatch, sealed],
  );

  const onEditKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      event.stopPropagation();
      if (event.key === 'Enter') {
        event.preventDefault();
        finishEditing(true);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        finishEditing(false);
      }
    },
    [finishEditing],
  );

  // ---------------- keyboard ----------------

  const onBlockKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>, block: DayBlock) => {
      if (editingId === block.id) return;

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

      if (event.key === 's' || event.key === 'S') {
        if (sealed) return;
        if (event.metaKey || event.ctrlKey || event.altKey) return;
        event.preventDefault();
        onToggleSession(block);
        return;
      }

      if (event.key === 'Enter') {
        event.preventDefault();
        startEditing(block);
      }
    },
    [applyRange, editingId, moveSelection, onToggleSession, sealed, startEditing],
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
      // The block arrives from the caller's state; focus it on the next paint.
      requestAnimationFrame(() => focusBlock(created.id));
      return;
    }

    // The write failed, but the block must not vanish from the screen.
    const failed: DraftBlock = { ...saving, status: 'failed' };
    draftRef.current = failed;
    setDraft(failed);
  }, [focusBlock, onCreate]);

  const cancelDraft = useCallback(() => {
    draftRef.current = null;
    setDraft(null);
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

  const onGridKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      // A block or a title input owns its own keys; only the grid itself acts.
      if (event.target !== event.currentTarget) return;

      if (event.key === 'Enter') {
        event.preventDefault();
        if (sealed) return;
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
    [moveSelection, nowMinutes, sealed, startDraft],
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

  const displayedBlocks = useMemo(
    () =>
      blocks.map((block) =>
        drag && drag.id === block.id
          ? { ...block, startMin: drag.startMin, endMin: drag.endMin }
          : block,
      ),
    [blocks, drag],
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
      role="grid"
      aria-label="Day schedule"
      aria-readonly={sealed ? true : undefined}
      data-sealed={sealed ? 'true' : undefined}
      tabIndex={0}
      onKeyDown={onGridKeyDown}
    >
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
                height: blockHeight(range, HOUR_HEIGHT),
              }}
              data-selected={selected ? 'true' : undefined}
              data-conflict={conflict ? 'true' : undefined}
              data-dragging={dragging ? 'true' : undefined}
              data-unsaved={unsaved ? 'true' : undefined}
              data-running={running ? 'true' : undefined}
              data-candidate={fromIdea ? 'true' : undefined}
              data-outcome={block.outcome ?? undefined}
              data-coverage={coveragePercent ?? undefined}
              data-later={later ? 'true' : undefined}
              data-compact={blockHeight(range, HOUR_HEIGHT) < 44 ? 'true' : undefined}
              tabIndex={selected || (selectedId === null && index === 0) ? 0 : -1}
              aria-selected={selected}
              aria-keyshortcuts="S"
              aria-label={`${block.title}, ${formatDayMinutes(range.startMin)} to ${formatDayMinutes(range.endMin)}${coverage ? `, ${coverage}` : ''}${later ? ', later' : ''}${conflict ? ', overlap' : ''}${unsaved ? ', not saved' : ''}${running ? ', running' : ''}${fromIdea ? ', picked from an idea' : ''}`}
              onPointerDown={(event) => beginDrag(event, block, 'move')}
              onFocus={() => setSelectedId(block.id)}
              onKeyDown={(event) => onBlockKeyDown(event, block)}
            >
              {editing ? (
                <input
                  className="block-title-input"
                  value={editTitle}
                  autoFocus
                  aria-label={`Title for ${block.title}`}
                  onChange={(event) => setEditTitle(event.target.value)}
                  onKeyDown={onEditKeyDown}
                  onBlur={() => finishEditing(true)}
                  onPointerDown={(event) => event.stopPropagation()}
                />
              ) : (
                <h2 className="block-title">{block.title}</h2>
              )}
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
                    <span style={{ width: `${coveragePercent}%` }} />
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
              {unsaved ? <span className="block-unsaved-mark">not saved</span> : null}
              <span
                className="block-handle"
                aria-hidden="true"
                onPointerDown={(event) => beginDrag(event, block, 'resize')}
              />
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
          <p className="grid-empty">
            {sealed
              ? 'This day is sealed. Its plan cannot change.'
              : 'No blocks yet. Click an hour, or focus the grid and press Enter.'}
          </p>
        ) : sealed ? (
          <p className="grid-sealed" role="status">
            Sealed · this plan cannot change
          </p>
        ) : null}
      </div>

      {children}
    </div>
  );
}
