import { renderToStaticMarkup } from 'react-dom/server';
import { KEYBOARD_MAP } from '../app/keyboard';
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
 * run here: the manual reads the same whether or not anything is stored, so
 * the markup is the first paint.
 *
 * A static render cannot fire a click, so both ways forward are tested through
 * `completeManual`, the function the buttons call: the key is written, then the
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
  it('offers one primary action and keeps Skip visible', () => {
    const { store } = memoryStore();
    const html = render(store);

    expect(html).toContain('class="manual-go"');
    expect(html).toContain('>Go to dashboard<');
    expect(html).toContain('class="manual-skip"');
    expect(html).toContain('>Skip<');
    expect(html).not.toContain('class="manual-close"');
    expect(html).toContain('aria-labelledby="manual-title"');
  });

  it('keeps Skip visible and closes on a reopen', () => {
    const { store, items } = memoryStore();
    items.set(MANUAL_SEEN_KEY, '2026-12-10T09:00:00.000Z');

    const html = render(store);

    expect(html).toContain('class="manual-skip"');
    expect(html).toContain('>Skip<');
    expect(html).toContain('class="manual-go"');
    expect(html).toContain('>Go to dashboard<');
    expect(hasSeenManual(store)).toBe(true);
  });

  it('still offers both ways forward when storage is unavailable', () => {
    const html = render(null);

    expect(html).toContain('>Go to dashboard<');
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

  it('hides the first-run label when the manual is reopened from the ? button', () => {
    const { store } = memoryStore();
    const html = renderToStaticMarkup(
      <Manual onDone={() => {}} store={store} reopened />,
    );

    expect(html).toContain('>Go to dashboard<');
    expect(html).not.toContain('>Close the manual<');
    expect(html).toContain('>Skip<');
  });
});

describe('the two ways forward', () => {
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

describe('the dashboard', () => {
  it('carries every section the manual promises', () => {
    const { store } = memoryStore();
    const html = render(store);

    expect(html).toContain('Your day, on one timeline.');
    expect(html).toContain('What this is');
    expect(html).toContain('The Day');
    expect(html).toContain('The event log');
    expect(html).toContain('Where your data lives');
    expect(html).toContain('What deletes it');
    expect(html).toContain('Backup and export');
    expect(html).toContain('Keyboard shortcuts');
  });

  it('opens with a headline, one sentence and the primary action at the top right', () => {
    const { store } = memoryStore();
    const html = render(store);

    expect(html).toContain('<h1 id="manual-title" class="manual-title">');
    expect(html).toContain('Your day, on one timeline.');
    expect(html).toContain('A plan, a backlog, notes and a log of what happened here.');
    expect(html.indexOf('manual-title')).toBeLessThan(html.indexOf('manual-lead'));
    // The primary action sits in the bar above the hero, so it is visible
    // at 1280x800 without scrolling: bar first, then Skip, then Go.
    expect(html.indexOf('manual-skip')).toBeLessThan(html.indexOf('manual-go'));
    expect(html.indexOf('manual-go')).toBeLessThan(html.indexOf('manual-hero'));
  });

  it('shows the dashboard alive in a read-only preview before teaching it', () => {
    const { store } = memoryStore();
    const html = render(store);

    expect(html).toContain('manual-preview');
    expect(html).toContain('This preview writes nothing.');
    expect(html).toContain('inert=""');
    // Real components, not a drawn mock: strip, grid with a block and the
    // now line, the backlog rail and the radio player.
    expect(html).toContain('current-strip');
    expect(html).toContain('class="day-grid"');
    expect(html).toContain('Write the week notes');
    expect(html).toContain('now-line');
    expect(html).toContain('backlog');
    expect(html).toContain('class="radio"');
    expect(html.indexOf('manual-preview')).toBeLessThan(html.indexOf('manual-walk'));
  });

  it('walks through every dashboard component in turn, one sentence each', () => {
    const { store } = memoryStore();
    const html = render(store);

    const order = [
      'id="manual-walk-timeline"',
      'id="manual-walk-quickstart"',
      'id="manual-walk-backlog"',
      'id="manual-walk-habits"',
      'id="manual-walk-notes"',
      'id="manual-walk-ideas"',
      'id="manual-walk-log"',
      'id="manual-walk-radio"',
      'id="manual-walk-storage"',
    ];
    let previous = -1;
    for (const marker of order) {
      const at = html.indexOf(marker);
      expect(at, marker).toBeGreaterThan(previous);
      previous = at;
    }
    for (const sentence of [
      'A day runs from 00:00 to 24:00, and the line marks where now sits in it.',
      'Type a task and press Enter to start it now.',
      'What a block did not finish lands here, with its cause, until you schedule, defer or dismiss it.',
      'A habit is ticked by the day, never by adding a zero-length block.',
      'Ideas wait in a queue, in order, until you pick one into the day.',
      'One station plays only when you press Play; nothing streams on load.',
      'Everything lives in this browser, on this device',
    ]) {
      expect(html, sentence).toContain(sentence);
    }
  });

  it('states the Storage facts in the Storage panel order, once', () => {
    const { store } = memoryStore();
    const html = render(store);

    expect(html).toContain('Where it lives');
    expect(html).toContain('Kept on this device');
    expect(html).toContain('Last export');
    // The old duplicate heading and the old tracked-caps label are gone.
    expect(html).not.toContain('persist() status');
    expect(html.match(/What deletes it/g)).toHaveLength(1);
  });

  it('matches the Storage panel on auto-export and import checks', () => {
    const { store } = memoryStore();
    const html = render(store);

    expect(html).toContain('on the first open of the day');
    expect(html).toContain('whenever the record is not empty');
    expect(html).toContain('seq order and the database header');
  });

  it('says the iPhone Safari seven-day deletion plainly', () => {
    const { store } = memoryStore();
    const html = render(store);

    expect(html).toContain('local data after seven days');
    expect(html).toContain('seven days without a tap');
    expect(html).toContain('Home Screen');
  });

  it('documents only shortcuts the dashboard implements, from the one keyboard map', () => {
    const { store } = memoryStore();
    const html = render(store);

    // Every row of the map is printed: its keys as kbd parts and its label.
    // The map is the same table the registrations dispatch from, so a
    // shortcut the page implements cannot be missing here, and one printed
    // here is implemented there.
    const text = html.replaceAll('&#x27;', "'");
    for (const row of KEYBOARD_MAP) {
      expect(text, row.id).toContain(row.label);
      for (const key of row.keys) {
        expect(html, `${row.id} key ${key}`).toContain(`<kbd>${key}</kbd>`);
      }
    }
    expect(html).toContain('15 minutes');
    expect(html).toContain('One step per press');
  });
  it('has no canvas, image or script of its own', () => {
    const { store } = memoryStore();
    const html = render(store);

    expect(html).not.toContain('<canvas');
    expect(html).not.toContain('manual-canvas');
    // The one link on the page is the radio station credit the real
    // RadioView names; the manual itself adds no navigation away.
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script');
  });

  it('does not number its sections', () => {
    const { store } = memoryStore();
    const html = render(store);

    expect(html).not.toContain('manual-index');
    expect(html).not.toContain('>01<');
    expect(html).not.toContain('>02<');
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
 * The shell marks the dashboard behind it `inert` (tested in the shell's own suite),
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

  it('makes the scroll region keyboard focusable and labeled, and focuses it first', () => {
    const { store } = memoryStore();
    const html = render(store);
    const scrollTag = /<div[^>]*class="manual-scroll"[^>]*>/.exec(html)?.[0] ?? '';

    expect(scrollTag).toContain('role="region"');
    expect(scrollTag).toContain('aria-label="Manual"');
    expect(scrollTag).toContain('tabindex="0"');

    const source = rawSources['./Manual.tsx'] ?? '';
    expect(source).toContain('scrollRef.current ?? dialogRef.current');
    expect(source).toContain('ref={scrollRef}');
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

/**
 * Contrast is measured, not guessed: the ratios below are computed from the
 * token values with WCAG relative luminance, the same way a browser computes
 * them. Every text pair the manual paints clears 4.5:1; control edges clear
 * 3:1 (WCAG 1.4.11).
 */
const rawSources = import.meta.glob('../**/*.{css,ts,tsx}', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const tokens = rawSources['../ui/tokens.css'] ?? '';

function tokenColour(name: string): string {
  const match = new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`).exec(tokens);
  if (!match) throw new Error(`the token file has no ${name}`);
  return match[1]!;
}

/** WCAG relative luminance. */
function luminance(hex: string): number {
  const channels = hex
    .replace('#', '')
    .match(/[0-9a-f]{2}/gi)!
    .map((pair) => parseInt(pair, 16) / 255)
    .map((value) =>
      value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4),
    );
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrast(one: string, other: string): number {
  const first = luminance(one);
  const second = luminance(other);
  const lighter = Math.max(first, second);
  const darker = Math.min(first, second);
  return (lighter + 0.05) / (darker + 0.05);
}

describe('contrast measured from the tokens', () => {
  it('clears 4.5:1 for every text pair the manual paints', () => {
    const pairs: ReadonlyArray<readonly [string, string]> = [
      ['--ui-ink', '--ui-ground'],
      ['--ui-muted', '--ui-ground'],
      ['--ui-ink', '--ui-panel'],
      ['--ui-muted', '--ui-panel'],
      ['--ui-ground', '--ui-action'],
    ];
    for (const [text, surface] of pairs) {
      const ratio = contrast(tokenColour(text), tokenColour(surface));
      expect(ratio, `${text} on ${surface}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('clears 3:1 for the control edges', () => {
    const edge = tokenColour('--ui-line-strong');
    for (const surface of ['--ui-ground', '--ui-panel']) {
      expect(contrast(edge, tokenColour(surface))).toBeGreaterThanOrEqual(3);
    }
  });
});

describe('the stylesheet keeps to the locked system', () => {
  const css = rawSources['./Manual.css'] ?? '';

  it('declares no colour of its own', () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });

  it('uses no tracked capitals and no literal font family', () => {
    expect(css).not.toMatch(/text-transform:\s*uppercase/);
    const families = css.match(/font-family:[^;]+;/g) ?? [];
    expect(families.length).toBeGreaterThan(0);
    for (const family of families) {
      expect(family, family).toMatch(/^font-family: ?var\(/);
    }
  });

  it('animates the walkthrough from native scroll position, never from a library or a timer', () => {
    expect(css).toContain('animation-timeline: view()');
    expect(css).toContain('@supports (animation-timeline: view())');
    expect(css).toContain('@keyframes manual-walk-in');
    expect(css).not.toContain('lenis');
    expect(css.toLowerCase()).not.toContain('lenis');
  });

  it('keeps the same walkthrough readable with reduced motion', () => {
    const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)', css.indexOf('.manual-walk-item')));
    expect(reduced).toContain('.manual-walk-item');
    expect(reduced).toContain('animation: none');
  });

  it('gives every control an instant focus ring and a reduced-motion fallback', () => {
    expect(css).toContain('.manual-skip:focus-visible');
    expect(css).toContain('.manual-go:focus-visible');
    expect(css).toContain('.manual-open:focus-visible');
    expect(css).toContain('prefers-reduced-motion: reduce');
  });

  it('gives the keyboard-scrollable region and the dialog a visible focus ring', () => {
    expect(css).toContain('.manual-scroll:focus-visible');
    expect(css).toContain('.manual:focus-visible');
    expect(css).not.toMatch(/\.manual:focus\s*\{[^}]*outline:\s*none/);
  });
});
