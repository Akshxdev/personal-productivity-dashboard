import { describe, expect, it } from 'vitest';
import { showAfterWrite, withPendingPatches } from './writes';
import type { BlockPatch, DayBlock } from '../api';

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

const drawerSource =
  (import.meta.glob('../NoteDrawer.tsx', {
    query: '?raw',
    import: 'default',
    eager: true,
  }) as Record<string, string>)['../NoteDrawer.tsx'] ?? '';

const sessionSource =
  (import.meta.glob('../noteSession.ts', {
    query: '?raw',
    import: 'default',
    eager: true,
  }) as Record<string, string>)['../noteSession.ts'] ?? '';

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
    // Nothing before the request may touch the screen: the whole slice up to
    // `showAfterWrite` holds no state setter and no `updateBlocks` call. The
    // per-block sequence counter's `blockWriteSeq.current.set(...)` is ref
    // bookkeeping, not a state setter, so the pattern wants a capital next.
    const before = body.slice(0, body.indexOf('showAfterWrite'));
    expect(before).not.toMatch(/\bset[A-Z]\w*\(/);
    expect(before).not.toContain('updateBlocks(');
  });

  it('sends a habit tick through it, with no flip before the request', () => {
    const body = handlerBody(workspaceSource, 'handleHabitTick');

    expect(body).toContain('showAfterWrite');
    expect(body.indexOf('showAfterWrite')).toBeLessThan(body.indexOf('set'));
  });

  it('shows an idea patch only after the request has answered', () => {
    const body = handlerBody(workspaceSource, 'handlePatchIdea');

    expect(body).toContain('await patchIdeaRequest(');
    // The card takes the service's idea, never a locally patched copy.
    expect(body).not.toContain('applyIdeaPatch');
    expect(body.indexOf('setIdeas((')).toBeGreaterThan(body.indexOf('patchIdeaRequest('));
  });

  it('sends a note tick through the session, so the box moves after the answer', () => {
    // The drawer no longer carries its own tick write: `NoteSession.tick` is
    // main's successor to the old `showAfterWrite` tick, and the drawer only
    // delegates. No local checks state flips the box before the answer.
    expect(drawerSource).toContain('(key: string, checked: boolean) => session.tick(key, checked)');
    expect(drawerSource).not.toContain('setChecks(');
    // The session holds the box at the record's value while the write is out,
    // and only a settled write whose text the record echoed may read clean:
    // the same order `showAfterWrite` enforces, in the session's own terms.
    expect(sessionSource).toContain('value: confirmedState ?? false');
    expect(sessionSource).toContain('pendingChecks: this.holdsChecks()');
    expect(sessionSource).toContain('if (this.view.text === saved.markdown)');
  });
});
