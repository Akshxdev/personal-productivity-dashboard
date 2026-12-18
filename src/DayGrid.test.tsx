import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DayGrid } from './DayGrid';
import type { BlockPatch, DayBlock } from './api';

/**
 * The day grid's markup and the two focus rules under it.
 *
 * Static markup is the first paint: the grid must not claim an ARIA structure
 * it does not have, and a block is an article, so its selection is
 * `aria-current` rather than a grid cell's `aria-selected`.
 *
 * The focus rules are the ones a keyboard depends on after an edit unmounts its
 * input. Effects do not run here, so the file's own wiring is read as text —
 * the same technique the shell's colour rule uses — while the decision itself
 * is held by `app/focus.test.ts` and the order of a write by `app/writes.test.ts`.
 */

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

function render(
  overrides: Partial<Parameters<typeof DayGrid>[0]> = {},
): string {
  return renderToStaticMarkup(
    <DayGrid
      day="2026-12-10"
      blocks={[block()]}
      nowMinutes={600}
      unsavedIds={new Set<string>()}
      runningId={null}
      elapsed={null}
      sealed={false}
      onToggleSession={() => undefined}
      onCreate={() => Promise.resolve(null)}
      onPatch={() => Promise.resolve(true)}
      onRemove={() => Promise.resolve({ ok: false, detail: 'no' })}
      onDuplicate={() => Promise.resolve({ ok: false, detail: 'no' })}
      {...overrides}
    />,
  );
}

describe('the grid a screen reader is given', () => {
  it('is a labelled group, not a grid with no rows', () => {
    const html = render();

    expect(html).toContain('role="group"');
    expect(html).toContain('aria-label="Day schedule"');
    // The old markup claimed a grid whose children were never rows or cells.
    expect(html).not.toContain('role="grid"');
  });

  it('selects a block with aria-current, which an article may carry', () => {
    const html = render();

    // Nothing is selected on the first paint, so neither attribute is drawn.
    expect(html).not.toContain('aria-selected');
    expect(html).not.toContain('aria-current');
    // The selection is `aria-current` on the article, and `data-selected` is
    // only the outline: a grid cell's `aria-selected` is not valid here.
    expect(gridSource).toContain("aria-current={selected ? 'true' : undefined}");
    expect(gridSource).toContain("data-selected={selected ? 'true' : undefined}");
  });

  it('points a sealed day at the sentence that says why it cannot change', () => {
    const html = render({ sealed: true });

    expect(html).toContain('aria-describedby="day-grid-sealed"');
    expect(html).toContain('id="day-grid-sealed"');
    expect(html).toContain('Sealed · this plan cannot change');
    // A sealed grid is not a read-only grid: that is an ARIA state of a grid.
    expect(html).not.toContain('aria-readonly');
  });

  it('says a block is saving while its write is unanswered, never that it saved', () => {
    const pending = new Map<string, BlockPatch>([
      ['b1', { startMin: 600, endMin: 660 }],
    ]);
    const html = render({ pendingPatches: pending });

    expect(html).toContain('data-saving="true"');
    expect(html).toContain('saving…');
    expect(html).toContain(', saving');
    expect(html).not.toContain('not saved');
    // Drawn where the person put it, from the pending patch.
    expect(html).toContain('10:00 – 11:00');
  });

  it('advertises the block keys on the block itself and offers its actions', () => {
    const html = render();

    expect(html).toContain('aria-keyshortcuts="S E D B R Delete Enter Alt+ArrowUp Alt+ArrowDown"');
    expect(html).toContain('keyboard: S start or stop, E or Enter edit, D duplicate, B send to backlog, R reschedule, Delete remove, Alt+Arrow resize');
    expect(html).toContain('Actions for Read');
    expect(html).toContain('class="block-head"');
    expect(html).toContain('class="block-head-right"');
    expect(gridSource).toContain('<Icon name="backlog" size={16} />');
    expect(gridSource).toContain('<span>Send to the backlog</span>');
    // No permanent line in the grid repeats the keys: the block's own
    // label and keyshortcuts carry them, and the manual lists them. Undo
    // is still offered where the eye is, in the notice after a removal.
    expect(html).not.toContain('Block keys');
  });

  it('advertises no block keys on a sealed day', () => {
    const html = render({ sealed: true });

    expect(html).not.toContain('aria-keyshortcuts="S E D Delete Enter"');
    expect(html).not.toContain('Block keys');
  });

  it('offers the undo where the eye is, in the notice at the top of the grid', () => {
    const html = render({
      lastRemoved: block({ id: 'gone', title: 'Gone block' }),
      onUndoRemove: () => Promise.resolve({ ok: false, detail: 'no' }),
    });

    expect(html).toContain('Undo removal');
    expect(html).toContain('Gone block');
    expect(html).toContain('aria-keyshortcuts="Control+Z"');
  });

  it('shows a quiet empty state with one action on an empty unsealed day', () => {
    const html = render({ blocks: [] });

    expect(html).toContain('grid-empty');
    expect(html).toContain('No blocks yet');
    expect(html).toContain('>Add a block<');

    const sealedHtml = render({ blocks: [], sealed: true });
    expect(sealedHtml).toContain('This day is sealed.');
    expect(sealedHtml).not.toContain('>Add a block<');
  });

  it('marks a refused block as not saved, and never as saving', () => {
    const html = render({ unsavedIds: new Set(['b1']) });

    expect(html).toContain('data-unsaved="true"');
    expect(html).toContain('not saved');
    expect(html).not.toContain('saving…');
  });
});

describe('interrupted blocks stay off the timeline', () => {
  it('does not render an interrupted block or share its column with the active block', () => {
    const html = render({
      blocks: [
        block({ id: 'displaced', title: 'Parked work', startMin: 1110, endMin: 1170, interrupted: true }),
        block({ id: 'urgent', title: 'Urgent call', startMin: 1110, endMin: 1170, urgent: true }),
      ],
    });

    expect(html).toContain('Urgent call');
    expect(html).not.toContain('Parked work');
    expect(html).not.toContain('block-conflict');
    expect(html).not.toContain('data-conflict="true"');
    const article = html.match(/<article[^>]*class="block"[^>]*>/)?.[0] ?? '';
    expect(article).toContain('left:calc(0% + 1px)');
    expect(article).toContain('width:calc(100% - 2px)');
  });

  it('treats a day whose only rows are interrupted as empty', () => {
    const html = render({ blocks: [block({ id: 'displaced', title: 'Parked work', interrupted: true })] });

    expect(html).toContain('No blocks yet');
    expect(html).not.toContain('Parked work');
  });
});

/** The file's own source, for the wiring that only a browser could exercise. */
const gridSource =
  (import.meta.glob('./DayGrid.tsx', {
    query: '?raw',
    import: 'default',
    eager: true,
  }) as Record<string, string>)['./DayGrid.tsx'] ?? '';

/** The body of `const <name> = useCallback(`, up to its closing brace. */
function handlerBody(source: string, name: string): string {
  const start = source.indexOf(`const ${name} = useCallback(`);
  expect(start, `${name} is in the source`).toBeGreaterThanOrEqual(0);
  // The arrow's body, not the first brace: a parameter may be an object type.
  const arrow = source.indexOf('=> {', start);
  const open = arrow === -1 ? source.indexOf('{', start) : arrow + 3;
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

describe('focus after an input unmounts', () => {
  it('closes the editor only on the confirmed answer, then returns focus to the block', () => {
    const body = handlerBody(gridSource, 'saveEditing');

    // The write is awaited; nothing closes or claims saved before it answers.
    expect(body).toContain('await onPatch(id, patch)');
    expect(body).toContain('if (saved)');
    expect(body).toContain('closeEditing(id, true)');
    // A refusal stays in the editor with the reason, ready to try again.
    expect(body).toContain('setEditError(');
  });

  it('returns focus to the block an edit began on, from the keyboard paths', () => {
    const body = handlerBody(gridSource, 'closeEditing');

    expect(body).toContain('focusBlockRef(blockRefs.current, id)');
    expect(body).toContain('if (id && restoreFocus)');
    // Escape cancels through the same door, so focus lands the same way.
    expect(gridSource).toContain('closeEditing(editingId, true)');
    expect(gridSource).toContain("event.key === 'Escape'");
  });

  it('returns focus to the grid when Escape throws a new draft away', () => {
    const body = handlerBody(gridSource, 'cancelDraft');

    expect(body).toContain('gridRef.current?.focus()');
  });
});

describe('the timeline editor', () => {
  it('previews a drag as a ghost and never moves the block before the answer', () => {
    // The ghost is a separate layer; the block stays at the record's range.
    expect(gridSource).toContain('block-ghost');
    expect(gridSource).toContain('withPendingPatches(activeBlocks, pending)');
    expect(gridSource).not.toContain('drag && drag.id === block.id');
  });

  it('gives the draft both edges and states its live duration', () => {
    expect(gridSource).toContain('rangeDuration(draftRange)');
    expect(gridSource).toContain("beginDraftResize(event, 'start')");
    expect(gridSource).toContain("beginDraftResize(event, 'end')");
  });

  it('keeps Alt+Arrow for resize, and B and R for backlog and reschedule', () => {
    expect(gridSource).toContain(
      "event.altKey && !event.metaKey && !event.ctrlKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')",
    );
    expect(gridSource).toContain("event.key === 'b' || event.key === 'B'");
    expect(gridSource).toContain("event.key === 'r' || event.key === 'R'");
  });

  it('names a fresh draft overlap instead of hiding it, and still creates it', () => {
    const body = handlerBody(gridSource, 'commitDraft');

    expect(body).toContain('overlapsOf(target, activeBlocks)');
    expect(body).toContain('both are marked');
    expect(body.indexOf('await onCreate')).toBeLessThan(body.indexOf('both are marked'));
  });

  it('refuses a resize into another block with a reason', () => {
    const body = handlerBody(gridSource, 'commitResize');

    expect(body).toContain('resizeRefusal(block, target)');
    expect(body).toContain("setNotice({ kind: 'error', text: refusal })");
  });

  it('rounds a Shift preview back to the quarter-hour record on commit', () => {
    expect(gridSource).toContain('roundRangeToGrid(preview.range)');
    expect(gridSource).toContain('sample.event.shiftKey ? 1 : SNAP_MINUTES');
  });

  it('keeps whatever landed for undo when a later change is refused', () => {
    const body = handlerBody(gridSource, 'commitChanges');

    expect(body).toContain('await onPatch(');
    expect(body).toContain('done.push(');
    expect(body).toContain('if (done.length > 0)');
  });

  it('does not trap the draft field: only Enter, Escape and Alt+Arrow are handled', () => {
    const body = handlerBody(gridSource, 'onDraftKeyDown');

    // Typing itself is never stopped; Escape alone stops, because it is
    // the field's own step of the ladder and must not also close a sheet.
    expect(body.split('stopPropagation')).toHaveLength(2);
    expect(body).toContain("event.key === 'Enter'");
    expect(body).toContain("event.key === 'Escape'");
    expect(body).toContain('event.altKey');
  });

  it('computes signed drag deltas and scroll compensation in beginDrag and beginDraftResize', () => {
    const moveBody = handlerBody(gridSource, 'beginDrag');
    const draftResizeBody = handlerBody(gridSource, 'beginDraftResize');

    expect(moveBody).toContain('snappedDeltaMinutes(');
    expect(moveBody).not.toContain('snappedMinutesAtOffset(sample.y - downY');
    expect(moveBody).toContain('scrollDelta');

    expect(draftResizeBody).toContain('snappedDeltaMinutes(');
    expect(draftResizeBody).not.toContain('snappedMinutesAtOffset(sample.y - downY');
    expect(draftResizeBody).toContain('scrollDelta');
  });

  it('lets the newest edit own Ctrl+Z: a removal drops the older move offer', () => {
    const body = handlerBody(gridSource, 'runRemove');

    expect(body).toContain('setLastMove(null)');
  });
});
