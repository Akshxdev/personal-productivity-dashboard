import { describe, expect, it } from 'vitest';
import {
  ideaPatchAfterWrite,
  keyedWriteQueue,
  showAfterWrite,
  withPendingPatches,
} from './writes';
import type { BlockPatch, DayBlock, DayNote, Idea } from '../api';
import { checkboxKey } from '../markdown';
import { NoteSession } from '../noteSession';

/**
 * The order of a write, held by a test.
 *
 * The rule the branch review broke: nothing on screen changes value before the
 * answer. These tests drive the real function the workspace handlers call, with
 * a request they can hold open, and they check what reached the screen at each
 * moment — not just the end state.
 */

/** A request the test resolves or rejects by hand, so "before the answer" is a
 * real moment and not a race. */
function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

/** The calls that actually change what is on screen. */
function recorder() {
  const calls: string[] = [];
  return {
    calls,
    onStart: () => calls.push('pending'),
    onAnswer: () => calls.push('answer'),
    onRefusal: () => calls.push('refusal'),
    onSettled: () => calls.push('settled'),
  };
}

function block(overrides: Partial<DayBlock> = {}): DayBlock {
  return {
    id: 'b1',
    taskId: null,
    ideaId: null,
    day: '2026-12-10',
    startMin: 540,
    endMin: 600,
    title: 'Read',
    conflict: false,
    plannedMinutes: 60,
    workedMinutes: 0,
    coverage: null,
    outcome: null,
    ...overrides,
  };
}

describe('showAfterWrite', () => {
  it('marks the row pending and changes nothing else until the answer', async () => {
    const write = deferred<string>();
    const record = recorder();
    const answered: string[] = [];

    const done = showAfterWrite({
      write: () => write.promise,
      onStart: record.onStart,
      onAnswer: (value) => {
        record.onAnswer();
        answered.push(value);
      },
      onRefusal: record.onRefusal,
      onSettled: record.onSettled,
    });

    // The request is out and unanswered: only the pending mark has happened.
    expect(record.calls).toEqual(['pending']);
    expect(answered).toEqual([]);

    write.resolve('from the service');
    await done;

    // The answer is the only value that reached the screen, and it came last.
    expect(record.calls).toEqual(['pending', 'answer', 'settled']);
    expect(answered).toEqual(['from the service']);
  });

  it('takes the refusal path, and never the answer path, when the write fails', async () => {
    const write = deferred<string>();
    const record = recorder();
    const refusal = new Error('refused');
    const seen: unknown[] = [];

    const done = showAfterWrite({
      write: () => write.promise,
      onStart: record.onStart,
      onAnswer: record.onAnswer,
      onRefusal: (error) => {
        record.onRefusal();
        seen.push(error);
      },
      onSettled: record.onSettled,
    });

    write.reject(refusal);
    const result = await done;

    expect(result).toBeNull();
    expect(record.calls).toEqual(['pending', 'refusal', 'settled']);
    expect(record.calls).not.toContain('answer');
    expect(seen).toEqual([refusal]);
  });

  it('never throws, so a surface reads the refusal instead of crashing', async () => {
    const order = showAfterWrite({
      write: () => Promise.reject(new Error('offline')),
      onStart: () => undefined,
      onAnswer: () => undefined,
      onRefusal: () => undefined,
      onSettled: () => undefined,
    });

    await expect(order).resolves.toBeNull();
  });

  it('resolves with the answer so a caller can read it', async () => {
    const order = showAfterWrite({
      write: () => Promise.resolve({ id: 'b1' }),
      onStart: () => undefined,
      onAnswer: () => undefined,
      onRefusal: () => undefined,
      onSettled: () => undefined,
    });

    await expect(order).resolves.toEqual({ id: 'b1' });
  });
});

describe('keyedWriteQueue', () => {
  it('holds a second write to the same block until the first one settles', async () => {
    const queue = keyedWriteQueue<DayBlock>();
    const first = deferred<DayBlock>();
    const second = deferred<DayBlock>();
    const started: string[] = [];

    const one = queue('b1', () => {
      started.push('first');
      return first.promise;
    });
    const two = queue('b1', () => {
      started.push('second');
      return second.promise;
    });

    // Two patches in flight: the worker has only been asked for the first, so
    // an older patch cannot commit after the newer one.
    expect(started).toEqual(['first']);

    first.resolve(block({ id: 'b1', title: 'First' }));
    await one;
    await Promise.resolve();
    expect(started).toEqual(['first', 'second']);

    second.resolve(block({ id: 'b1', title: 'Second' }));
    await expect(two).resolves.toMatchObject({ title: 'Second' });
  });

  it('lets two different blocks write at the same time', async () => {
    const queue = keyedWriteQueue<DayBlock>();
    const held = deferred<DayBlock>();
    const started: string[] = [];

    void queue('b1', () => {
      started.push('b1');
      return held.promise;
    });
    const other = queue('b2', () => {
      started.push('b2');
      return Promise.resolve(block({ id: 'b2' }));
    });

    expect(started).toEqual(['b1', 'b2']);
    await expect(other).resolves.toMatchObject({ id: 'b2' });
    held.resolve(block({ id: 'b1' }));
  });

  it('still runs the next write after a refusal', async () => {
    const queue = keyedWriteQueue<string>();
    const one = queue('b1', () => Promise.reject(new Error('refused')));
    const two = queue('b1', () => Promise.resolve('next'));

    await expect(one).rejects.toThrow('refused');
    await expect(two).resolves.toBe('next');
  });
});

describe('ideaPatchAfterWrite', () => {
  const before: Idea = {
    id: 'i1',
    title: 'Old',
    body: '',
    status: 'open',
    actionTaken: '',
    qOrder: 0,
    tags: [],
    dropReason: null,
    createdAt: '2026-12-10T09:00:00.000Z',
    updatedAt: '2026-12-10T09:00:00.000Z',
    droppedAt: null,
    picks: [],
  };

  it('changes nothing on the card until the service answers', async () => {
    const write = deferred<Idea>();
    const calls: string[] = [];
    const answered: Idea[] = [];
    const after: Idea = { ...before, title: 'New', status: 'done' };

    const done = ideaPatchAfterWrite({ title: 'New', status: 'done' }, {
      write: () => write.promise,
      previous: () => before,
      isCurrent: () => true,
      onStart: () => calls.push('pending'),
      onAnswer: (idea) => {
        calls.push('answer');
        answered.push(idea);
      },
      onRefused: () => calls.push('refusal'),
      onSettled: () => calls.push('settled'),
    });

    expect(calls).toEqual(['pending']);
    expect(answered).toEqual([]);

    write.resolve(after);
    await expect(done).resolves.toEqual(after);
    expect(calls).toEqual(['pending', 'answer', 'settled']);
    expect(answered).toEqual([after]);
  });

  it('draws the refused change from applyIdeaPatch, never the answer path', async () => {
    const failure = new Error('refused');
    const calls: string[] = [];
    const refused: { idea: Idea; error: unknown }[] = [];

    const done = ideaPatchAfterWrite(
      { status: 'dropped', reason: '  Not worth a slot.  ' },
      {
        write: () => Promise.reject(failure),
        previous: () => before,
        isCurrent: () => true,
        onStart: () => calls.push('pending'),
        onAnswer: () => calls.push('answer'),
        onRefused: (idea, error) => {
          calls.push('refusal');
          refused.push({ idea, error });
        },
        onSettled: () => calls.push('settled'),
      },
    );

    await expect(done).resolves.toBeNull();
    expect(calls).toEqual(['pending', 'refusal', 'settled']);
    expect(calls).not.toContain('answer');
    expect(refused).toHaveLength(1);
    expect(refused[0]?.error).toBe(failure);
    // The card takes the one patch helper the pure rules own, including the
    // service's job of stamping the drop reason and time.
    expect(refused[0]?.idea).toMatchObject({
      status: 'dropped',
      dropReason: 'Not worth a slot.',
    });
    expect(refused[0]?.idea.droppedAt).toBe(refused[0]?.idea.updatedAt);
  });

  it('never paints a stale answer', async () => {
    const write = deferred<Idea>();
    const calls: string[] = [];

    const done = ideaPatchAfterWrite({ title: 'New' }, {
      write: () => write.promise,
      previous: () => before,
      isCurrent: () => false,
      onStart: () => calls.push('pending'),
      onAnswer: () => calls.push('answer'),
      onRefused: () => calls.push('refusal'),
      onSettled: () => calls.push('settled'),
    });

    write.resolve({ ...before, title: 'New' });
    await done;
    expect(calls).toEqual(['pending', 'settled']);
  });
});

describe('withPendingPatches', () => {
  it('draws a pending block where the person put it, and leaves the rest alone', () => {
    const read = block({ id: 'b1', title: 'Read', startMin: 540, endMin: 600 });
    const walk = block({ id: 'b2', title: 'Walk', startMin: 600, endMin: 660 });
    const pending = new Map<string, BlockPatch>([['b1', { startMin: 600, endMin: 660 }]]);

    const drawn = withPendingPatches([read, walk], pending);

    expect(drawn[0]).toMatchObject({ id: 'b1', startMin: 600, endMin: 660 });
    expect(drawn[1]).toEqual(walk);
  });

  it('does not touch the committed block it was given', () => {
    const read = block({ startMin: 540, endMin: 600 });
    const pending = new Map<string, BlockPatch>([['b1', { startMin: 600 }]]);

    withPendingPatches([read], pending);

    expect(read.startMin).toBe(540);
    expect(read.endMin).toBe(600);
  });

  it('applies a title patch the same way', () => {
    const read = block({ title: 'Read' });
    const drawn = withPendingPatches([read], new Map([['b1', { title: 'Read more' }]]));

    expect(drawn[0]?.title).toBe('Read more');
    expect(read.title).toBe('Read');
  });

  it('is the blocks themselves when nothing is pending', () => {
    const read = block();
    expect(withPendingPatches([read], new Map())).toEqual([read]);
  });

  it('ignores a pending id that is not in the list', () => {
    const read = block();
    const drawn = withPendingPatches([read], new Map([['gone', { startMin: 0 }]]));
    expect(drawn).toEqual([read]);
  });
});

/**
 * The wiring, read out of the sources.
 *
 * `showAfterWrite` can hold the order and still be bypassed by a handler that
 * writes to the screen first. These read the two files the four writes live in
 * and fail if a screen mutation can happen before the request: the test that
 * would have caught the branch's optimistic updates.
 */
const workspaceSource =
  (import.meta.glob('./useWorkspace.ts', {
    query: '?raw',
    import: 'default',
    eager: true,
  }) as Record<string, string>)['./useWorkspace.ts'] ?? '';

/** The body of `const <name> = useCallback(`, up to its closing brace. */
function handlerBody(source: string, name: string): string {
  const start = source.indexOf(`const ${name} = useCallback(`);
  expect(start, `${name} is in the source`).toBeGreaterThanOrEqual(0);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open, index + 1);
    }
  }
  return source.slice(open);
}

describe('the ordered write is what the handlers use', () => {
  it('sends a block patch through it, with no screen call before the request', () => {
    const body = handlerBody(workspaceSource, 'handlePatch');

    expect(body).toContain('showAfterWrite');
    // The seq guard alone stops a stale paint but not a stale commit: the
    // handler sends the next patch only after this one settles, per block.
    expect(body).toContain('blockWriteQueue.current(');
    // Nothing before the request may touch the screen: the whole slice up to
    // `showAfterWrite` holds no state setter and no `updateBlocks` call. The
    // per-block sequence counter's `blockWriteSeq.current.set(...)` is ref
    // bookkeeping, not a state setter, so the pattern wants a capital next.
    const before = body.slice(0, body.indexOf('showAfterWrite'));
    expect(before).not.toMatch(/\bset[A-Z]\w*\(/);
    expect(before).not.toContain('updateBlocks(');
  });

  it('sends a block removal through it, dropping the block only on the answer', () => {
    const body = handlerBody(workspaceSource, 'handleRemoveBlock');

    expect(body).toContain('showAfterWrite');
    expect(body).toContain('removeBlockRequest(block.id)');
    const before = body.slice(0, body.indexOf('showAfterWrite'));
    expect(before).not.toMatch(/\bset[A-Z]\w*\(/);
    expect(before).not.toContain('updateBlocks(');
    // The undo offer is made from the answer, never before it.
    expect(body).toContain('setLastRemoved(removed)');
  });

  it('sends the undo and the duplicate through it the same way', () => {
    for (const name of ['handleUndoRemove', 'handleDuplicateBlock']) {
      const body = handlerBody(workspaceSource, name);
      expect(body).toContain('showAfterWrite');
      const before = body.slice(0, body.indexOf('showAfterWrite'));
      expect(before).not.toContain('updateBlocks(');
    }
    expect(handlerBody(workspaceSource, 'handleUndoRemove')).toContain(
      'restoreBlockRequest(removed.id)',
    );
    expect(handlerBody(workspaceSource, 'handleDuplicateBlock')).toContain(
      'duplicateBlockRequest(block.id)',
    );
  });

  it('sends a habit tick through it, with no flip before the request', () => {
    const body = handlerBody(workspaceSource, 'handleHabitTick');

    expect(body).toContain('showAfterWrite');
    expect(body.indexOf('showAfterWrite')).toBeLessThan(body.indexOf('set'));
  });

  it('shows an idea patch only after the request has answered', () => {
    const body = handlerBody(workspaceSource, 'handlePatchIdea');

    // The handler now delegates the order to one helper. The helper's own
    // test proves it uses the pure patch rule on the refusal path only.
    expect(body).toContain('ideaPatchAfterWrite(');
    const before = body.slice(0, body.indexOf('ideaPatchAfterWrite('));
    expect(before).not.toMatch(/\bset[A-Z]\w*\(/);
  });

  it('sends a note tick through the session, so the box moves after the answer', async () => {
    // Driven the way noteSession.test.ts drives it: a write held open makes
    // "before the answer" a real moment, and the snapshot is what the drawer
    // paints. No source text is inspected here.
    const key = checkboxKey('ship it', 0);
    const text = '# Day\n- [ ] ship it';
    const written = deferred<DayNote>();
    const notes = new NoteSession({
      day: '2026-12-10',
      tab: 'write-order-test',
      read: async () => ({
        date: '2026-12-10',
        markdown: text,
        checks: {},
        updatedAt: '2026-12-10T09:00:00.000Z',
        saved: true,
      }),
      write: () => written.promise,
    });
    await notes.start();

    notes.tick(key, true);
    // The editor text carries the flip, but the box is held at the record's
    // value until the write lands.
    expect(notes.getSnapshot().text).toContain('- [x] ship it');
    expect(notes.getSnapshot().pendingChecks[key]).toBe(false);

    written.resolve({
      date: '2026-12-10',
      markdown: '# Day\n- [x] ship it',
      checks: {},
      updatedAt: '2026-12-10T10:00:00.000Z',
      saved: true,
    });
    for (let step = 0; step < 20; step += 1) await Promise.resolve();
    expect(notes.getSnapshot().pendingChecks).toEqual({});
  });
});
