import { describe, expect, it, vi } from 'vitest';
import { trapTab, trapTarget } from './focusTrap';

/**
 * The one Tab trap both drawers share. The drawers are fixed overlays at
 * every width (Shell.css), so Tab must wrap inside whichever is open; this
 * rule is tested with plain objects, no browser needed.
 */

function fakeEl() {
  return { focus: vi.fn() };
}

function fakeEvent(shiftKey = false) {
  return { key: 'Tab', shiftKey, preventDefault: vi.fn() };
}

function fakeContainer(items: ReturnType<typeof fakeEl>[]) {
  return {
    querySelectorAll: () => items,
  };
}

describe('trapTarget', () => {
  it('wraps Tab from the last control back to the first', () => {
    const items = [fakeEl(), fakeEl(), fakeEl()];
    expect(trapTarget(items, items[2], false)).toBe(items[0]);
  });

  it('wraps Shift+Tab from the first control back to the last', () => {
    const items = [fakeEl(), fakeEl(), fakeEl()];
    expect(trapTarget(items, items[0], true)).toBe(items[2]);
  });

  it('leaves Tab alone in the middle of the panel', () => {
    const items = [fakeEl(), fakeEl(), fakeEl()];
    expect(trapTarget(items, items[1], false)).toBeNull();
    expect(trapTarget(items, items[1], true)).toBeNull();
  });

  it('pulls focus back when it starts outside the panel', () => {
    const items = [fakeEl(), fakeEl()];
    const outside = fakeEl();
    expect(trapTarget(items, outside, false)).toBe(items[0]);
    expect(trapTarget(items, outside, true)).toBe(items[1]);
    expect(trapTarget(items, null, false)).toBe(items[0]);
  });

  it('has nowhere to go when the panel holds nothing focusable', () => {
    expect(trapTarget([], null, false)).toBeNull();
  });
});

describe('trapTab', () => {
  it('wraps focus at the end of the panel and prevents the escape', () => {
    const items = [fakeEl(), fakeEl()];
    const event = fakeEvent();
    trapTab(event, fakeContainer(items) as never, items[1] as never);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(items[0]?.focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it('keeps Tab from leaving an empty panel', () => {
    const event = fakeEvent();
    trapTab(event, fakeContainer([]) as never, null);
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });
});
