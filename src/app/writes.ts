/**
 * The order of a write: the mark, the request, the answer — and never the
 * change before the answer.
 *
 * A local-first page may not draw a change as saved before the record holds it.
 * Every write whose answer changes a surface therefore has one order:
 *
 *   1. mark the row pending, and say so on the row;
 *   2. send the request;
 *   3. when the request answers, adopt the service's own value — the only value
 *      that may replace the row — and drop the mark;
 *   4. when the request is refused, the refusal is a fact as well: the change
 *      may then be drawn, marked "not saved", because the record has spoken.
 *
 * `showAfterWrite` is that order, in one place. The block patch, the habit
 * tick and the idea patch all run through it, so re-adding an optimistic
 * mutation is a failing test rather than a quiet lie on screen. The note tick
 * is the one exception: it runs through `NoteSession`, which holds the box at
 * the record's value in `pendingChecks` until its own write lands — the same
 * order, kept in the session that owns the note's text.
 */

import type { BlockPatch, DayBlock } from '../api';

export interface OrderedWrite<T> {
  /** The request. Nothing on screen may change value until it answers. */
  write: () => Promise<T>;
  /** Before the request goes out: mark the row pending. */
  onStart: () => void;
  /** The answer. The only value allowed to replace the row. */
  onAnswer: (value: T) => void;
  /** The request was answered with a failure, not left pending. */
  onRefusal: (error: unknown) => void;
  /** After either answer, success or refused. */
  onSettled: () => void;
}

/**
 * Run one write in the order above and resolve with the service's answer, or
 * with null when it was refused. It never throws: a surface that has to read a
 * refusal reads it in `onRefusal`.
 */
export async function showAfterWrite<T>({
  write,
  onStart,
  onAnswer,
  onRefusal,
  onSettled,
}: OrderedWrite<T>): Promise<T | null> {
  onStart();
  try {
    const answer = await write();
    onAnswer(answer);
    return answer;
  } catch (error) {
    onRefusal(error);
    return null;
  } finally {
    onSettled();
  }
}

/**
 * The blocks as drawn while their write is unanswered: a block with a pending
 * patch is drawn where the person put it, and every other block is untouched.
 * The committed block is never mutated — the pending patch is a separate layer
 * that a later answer replaces or a refusal turns into a committed value.
 */
export function withPendingPatches(
  blocks: readonly DayBlock[],
  pending: ReadonlyMap<string, BlockPatch>,
): DayBlock[] {
  if (pending.size === 0) return [...blocks];

  return blocks.map((block) => {
    const patch = pending.get(block.id);
    if (patch === undefined) return block;
    return {
      ...block,
      ...(patch.startMin !== undefined ? { startMin: patch.startMin } : {}),
      ...(patch.endMin !== undefined ? { endMin: patch.endMin } : {}),
      ...(patch.title !== undefined ? { title: patch.title } : {}),
    };
  });
}
