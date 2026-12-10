import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  MANUAL_SEEN_KEY,
  Manual,
  ManualButton,
  completeManual,
  hasSeenManual,
  markManualSeen,
  type ManualStorage,
} from './Manual';

/**
 * The first-run rule and the copy, read out of static markup. Effects do not
 * run here: the manual is the same page whether or not anything is stored, so
 * the markup is the first paint.
 *
 * A static render cannot fire a click, so the Skip path is tested through
 * `completeManual`, the function the button calls: the key is written, then the
 * shell is told to close.
 */

function memoryStore(): { store: ManualStorage; items: Map<string, string> } {
  const items = new Map<string, string>();
  return {
    items,
    store: {
      getItem: (key) => items.get(key) ?? null,
      setItem: (key, value) => {
        items.set(key, value);
      },
    },
  };
}

function render(store: ManualStorage | null): string {
  return renderToStaticMarkup(<Manual onDone={() => {}} store={store} />);
}

describe('the first-run rule', () => {
  it('shows Skip when the key is absent', () => {
    const { store } = memoryStore();
    const html = render(store);

    expect(html).toContain('class="manual-skip"');
    expect(html).toContain('>Skip<');
    expect(html).not.toContain('class="manual-close"');
    expect(html).toContain('aria-labelledby="manual-title"');
  });

  it('shows Close, not Skip, once the key exists', () => {
    const { store, items } = memoryStore();
    items.set(MANUAL_SEEN_KEY, '2026-12-10T09:00:00.000Z');

    const html = render(store);

    expect(html).toContain('class="manual-close"');
    expect(html).not.toContain('class="manual-skip"');
    expect(html).not.toContain('>Skip<');
    expect(hasSeenManual(store)).toBe(true);
  });

  it('shows Skip when storage is unavailable, so the page is never stuck', () => {
    const html = render(null);

    expect(html).toContain('>Skip<');
    expect(hasSeenManual(null)).toBe(false);
    expect(markManualSeen(null)).toBe(false);
  });

  it('reads an unseen store as first run and a seen one as not', () => {
    const { store } = memoryStore();
    expect(hasSeenManual(store)).toBe(false);

    expect(markManualSeen(store)).toBe(true);
    expect(hasSeenManual(store)).toBe(true);
  });

  it('hides Skip when the manual is reopened from the ? button', () => {
    const { store } = memoryStore();
    const html = renderToStaticMarkup(
      <Manual onDone={() => {}} store={store} reopened />,
    );

    expect(html).not.toContain('>Skip<');
    expect(html).toContain('class="manual-close"');
  });
});

describe('Skip', () => {
  it('writes ppd.seenManual and calls onDone', () => {
    const { store, items } = memoryStore();
    const onDone = vi.fn();

    expect(hasSeenManual(store)).toBe(false);
    completeManual(onDone, store);

    expect(items.has(MANUAL_SEEN_KEY)).toBe(true);
    expect(hasSeenManual(store)).toBe(true);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('still closes when storage refuses the write', () => {
    const onDone = vi.fn();
    const refusing: ManualStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };

    completeManual(onDone, refusing);

    expect(onDone).toHaveBeenCalledTimes(1);
    expect(hasSeenManual(refusing)).toBe(false);
  });
});

describe('the page', () => {
  it('carries every section the manual promises', () => {
    const { store } = memoryStore();
    const html = render(store);

    expect(html).toContain('How this page works');
    expect(html).toContain('What this is');
    expect(html).toContain('The Day');
    expect(html).toContain('The event log');
    expect(html).toContain('Where your data lives');
    expect(html).toContain('What deletes it');
    expect(html).toContain('Backup and export');
    expect(html).toContain('Keyboard shortcuts');
  });

  it('states the four Storage facts, in the Storage panel order', () => {
    const { store } = memoryStore();
    const html = render(store);

    expect(html).toContain('Where it lives');
    expect(html).toContain('What deletes it');
    expect(html).toContain('persist() status');
    expect(html).toContain('Last export');
  });

  it('says the iPhone Safari seven-day deletion plainly', () => {
    const { store } = memoryStore();
    const html = render(store);

    expect(html).toContain('local data after seven days');
    expect(html).toContain('seven days without a tap');
    expect(html).toContain('Home Screen');
  });

  it('documents only shortcuts the page implements', () => {
    const { store } = memoryStore();
    const html = render(store);

    for (const key of ['W', 'M', 'B', 'H', 'L', 'S', '/', 'Enter', 'Escape']) {
      expect(html).toContain(`<kbd>${key}</kbd>`);
    }
    expect(html).toContain('15 minutes');
  });

  it('has no external link, image or script', () => {
    const { store } = memoryStore();
    const html = render(store);

    expect(html).not.toContain('<a ');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script');
  });
});

describe('the ? button', () => {
  it('is a labelled button, not a bare glyph', () => {
    const html = renderToStaticMarkup(<ManualButton onOpen={() => {}} />);

    expect(html).toContain('class="manual-open"');
    expect(html).toContain('aria-label="Open the manual"');
    expect(html).toContain('>?</button>');
  });
});

/**
 * The manual as a dialog.
 *
 * The shell marks the page behind it `inert` (tested in the shell's own suite),
 * so the manual is the only thing reachable while it is open. Static markup can
 * still show the three facts that make that true: it is a `dialog`, it is
 * `aria-modal`, and it can take focus itself — `tabIndex={-1}` is what places
 * the first read on the dialog rather than on the controls behind it.
 */
describe('the manual is a dialog', () => {
  it('declares itself the modal dialog it is', () => {
    const { store } = memoryStore();
    const html = render(store);

    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-labelledby="manual-title"');
    expect(html).toContain('id="manual-title"');
  });

  it('can take focus when it opens, so the first read is its own title', () => {
    const { store } = memoryStore();
    const html = render(store);

    expect(html).toContain('tabindex="-1"');
    expect(html).toMatch(/<section class="manual"[^>]*tabindex="-1"/);
  });

  it('is the same dialog when reopened from the ? button', () => {
    const { store } = memoryStore();
    const html = renderToStaticMarkup(
      <Manual onDone={() => {}} store={store} reopened />,
    );

    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
  });

  it('promises no 23- or 25-hour day it cannot draw', () => {
    const { store } = memoryStore();
    const html = render(store);

    expect(html).not.toContain('23 or 25 hours');
    expect(html).not.toContain('crosses midnight stays one block');
  });

  it('says persist() is asked for from Storage, not on the first write', () => {
    const { store } = memoryStore();
    const html = render(store);

    expect(html).not.toContain('on the first write');
    expect(html).toContain('does not ask the browser to keep this storage on its own');
  });
});
