import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CSSProperties,
  FormEvent,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
  Ref,
} from 'react';
import { bindDrag, dragThreshold } from '@ui-sdk/core';
import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from '@ui-sdk/react/alert-dialog';
import {
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger,
} from '@ui-sdk/react/popover';
import type { BacklogItem, DayBlock, Idea, WeekDay, WeekPayload } from './api';
import { FieldHint } from './app/FieldHint';
import { Icon } from './ui/Icon';
import type { BacklogWriteResult } from './backlog';
import type { BacklogFeedStatus } from './BacklogPanel';
import { ageDays, formatAge } from './backlog';
import { formatDuration } from './coverage';
import { formatDayMinutes } from './DayGrid';
import type { IdeasStatus } from './IdeasPanel';
import type { IdeaWriteResult } from './ideas';
import {
  activeWeekBlocks,
  barRatio,
  collisionLabel,
  columnLabel,
  copyPlanPreview,
  copyPlanRefusal,
  dayMonthLabel,
  isWeekEmpty,
  openBacklogItems,
  weekBarScale,
  weekRangeLabel,
  weekdayLabel,
  type CopyPlanPreview,
  type WeekWriteResult,
} from './week';

/**
 * The week board: seven day columns, a pinned backlog strip and the two week
 * verbs. It reads one week of the same day projection the grid draws, so the
 * twin bars and the columns cannot disagree with the day view.
 *
 * Every state is written: reading, a week with nothing planned, a full week,
 * the service down with and without a cached week, an unreadable answer, a
 * refused move or copy, a copy waiting for its confirm, storage full, and a
 * sealed column. Nothing here writes a total; planned and worked minutes arrive
 * from the service and the board only draws them.
 */

export type WeekStatus =
  | 'loading'
  | 'unconfirmed'
  | 'ok'
  | 'offline'
  | 'bad-answer'
  | 'rejected'
  | 'not-cached';

const STATUS_MARK: Record<Exclude<WeekStatus, 'ok'>, string> = {
  loading: 'reading the week…',
  unconfirmed: 'unconfirmed · refreshing the week…',
  offline: 'offline · showing the last read',
  'bad-answer': 'bad answer · showing the last read',
  rejected: 'change refused',
  'not-cached': 'not cached · storage full',
};

export interface WeekBoardProps {
  /** The board surface, so a view switch can move focus into it. */
  boardRef?: Ref<HTMLElement>;
  week: WeekPayload;
  /** False when no read or cache has answered for this week yet. */
  hasRead: boolean;
  status: WeekStatus;
  today: string;
  now: Date;
  ideas: readonly Idea[] | null;
  ideasStatus: IdeasStatus;
  backlog: readonly BacklogItem[] | null;
  backlogStatus: BacklogFeedStatus;
  onBackToDay: () => void;
  /** A column heading was chosen: that day on the Day surface. */
  onOpenDay: (day: string) => void;
  onPrevWeek: () => void;
  onNextWeek: () => void;
  onThisWeek: () => void;
  onRetry: () => void;
  onMoveBlock: (id: string, toDay: string) => Promise<WeekWriteResult>;
  onCopyPlan: (from: string, to: string) => Promise<WeekWriteResult>;
  onRescheduleBacklog: (id: string, day: string) => Promise<BacklogWriteResult>;
  onRetryBacklog: () => void;
  onPickIdea: (ideaId: string, day: string) => Promise<IdeaWriteResult>;
}

type Dragged =
  | { kind: 'block'; id: string; fromDay: string; targetDay: string | null }
  | { kind: 'backlog'; id: string; fromDay: null; targetDay: string | null };

/**
 * `Omit` collapses the union into one shape and loses the link between `kind`
 * and `fromDay`, so the mapped type is distributed over the union instead.
 */
type WithoutTarget<T> = T extends unknown ? Omit<T, 'targetDay'> : never;
type DraggedStart = WithoutTarget<Dragged>;

/** The day column under a viewport point, or null when the drag is elsewhere. */
function dayAtPoint(x: number, y: number): string | null {
  const element = document.elementFromPoint(x, y);
  const column = element?.closest<HTMLElement>('[data-week-day]');
  return column?.dataset.weekDay ?? null;
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/**
 * Whether two previews describe the same copy. Blocks and collisions are
 * compared by the facts the confirm shows — identity, title and window — so
 * a re-derived preview can tell “unchanged” from “changed underneath”.
 */
export function sameCopyPreview(
  a: CopyPlanPreview,
  b: CopyPlanPreview,
): boolean {
  if (a.from !== b.from || a.to !== b.to) return false;
  if (a.blocks.length !== b.blocks.length) return false;
  if (a.collisions.length !== b.collisions.length) return false;
  const sameBlock = (x: DayBlock, y: DayBlock): boolean =>
    x.id === y.id &&
    x.title === y.title &&
    x.startMin === y.startMin &&
    x.endMin === y.endMin;
  return (
    a.blocks.every((block, index) => sameBlock(block, b.blocks[index]!)) &&
    a.collisions.every((collision, index) => {
      const other = b.collisions[index]!;
      return (
        sameBlock(collision.incoming, other.incoming) &&
        sameBlock(collision.existing, other.existing) &&
        collision.overlapMinutes === other.overlapMinutes
      );
    })
  );
}

export function WeekBoard({
  boardRef,
  week,
  hasRead,
  status,
  today,
  now,
  ideas,
  ideasStatus,
  backlog,
  backlogStatus,
  onBackToDay,
  onOpenDay,
  onPrevWeek,
  onNextWeek,
  onThisWeek,
  onRetry,
  onMoveBlock,
  onCopyPlan,
  onRescheduleBacklog,
  onRetryBacklog,
  onPickIdea,
}: WeekBoardProps) {
  const [drag, setDrag] = useState<Dragged | null>(null);
  const dragCleanup = useRef<(() => void) | null>(null);
  const [sentence, setSentence] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Synchronous guard: two Enters in one tick must not both dispatch before
  // `busy` renders. The ref flips before any await, the state only catches up.
  const busyRef = useRef(false);
  const setBusyGuarded = useCallback((next: boolean) => {
    busyRef.current = next;
    setBusy(next);
  }, []);
  const [copyOpen, setCopyOpen] = useState(false);
  const [copyFrom, setCopyFrom] = useState(week.start);
  const [copyTo, setCopyTo] = useState(week.days[1]?.day ?? week.start);
  // A copy is a bulk write of one event per block, so it is confirmed before it
  // is sent. The preview carries the collisions, never a silent overwrite.
  const [confirmCopy, setConfirmCopy] = useState<CopyPlanPreview | null>(null);
  // The confirm as of the last render, mirrored for the effects below: a
  // fresh week payload must be able to refresh the preview without the
  // effect depending on the preview itself (which would loop).
  const confirmCopyRef = useRef<CopyPlanPreview | null>(null);
  useEffect(() => {
    confirmCopyRef.current = confirmCopy;
  }, [confirmCopy]);

  // A newer week payload invalidates a preview built on the old columns.
  // Re-derive it from the days now on screen — or refuse the copy outright
  // when the new read sealed the target or emptied the source — rather than
  // letting a confirm written against yesterday's facts send the copy. While
  // a copy this tab sent is in flight the snapshot is left alone: `runCopy`
  // holds the from/to it dispatched and closes the dialog itself.
  useEffect(() => {
    const shown = confirmCopyRef.current;
    if (!shown || busyRef.current) return;
    const refusal = copyPlanRefusal(shown.from, shown.to, week.days);
    if (refusal) {
      setConfirmCopy(null);
      setSentence(`${refusal} Nothing was copied.`);
      return;
    }
    const fresh = copyPlanPreview(week.days, shown.from, shown.to);
    if (fresh.blocks.length === 0) {
      setConfirmCopy(null);
      setSentence(
        `${columnLabel(shown.from)} has nothing to copy anymore. Nothing was copied.`,
      );
      return;
    }
    if (!sameCopyPreview(fresh, shown)) setConfirmCopy(fresh);
  }, [week]);

  // The week going unconfirmed — a write landed elsewhere, in this tab or
  // another — retires a pending confirm at once, before the re-read even
  // lands. The dialog the person was answering described columns that no
  // longer hold; nothing is sent from it. A copy already in flight is not
  // interrupted (`busyRef`), because its write is past the point of asking.
  useEffect(() => {
    if (status !== 'unconfirmed' || busyRef.current) return;
    if (!confirmCopyRef.current) return;
    setConfirmCopy(null);
    setSentence(
      'The week changed elsewhere. Nothing was copied — check the plan and try again.',
    );
  }, [status]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickDay, setPickDay] = useState(
    week.days.some((day) => day.day === today) ? today : week.start,
  );

  // A new week is a new set of columns: the chosen copy days, the picker target,
  // the confirm and the last sentence all belong to the week that was on screen.
  // This watches the range, not `week.days`: the read after a write replaces the
  // days, and a copy's own sentence has to survive its answer.
  useEffect(() => {
    setCopyOpen(false);
    setCopyFrom(week.start);
    setCopyTo(week.days[1]?.day ?? week.start);
    setPickDay(week.days.some((day) => day.day === today) ? today : week.start);
    setConfirmCopy(null);
    setSentence(null);
  }, [today, week.start]);

  useEffect(() => {
    return () => {
      dragCleanup.current?.();
    };
  }, []);

  const [span, setSpan] = useState<3 | 5 | 7>(7);
  const visibleDays = (() => {
    if (span === 7 || week.days.length <= span) return week.days;
    const todayIdx = week.days.findIndex((day) => day.day === today);
    const center = todayIdx >= 0 ? todayIdx : 0;
    const start = Math.max(
      0,
      Math.min(week.days.length - span, center - Math.floor(span / 2)),
    );
    return week.days.slice(start, start + span);
  })();

  const scale = weekBarScale(week.days);
  const emptyWeek = hasRead && status !== 'unconfirmed' && isWeekEmpty(week);
  const mark =
    status === 'ok' || (status === 'loading' && hasRead)
      ? null
      : !hasRead && (status === 'offline' || status === 'bad-answer')
        ? status === 'offline'
          ? 'offline · nothing cached for this week'
          : 'bad answer · nothing cached for this week'
        : STATUS_MARK[status];

  const beginDrag = useCallback(
    (
      event: ReactPointerEvent<HTMLElement>,
      dragged: DraggedStart,
    ) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();

      dragCleanup.current?.();
      let next: Dragged =
        dragged.kind === 'block'
          ? { ...dragged, targetDay: null }
          : { ...dragged, targetDay: null };
      const element = event.currentTarget;

      dragCleanup.current = bindDrag(element, event.nativeEvent, {
        threshold: dragThreshold,
        cancelOnEscape: true,
        onStart: () => {
          setSentence(null);
          setDrag(next);
          return true;
        },
        onMove: (sample) => {
          const targetDay = dayAtPoint(sample.x, sample.y);
          next = { ...next, targetDay };
          setDrag(next);
        },
        onEnd: (_up, canceled) => {
          dragCleanup.current = null;
          setDrag(null);
          if (canceled) return;
          const targetDay = next.targetDay;
          if (!targetDay) return;
          // A write already in flight owns the board: a drag that ends
          // underneath it must not dispatch a second move.
          if (busyRef.current) return;

          const targetColumn = week.days.find((entry) => entry.day === targetDay);
          if (targetColumn?.sealed) {
            setSentence(
              `${columnLabel(targetDay)} is sealed. A sealed day cannot be changed.`,
            );
            return;
          }
          if (targetColumn?.markedOff) {
            setSentence(
              `${columnLabel(targetDay)} is off. Resume the day before scheduling blocks on it.`,
            );
            return;
          }

          if (next.kind === 'block') {
            if (targetDay === next.fromDay) return;
            setBusyGuarded(true);
            void (async () => {
              try {
                const result = await onMoveBlock(next.id, targetDay);
                setSentence(
                  result.ok
                    ? `Moved the block to ${columnLabel(targetDay)}.`
                    : result.detail,
                );
              } catch {
                setSentence('The move did not complete. Nothing was changed.');
              } finally {
                setBusyGuarded(false);
              }
            })();
            return;
          }

          setBusyGuarded(true);
          void (async () => {
            try {
              const result = await onRescheduleBacklog(next.id, targetDay);
              setSentence(
                result.ok
                  ? `Rescheduled ${result.value.title} to ${columnLabel(targetDay)}.`
                  : result.detail,
              );
            } catch {
              setSentence('The reschedule did not complete. Nothing was changed.');
            } finally {
              setBusyGuarded(false);
            }
          })();
        },
      });
    },
    [onMoveBlock, onRescheduleBacklog, setBusyGuarded, week.days],
  );

  const onBlockKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>, block: DayBlock, fromDay: string) => {
      if (!event.altKey) return;
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      // The same guard the copy and pick paths take: while a write is in
      // flight a keyboard move must not dispatch a second one.
      if (busyRef.current) return;
      const direction = event.key === 'ArrowRight' ? 1 : -1;
      const index = week.days.findIndex((day) => day.day === fromDay);
      const target = week.days[index + direction];
      if (!target || target.sealed || target.markedOff) {
        setSentence(
          !target
            ? 'That block is already on the edge of the week.'
            : target.sealed
              ? `${columnLabel(target.day)} is sealed. A sealed day cannot be changed.`
              : `${columnLabel(target.day)} is off. Resume the day before scheduling blocks on it.`,
        );
        return;
      }
      setBusyGuarded(true);
      void (async () => {
        try {
          const result = await onMoveBlock(block.id, target.day);
          setSentence(
            result.ok
              ? `Moved ${result.value?.title ?? block.title} to ${columnLabel(target.day)}.`
              : result.detail,
          );
        } catch {
          setSentence('The move did not complete. Nothing was changed.');
        } finally {
          setBusyGuarded(false);
        }
      })();
    },
    [onMoveBlock, setBusyGuarded, week.days],
  );

  // The two refusals the service would give are answered here first, so the
  // sentence is instant and the button says why it is off.
  const copyRefusal = copyPlanRefusal(copyFrom, copyTo, week.days);

  // Choosing copy and target opens the confirm; nothing is written until the
  // person answers it. The preview names every block that would be created and
  // every minute range it would land on top of.
  const submitCopy = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busyRef.current) return;
    if (!hasRead) {
      setSentence('The week has not been read yet, so there is nothing to copy. Nothing was written.');
      return;
    }
    if (status === 'unconfirmed') {
      setSentence('The week has not been read again yet, so there is nothing to copy. Nothing was written.');
      return;
    }
    if (copyRefusal) {
      setSentence(copyRefusal);
      return;
    }
    const preview = copyPlanPreview(week.days, copyFrom, copyTo);
    if (preview.blocks.length === 0) {
      setSentence(`${columnLabel(copyFrom)} has nothing to copy. Nothing was written.`);
      return;
    }
    setSentence(null);
    setConfirmCopy(preview);
    // The confirm dialog takes over; leaving the popover open would put two
    // popups on screen and fight over focus and dismissal.
    setCopyOpen(false);
  };

  const runCopy = async (preview: CopyPlanPreview) => {
    if (busyRef.current) return;
    // Re-derive at confirm time: the week on screen now is the authority,
    // not the snapshot shown when the dialog opened. If a re-read changed
    // the plan underneath — another tab's write, a sealed target, an
    // emptied source — the fresh preview replaces the shown one and the
    // person answers again; a copy nobody agreed to is never sent.
    const refusal = copyPlanRefusal(preview.from, preview.to, week.days);
    if (refusal) {
      setConfirmCopy(null);
      setSentence(`${refusal} Nothing was copied.`);
      return;
    }
    const fresh = copyPlanPreview(week.days, preview.from, preview.to);
    if (fresh.blocks.length === 0) {
      setConfirmCopy(null);
      setSentence(
        `${columnLabel(preview.from)} has nothing to copy anymore. Nothing was copied.`,
      );
      return;
    }
    if (!sameCopyPreview(fresh, preview)) {
      setConfirmCopy(fresh);
      setSentence('The plan changed. Review the copy again — nothing was copied.');
      return;
    }
    const { from, to } = fresh;
    // Unique incoming blocks that would overlap — a pair count overstates
    // when one copy lands on two existing blocks.
    const collisionCount = new Set(fresh.collisions.map((c) => c.incoming.id)).size;
    // The confirm stays open while the write is in flight, so its two answers
    // are visibly disabled and the same copy cannot be sent twice.
    setBusyGuarded(true);
    setSentence(null);
    try {
      const result = await onCopyPlan(from, to);
      setConfirmCopy(null);
      setSentence(
        result.ok
          ? `Copied ${plural(result.copied ?? 0, 'block')} from ${columnLabel(from)} to ${columnLabel(to)}.${
              collisionCount > 0
                ? ` ${plural(collisionCount, 'block')} overlapped what was already there; nothing was replaced.`
                : ''
            } The copies are editable; no session or outcome came with them.`
          : result.detail,
      );
    } catch {
      setSentence('The copy did not complete. Nothing was changed.');
    } finally {
      setBusyGuarded(false);
    }
  };

  const cancelCopy = () => {
    if (busyRef.current) return;
    setConfirmCopy(null);
    setSentence('Nothing was copied.');
  };

  const pick = async (idea: Idea) => {
    if (busyRef.current) return;
    setBusyGuarded(true);
    setSentence(null);
    try {
      const result = await onPickIdea(idea.id, pickDay);
      if (result.ok) {
        setPickerOpen(false);
        setSentence(`Placed ${idea.title} on ${columnLabel(pickDay)}.`);
      } else {
        setSentence(result.detail);
      }
    } catch {
      setSentence('The idea was not placed. Nothing was changed.');
    } finally {
      setBusyGuarded(false);
    }
  };

  const openIdeas = ideas ? ideas.filter((idea) => idea.status === 'open') : null;
  // Oldest first: the wait is the reason the strip is pinned beside the week.
  const openBacklog = backlog ? openBacklogItems(backlog) : null;
  // The sentence line exists only when it says something: an empty live
  // region held a 17px gap under the toolbar on every ordinary week.
  const sentenceText =
    sentence ??
    (emptyWeek
      ? 'Nothing planned this week yet. Drag a block from another day, copy a plan, or pull an idea.'
      : '');

  const isCurrentWeek = week.days.some((day) => day.day === today);

  return (
    <section
      className="week-board"
      ref={boardRef}
      tabIndex={-1}
      aria-label="Week plan"
    >
      <div className="week-toolbar">
        <div className="week-nav" role="group" aria-label="Choose the week">
          <button
            type="button"
            className="panel-button week-nav-btn week-nav-prev"
            onClick={onPrevWeek}
            aria-label="Previous week"
            title="Previous week"
          >
            <Icon name="chevron" size={16} />
          </button>
          <h2 className="week-range">{weekRangeLabel(week.start, week.end)}</h2>
          <button
            type="button"
            className="panel-button week-nav-btn"
            onClick={onNextWeek}
            aria-label="Next week"
            title="Next week"
          >
            <Icon name="chevron" size={16} />
          </button>
          {!isCurrentWeek ? (
            <button
              type="button"
              className="panel-link week-this-week"
              onClick={onThisWeek}
            >
              This week
            </button>
          ) : null}
          {/* The day is the work surface; the week is a second view of it. The
              header tabs and `w` do the same thing, and this is the one control
              beside the columns, so the way back is never off screen. */}
          <button
            type="button"
            className="panel-link week-back"
            onClick={onBackToDay}
            aria-keyshortcuts="w"
            title="Back to the day (w)"
          >
            Back to the day
          </button>
          <div className="week-span-group" role="group" aria-label="Visible days">
            {([3, 5, 7] as const).map((daysCount) => (
              <button
                key={daysCount}
                type="button"
                className="week-span-btn"
                aria-pressed={span === daysCount}
                onClick={() => setSpan(daysCount)}
              >
                {daysCount}D
              </button>
            ))}
          </div>
          <p className="week-total mono" data-known={hasRead ? 'true' : 'false'}>
            <span>
              planned{' '}
              <span className="week-total-value">
                {hasRead ? formatDuration(week.stats.plannedMinutes) : '—'}
              </span>
            </span>
            <span>
              worked{' '}
              <span className="week-total-value">
                {hasRead ? formatDuration(week.stats.workedMinutes) : '—'}
              </span>
            </span>
          </p>
        </div>

        <div className="week-actions">
          <Popover open={copyOpen} onOpenChange={setCopyOpen}>
            <PopoverTrigger
              className="panel-button week-action-btn week-copy-trigger"
              title="Copy a day's plan to another day"
            >
              Copy day
            </PopoverTrigger>
            <PopoverContent
              className="week-copy-popover"
              side="bottom"
              align="end"
            >
              <PopoverTitle className="week-copy-title">Copy a day</PopoverTitle>
              <PopoverDescription className="week-copy-desc">
                Copy every block from one day onto another. You confirm before
                anything is written.
              </PopoverDescription>
              <form className="week-copy" onSubmit={submitCopy}>
                <div className="week-copy-row">
                  <label className="week-field">
                    <span>From</span>
                    <select
                      id="week-copy-from"
                      className="week-select"
                      value={copyFrom}
                      aria-describedby="week-copy-keys"
                      onChange={(event) => setCopyFrom(event.target.value)}
                    >
                      {week.days.map((day) => (
                        <option key={day.day} value={day.day}>
                          {columnLabel(day.day)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <span className="week-copy-arrow" aria-hidden="true">
                    →
                  </span>
                  <label className="week-field">
                    <span>To</span>
                    <select
                      id="week-copy-to"
                      className="week-select"
                      value={copyTo}
                      aria-describedby="week-copy-keys"
                      onChange={(event) => setCopyTo(event.target.value)}
                    >
                      {week.days.map((day) => (
                        <option key={day.day} value={day.day}>
                          {columnLabel(day.day)}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                {copyRefusal ? (
                  <p className="week-copy-refusal" role="alert">
                    {copyRefusal}
                  </p>
                ) : null}
                <FieldHint id="week-copy-keys">
                  Esc leaves the pickers; the copy is confirmed before anything is written.
                </FieldHint>
                <div className="week-copy-actions">
                  <button
                    type="submit"
                    className="panel-button week-copy-submit"
                    disabled={busy || !hasRead || status === 'unconfirmed' || copyRefusal !== null}
                    title={
                      copyRefusal ??
                      (!hasRead
                        ? 'The week has not been read yet.'
                        : status === 'unconfirmed'
                          ? 'The week is being read again.'
                          : undefined)
                    }
                  >
                    Copy plan
                  </button>
                  <PopoverClose
                    type="button"
                    className="panel-button week-copy-cancel"
                  >
                    Cancel
                  </PopoverClose>
                </div>
              </form>
            </PopoverContent>
          </Popover>

          <button
            type="button"
            className="panel-button week-action-btn week-pull"
            aria-expanded={pickerOpen}
            aria-controls={pickerOpen ? 'week-idea-picker' : undefined}
            onClick={() => {
              setPickerOpen((open) => !open);
              setSentence(null);
            }}
          >
            Pull idea
          </button>
        </div>
      </div>

      {mark ? (
        <p className="panel-mark" role="status">
          <span className="status-dot" aria-hidden="true" />
          {mark}
        </p>
      ) : null}

      {status === 'offline' || status === 'bad-answer' ? (
        <button type="button" className="panel-button week-retry" onClick={onRetry}>
          Try again
        </button>
      ) : null}

      {sentenceText ? (
        <p className="week-sentence" role="status" aria-live="polite">
          {sentenceText}
        </p>
      ) : null}

      {confirmCopy ? (
        <CopyPlanConfirm
          preview={confirmCopy}
          busy={busy}
          onConfirm={() => void runCopy(confirmCopy)}
          onCancel={cancelCopy}
        />
      ) : null}

      {pickerOpen ? (
        <div className="week-picker" id="week-idea-picker">
          <div className="week-picker-head">
            {/* No heading inside the picker: the «Pull from ideas» toggle in
                the toolbar already titles it, and restating that above the
                list was one more fact said twice. */}
            <label className="week-field">
              <span>onto</span>
              <select
                id="week-pick-day"
                className="week-select"
                value={pickDay}
                aria-describedby="week-pick-keys"
                onChange={(event) => setPickDay(event.target.value)}
              >
                {week.days.map((day) => (
                  <option key={day.day} value={day.day}>
                    {columnLabel(day.day)}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="panel-link"
              onClick={() => setPickerOpen(false)}
            >
              Close
            </button>
            <FieldHint id="week-pick-keys">
              Esc leaves the day picker.
            </FieldHint>
          </div>
          {openIdeas === null ? (
            <p className="week-picker-empty">
              {ideasStatus === 'offline'
                ? 'The service is not answering and no ideas are cached.'
                : ideasStatus === 'bad-answer'
                  ? 'The ideas answer could not be read.'
                  : 'Reading ideas…'}
            </p>
          ) : openIdeas.length === 0 ? (
            <p className="week-picker-empty">
              No open ideas. An idea with status open can be placed here.
            </p>
          ) : (
            <ul className="week-picker-list">
              {openIdeas.map((idea) => (
                <li key={idea.id}>
                  <button
                    type="button"
                    className="week-picker-item"
                    disabled={busy}
                    onClick={() => void pick(idea)}
                  >
                    <span className="week-picker-title">{idea.title}</span>
                    {idea.body ? (
                      <span className="week-picker-body">{idea.body}</span>
                    ) : null}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}

      <div className="week-main">
        <ol
          className="week-columns"
          style={{ '--week-span': String(visibleDays.length) } as CSSProperties}
        >
          {visibleDays.map((day) => (
            <WeekColumn
              key={day.day}
              day={day}
              today={today}
              hasRead={hasRead}
              scale={scale}
              drag={drag}
              busy={busy}
              onBlockPointerDown={beginDrag}
              onBlockKeyDown={onBlockKeyDown}
              onOpenDay={onOpenDay}
            />
          ))}
        </ol>

        <aside className="week-backlog" aria-label="Backlog strip">
          <header className="week-backlog-head">
            <h3 className="week-backlog-heading">Backlog</h3>
            {/* No «N open» beside the heading: the strip below lists exactly
                those open items, so the count only restated the list. */}
          </header>

          {backlogStatus !== 'ok' ? (
            <p className="panel-mark" role="status">
              <span className="status-dot" aria-hidden="true" />
              {backlogStatus === 'offline'
                ? 'offline · showing the last read'
                : backlogStatus === 'bad-answer'
                  ? 'bad answer · showing the last read'
                  : backlogStatus === 'not-cached'
                    ? 'not cached · storage full'
                    : backlogStatus === 'rejected'
                      ? 'change refused · showing the last read'
                      : 'reading the backlog…'}
            </p>
          ) : null}

          {backlogStatus === 'offline' || backlogStatus === 'bad-answer' ? (
            <button type="button" className="panel-button" onClick={onRetryBacklog}>
              Try again
            </button>
          ) : null}

          {openBacklog === null ? (
            <p className="week-backlog-empty">
              {backlogStatus === 'offline'
                ? 'The service is not answering and nothing is cached. The queue will appear when it does.'
                : backlogStatus === 'bad-answer'
                  ? 'The queue answer could not be read.'
                  : 'Reading the backlog…'}
            </p>
          ) : openBacklog.length === 0 ? (
            <p className="week-backlog-empty">
              Nothing waiting. Drag an item here onto a day to reschedule it.
            </p>
          ) : (
            <ul className="week-backlog-list">
              {openBacklog.map((item) => (
                <WeekBacklogRow
                  key={item.id}
                  item={item}
                  now={now}
                  days={week.days}
                  busy={busy}
                  dragging={drag?.kind === 'backlog' && drag.id === item.id}
                  onPointerDown={beginDrag}
                  onReschedule={onRescheduleBacklog}
                  onSentence={setSentence}
                  onBusy={setBusyGuarded}
                />
              ))}
            </ul>
          )}
        </aside>
      </div>
    </section>
  );
}

/**
 * The confirm a copy must pass before it writes anything. It says how many
 * blocks the copy would create — one `block.created` event each — and lists
 * every minute range on the target day that would land on a block already
 * planned there. Nothing is overwritten, and nothing is filtered out: the
 * collisions are shown, then the person decides.
 *
 * The dialog's focus, Escape and ARIA come from the UI SDK; this component
 * supplies the facts and the two answers.
 */
export interface CopyPlanConfirmProps {
  preview: CopyPlanPreview;
  /** A copy is in flight; a second answer must not send another. */
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function CopyPlanConfirm({
  preview,
  busy,
  onConfirm,
  onCancel,
}: CopyPlanConfirmProps) {
  const { from, to, blocks, collisions } = preview;
  const count = blocks.length;

  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        // Every close is the person saying no: nothing was sent.
        if (!open) onCancel();
      }}
      dismissible={!busy}
    >
      <AlertDialogBackdrop className="sheet-scrim" />
      <AlertDialogContent
        className="sheet-panel week-copy-confirm"
        initialFocus={collisions.length > 0 ? '[data-copy-confirm-cancel]' : '[data-copy-confirm-submit]'}
      >
        <AlertDialogTitle className="sheet-title">
          Copy {columnLabel(from)} onto {columnLabel(to)}?
        </AlertDialogTitle>
        <AlertDialogDescription className="sheet-lead">
          {plural(count, 'block')} become {plural(count, 'new block')} on{' '}
          {columnLabel(to)}, recorded as{' '}
          {count === 1 ? 'one block.created event' : `${count} block.created events`}. Sessions,
          coverage and outcomes stay behind.
        </AlertDialogDescription>

        {collisions.length === 0 ? (
          <p className="week-copy-clear" data-copy-collisions="0">
            Nothing on {columnLabel(to)} overlaps what is being copied. No block is replaced.
          </p>
        ) : (
          <div className="week-copy-collisions" data-copy-collisions={collisions.length}>
            <p className="week-copy-collisions-lead">
              {collisions.length === 1
                ? `One minute range on ${columnLabel(to)} would land on a block already there:`
                : `${collisions.length} minute ranges on ${columnLabel(to)} would land on blocks already there:`}
            </p>
            <ul className="week-copy-collisions-list">
              {collisions.map((collision) => (
                <li key={`${collision.incoming.id}-${collision.existing.id}`}>
                  {collisionLabel(collision)}
                </li>
              ))}
            </ul>
            <p className="week-copy-collisions-note">
              Nothing is replaced. The blocks already on {columnLabel(to)} stay where they
              are, and both are marked as overlapping.
            </p>
          </div>
        )}

        <div className="sheet-actions">
          <button
            type="button"
            className="sheet-submit"
            data-copy-confirm-submit="true"
            disabled={busy}
            aria-busy={busy ? true : undefined}
            onClick={onConfirm}
          >
            {busy ? 'Copying…' : `Copy ${plural(count, 'block')}`}
          </button>
          <button
            type="button"
            className="sheet-cancel"
            data-copy-confirm-cancel="true"
            disabled={busy}
            onClick={onCancel}
          >
            Cancel
          </button>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function WeekColumn({
  day,
  today,
  hasRead,
  scale,
  drag,
  busy,
  onBlockPointerDown,
  onBlockKeyDown,
  onOpenDay,
}: {
  day: WeekDay;
  today: string;
  hasRead: boolean;
  scale: number;
  drag: Dragged | null;
  busy: boolean;
  onBlockPointerDown: (
    event: ReactPointerEvent<HTMLElement>,
    dragged: DraggedStart,
  ) => void;
  onBlockKeyDown: (
    event: ReactKeyboardEvent<HTMLElement>,
    block: DayBlock,
    fromDay: string,
  ) => void;
  onOpenDay: (day: string) => void;
}) {
  const bars = barRatio(day.stats, scale);
  const activeBlocks = activeWeekBlocks(day.blocks);
  const target = drag?.targetDay === day.day && !day.sealed && !day.markedOff;
  const isToday = day.day === today;

  return (
    <li
      className="week-column"
      data-week-day={day.day}
      data-today={isToday ? 'true' : undefined}
      data-sealed={day.sealed ? 'true' : undefined}
      data-marked-off={day.markedOff ? 'true' : undefined}
      data-drop-target={target ? 'true' : undefined}
      data-dragging={drag !== null ? 'true' : undefined}
    >
      <header className="week-column-head">
        <h3 className="week-column-day">
          <button
            type="button"
            className="week-column-open"
            aria-label={`Open ${columnLabel(day.day)} in the Day view`}
            title={`Open ${columnLabel(day.day)} in the Day view`}
            onClick={() => onOpenDay(day.day)}
          >
            <span className="week-column-weekday">{weekdayLabel(day.day)}</span>{' '}
            <span className="week-column-date">{dayMonthLabel(day.day)}</span>
            {/* No «Open in Day view» line under every date: the button's own
                aria-label and title already name its destination, and the
                date underlines on hover and the button rings on focus. */}
          </button>
        </h3>
        {isToday ? <span className="week-today">today</span> : null}
        {day.markedOff ? <span className="week-off">off</span> : null}
        {day.sealed ? <span className="week-sealed">sealed</span> : null}
      </header>

      <div className="week-bars" data-known={hasRead ? 'true' : 'false'}>
        <span className="week-bar week-bar-planned" aria-hidden="true">
          <span
            style={{
              width: '100%',
              clipPath: `inset(0 ${100 - (hasRead ? bars.plannedPct : 0)}% 0 0)`,
            }}
          />
        </span>
        <span className="week-bar week-bar-worked" aria-hidden="true">
          <span
            style={{
              width: '100%',
              clipPath: `inset(0 ${100 - (hasRead ? bars.workedPct : 0)}% 0 0)`,
            }}
          />
        </span>
        <p className="week-bar-figures mono">
          {hasRead ? (
            <>
              <span>{formatDuration(day.stats.plannedMinutes)} planned</span>
              <span className="week-bar-figures-sep" aria-hidden="true">
                {' '}
                ·{' '}
              </span>
              <span>{formatDuration(day.stats.workedMinutes)} worked</span>
            </>
          ) : (
            'not read'
          )}
        </p>
      </div>

      {activeBlocks.length === 0 ? (
        <p className="week-column-empty">
          {!hasRead
            ? 'Nothing read.'
            : day.sealed
              ? 'Sealed. Its plan cannot change.'
              : day.markedOff
                ? 'Off day.'
                : 'No blocks.'}
        </p>
      ) : (
        <ul className="week-blocks">
          {activeBlocks.map((block) => (
            <li key={block.id}>
              <article
                className="week-block"
                tabIndex={0}
                aria-label={`${block.title}, ${formatDayMinutes(block.startMin)} to ${formatDayMinutes(block.endMin)}, on ${columnLabel(day.day)}${block.urgent ? ', urgent' : ''}${day.sealed ? ', sealed. A sealed day cannot be changed' : day.markedOff ? ', off day. Resume the day before scheduling blocks on it' : '. Alt left or right moves it to another day'}.`}
                aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight"
                data-dragging={drag?.kind === 'block' && drag.id === block.id ? 'true' : undefined}
                data-unsaved={block.conflict ? 'true' : undefined}
                data-urgent={block.urgent ? 'true' : undefined}
                onPointerDown={(event) =>
                  onBlockPointerDown(event, {
                    kind: 'block',
                    id: block.id,
                    fromDay: day.day,
                  })
                }
                onKeyDown={(event) => onBlockKeyDown(event, block, day.day)}
              >
                <span className="week-block-title-row">
                  {block.urgent ? (
                    <span className="week-block-urgent-icon" aria-hidden="true">
                      <Icon name="flame" size={16} />
                    </span>
                  ) : null}
                  <span className="week-block-title">{block.title}</span>
                </span>
                <span className="week-block-time mono">
                  {formatDayMinutes(block.startMin)}–{formatDayMinutes(block.endMin)}
                </span>
                {block.urgent ? (
                  <span className="week-block-flag" data-urgent="true">
                    urgent
                  </span>
                ) : null}
                {block.conflict ? (
                  <span className="week-block-flag">overlap</span>
                ) : null}
                {block.outcome ? (
                  <span className="week-block-flag" data-outcome={block.outcome}>
                    {block.outcome}
                  </span>
                ) : null}
              </article>
            </li>
          ))}
        </ul>
      )}

      {busy || !drag ? null : target ? (
        <span className="week-drop-hint" aria-hidden="true">
          Drop here
        </span>
      ) : null}
    </li>
  );
}

function WeekBacklogRow({
  item,
  now,
  days,
  busy,
  dragging,
  onPointerDown,
  onReschedule,
  onSentence,
  onBusy,
}: {
  item: BacklogItem;
  now: Date;
  days: readonly WeekDay[];
  busy: boolean;
  dragging: boolean;
  onPointerDown: (
    event: ReactPointerEvent<HTMLElement>,
    dragged: DraggedStart,
  ) => void;
  onReschedule: (id: string, day: string) => Promise<BacklogWriteResult>;
  onSentence: (text: string | null) => void;
  onBusy: (busy: boolean) => void;
}) {
  const firstDay =
    days.find((day) => !day.sealed && !day.markedOff)?.day ?? days[0]?.day ?? item.day;
  const [day, setDay] = useState(firstDay);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDay((current) =>
      days.some((entry) => entry.day === current && !entry.sealed && !entry.markedOff)
        ? current
        : firstDay,
    );
  }, [days, firstDay]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    setError(null);
    onBusy(true);
    try {
      const result = await onReschedule(item.id, day);
      if (!result.ok) {
        setError(result.detail);
        onSentence(result.detail);
        return;
      }
      onSentence(`Rescheduled ${result.value.title} to ${columnLabel(day)}.`);
    } catch {
      setError('The reschedule did not complete. Nothing was changed.');
      onSentence('The reschedule did not complete. Nothing was changed.');
    } finally {
      onBusy(false);
    }
  };

  return (
    <li className="week-backlog-item" data-dragging={dragging ? 'true' : undefined}>
      <div
        className="week-backlog-grip"
        role="button"
        tabIndex={0}
        aria-label={`${item.title}, ${item.cause}, waiting ${formatAge(ageDays(item.enteredAt, now))}. Drag it onto a day, or choose a day below.`}
        aria-keyshortcuts="Enter"
        onPointerDown={(event) =>
          onPointerDown(event, { kind: 'backlog', id: item.id, fromDay: null })
        }
        onKeyDown={(event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          setDay((current) => {
            const target = days.find(
              (entry) => entry.day === current && !entry.sealed && !entry.markedOff,
            );
            if (!target) {
              onSentence('There is no open day to reschedule onto.');
              return current;
            }
            if (busy) return current;
            // Enter/Space on the grip reschedules onto the chosen day below.
            void (async () => {
              onBusy(true);
              try {
                const result = await onReschedule(item.id, target.day);
                onSentence(
                  result.ok
                    ? `Rescheduled ${result.value.title} to ${columnLabel(target.day)}.`
                    : result.detail,
                );
              } catch {
                onSentence('The reschedule did not complete. Nothing was changed.');
              } finally {
                onBusy(false);
              }
            })();
            return current;
          });
        }}
      >
        <span className="week-backlog-title">{item.title}</span>
        <span className="week-backlog-meta mono">
          <span className="week-backlog-cause">{item.cause}</span>
          {' · '}
          {formatAge(ageDays(item.enteredAt, now))}
          {' · '}
          {formatDayMinutes(item.startMin)}–{formatDayMinutes(item.endMin)}
        </span>
      </div>

      <form className="week-backlog-form" onSubmit={submit}>
        <label className="week-field">
          <span>Day</span>
          <select
            id={`week-backlog-day-${item.id}`}
            className="week-select"
            value={day}
            aria-describedby={`week-backlog-day-${item.id}-keys`}
            onChange={(event) => setDay(event.target.value)}
          >
            {days.map((entry) => (
              <option
                key={entry.day}
                value={entry.day}
                disabled={entry.sealed || entry.markedOff}
              >
                {columnLabel(entry.day)}
                {entry.sealed ? ' · sealed' : entry.markedOff ? ' · off' : ''}
              </option>
            ))}
          </select>
        </label>
        <button type="submit" className="panel-button" disabled={busy}>
          Reschedule
        </button>
        <FieldHint id={`week-backlog-day-${item.id}-keys`}>
          Enter reschedules it. Esc leaves the day.
        </FieldHint>
      </form>

      {error ? (
        <p className="idea-error" role="alert">
          {error}
        </p>
      ) : null}
    </li>
  );
}
