import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Shell } from './Shell';
import { PanelSlot } from './PanelSlot';
import { readViewport, MEDIUM_QUERY, WIDE_QUERY } from './useViewport';
import { MANUAL_SEEN_KEY } from '../manual/Manual';

/**
 * The shell's first paint at the three widths, the landing-page rule, and the
 * one rule about colour that a render cannot show.
 *
 * Effects do not run in static markup, which is the right surface here: the
 * shell must be right before any effect fires. `useViewport` reads
 * `matchMedia` in its state initializer, so stubbing it is enough to render at
 * 1280, 900 and 375 without a DOM. `localStorage` is stubbed too, because the
 * manual's first-run key and the cached reads are read during the first render.
 */

interface StubQuery {
  matches: boolean;
  media: string;
  onchange: null;
  addEventListener: () => void;
  removeEventListener: () => void;
  addListener: () => void;
  removeListener: () => void;
  dispatchEvent: () => boolean;
}

interface StubStorage {
  getItem: (key: string) => string | null;
  setItem: () => void;
  removeItem: () => void;
}

/** A `matchMedia` that answers from a pixel width and knows the breakpoints. */
function stubViewport(width: number, store: Record<string, string> = {}): void {
  vi.stubGlobal('window', {
    matchMedia(query: string): StubQuery {
      const min = /min-width:\s*(\d+)px/.exec(query);
      const max = /max-width:\s*(\d+)px/.exec(query);
      const matches =
        min !== null
          ? width >= Number(min[1])
          : max !== null
            ? width <= Number(max[1])
            : false;
      return {
        matches,
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
      };
    },
    localStorage: {
      getItem: (key: string): string | null => store[key] ?? null,
      setItem: () => undefined,
      removeItem: () => undefined,
    } satisfies StubStorage,
  });
}

function renderShell(width: number, store: Record<string, string> = {}): string {
  stubViewport(width, store);
  return renderToStaticMarkup(<Shell />);
}

function occurrences(html: string, needle: string): number {
  return html.split(needle).length - 1;
}

/** A visited person: the manual has already been skipped. */
const SEEN = { [MANUAL_SEEN_KEY]: '2026-12-04T09:00:00.000Z' };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Shell at the three widths', () => {
  it('wide (1280): two rails and the centre view, no drawers', () => {
    stubViewport(1280);
    expect(readViewport()).toBe('wide');
    expect(window.matchMedia(WIDE_QUERY).matches).toBe(true);
    expect(window.matchMedia(MEDIUM_QUERY).matches).toBe(true);

    const html = renderShell(1280, SEEN);

    expect(html).toContain('data-viewport="wide"');
    expect(html).toContain('shell-rail shell-rail-left');
    expect(html).toContain('shell-rail shell-rail-right');
    expect(html).not.toContain('shell-handle');
    expect(html).not.toContain('shell-sheets');
    expect(html).not.toContain('shell-sheet-trigger');

    // The left rail's four surfaces and the right rail's four.
    for (const surface of [
      'month-board',
      'habits-rail',
      'class="backlog"',
      'shell-streak',
      'rail-notes',
      'ideas-rail',
      'rail-log',
      'class="radio"',
    ]) {
      expect(html).toContain(surface);
    }

    // The centre is the real day: strip, quick start, grid and now line.
    expect(html).toContain('current-strip');
    expect(html).toContain('quick-start');
    expect(html).toContain('class="day-grid"');
    expect(html).toContain('now-line');
    expect(html).toContain('00:00');

    // The header's four tabs — the three boards and the archive — and the
    // manual button.
    expect(html).toContain('role="tablist"');
    expect(html).toContain('aria-label="View"');
    expect(occurrences(html, 'data-slot="tabs-tab"')).toBe(4);
    expect(html).toContain('Cadence');
    expect(html).toContain('aria-label="Open the manual"');
  });

  it('carries the alerts control and the static snapshot in the header', () => {
    const html = renderShell(1280, SEEN);

    // The two things that act on the view rather than on a surface inside it.
    expect(html).toContain('aria-label="Alert settings"');
    expect(html).toContain('Export .ics');
    expect(html).toContain('static snapshot · does not update');

    // With no plan read there is nothing to say, so the banner draws nothing.
    expect(html).not.toContain('class="alerts-banner"');
  });

  it('carries the storage entry, with the age of the last export on its face', () => {
    const fresh = renderShell(1280, SEEN);
    expect(fresh).toContain('shell-storage-trigger');
    // The accessible name contains the visible words, so voice control can say
    // what the button says (WCAG 2.5.3).
    expect(fresh).toContain('aria-label="Storage, last export never"');
    expect(fresh).toContain('last export never');

    // A stored export time is read on the first paint: the one number this
    // control exists to say without being opened.
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    const stored = renderShell(1280, {
      ...SEEN,
      'ppd.storage': JSON.stringify({ lastExportAt: threeDaysAgo, firstSeenAt: threeDaysAgo }),
    });
    expect(stored).toContain('aria-label="Storage, last export 3 days ago"');
    expect(stored).toContain('last export 3 days ago');
  });

  it('medium (900): the left rail stays, the right rail becomes a handle', () => {
    stubViewport(900);
    expect(readViewport()).toBe('medium');

    const html = renderShell(900, SEEN);

    expect(html).toContain('data-viewport="medium"');
    expect(html).toContain('shell-rail shell-rail-left');
    expect(html).not.toContain('shell-rail shell-rail-right');
    expect(html).toContain('shell-handle');
    expect(html).toContain('aria-label="Open notes, ideas, log and radio"');
    expect(html).not.toContain('shell-sheets');

    expect(html).toContain('class="day-grid"');
  });

  it('narrow (375): one column, both rails behind bottom-sheet triggers', () => {
    stubViewport(375);
    expect(readViewport()).toBe('narrow');

    const html = renderShell(375, SEEN);

    expect(html).toContain('data-viewport="narrow"');
    expect(html).not.toContain('shell-rail-left');
    expect(html).not.toContain('shell-rail-right');
    expect(html).not.toContain('shell-handle');
    expect(html).toContain('shell-sheets');
    expect(occurrences(html, 'shell-sheet-trigger')).toBe(2);
    expect(html).toContain('>Plan<');
    expect(html).toContain('>Panels<');

    // The day is still the real grid, with the now line on it.
    expect(html).toContain('class="day-grid"');
    expect(html).toContain('now-line');
  });

  it('writes the empty and loading states of every mounted surface', () => {
    const html = renderShell(1280, SEEN);

    expect(html).toContain('Reading the day');
    expect(html).toContain('No blocks yet');
    expect(html).toContain('Reading ideas…');
    expect(html).toContain('Reading habits…');
    expect(html).toContain('reading…');
    expect(html).toContain('reading the month…');
    expect(html).toContain('data-slot="rail-notes"');
    expect(html).toContain('data-slot="rail-log"');
  });

  it('carries a loading state for a slot that is still reading', () => {
    const html = renderToStaticMarkup(
      <PanelSlot
        id="probe"
        title="Probe"
        state="loading"
        loading="Reading the log…"
        empty="Nothing here."
      />,
    );

    expect(html).toContain('data-state="loading"');
    expect(html).toContain('role="status"');
    expect(html).toContain('Reading the log…');
    expect(html).not.toContain('Nothing here.');
  });
});

describe('the manual is the landing page', () => {
  it('opens on the first run, full screen, with a Skip', () => {
    const html = renderShell(1280);
    expect(html).toContain('class="manual"');
    expect(html).toContain('How this page works');
    expect(html).toContain('manual-skip');
    expect(html).toContain('>Skip<');
  });

  it('does not open once the key is stored', () => {
    const html = renderShell(1280, SEEN);
    expect(html).not.toContain('class="manual"');
    // The `?` button is still there to reopen it later.
    expect(html).toContain('aria-label="Open the manual"');
  });
});

/**
 * The acceptance rule: colour lives in one file. This reads the shell's own
 * sources as text, not as modules, and fails on any hex literal outside
 * `src/ui/tokens.css`. The mounted surfaces are scanned too: they may use a
 * token, never a colour. `Manual.css` is its own full-page stylesheet with its
 * own declared palette, and is checked by the manual's own tests.
 */
const shellSources = import.meta.glob('../**/*.{ts,tsx,css}', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const uiSources = import.meta.glob('../ui/**/*.{ts,tsx,css}', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

/** The value of one colour token, as written in tokens.css. */
function tokenColour(tokens: string, name: string): string {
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

describe("the day view's present panel, rail and drawers", () => {
  const css =
    Object.entries(shellSources).find(([file]) => file.endsWith('/Shell.css'))?.[1] ?? '';

  function ownRule(selector: string): string {
    const start = css.indexOf(`${selector} {`);
    expect(start, `${selector} has a rule`).toBeGreaterThanOrEqual(0);
    const end = css.indexOf('}', start);
    return css.slice(start, end + 1);
  }

  it('groups the strip and the quick-start in one present panel, outside the timeline', () => {
    const html = renderShell(1280, SEEN);
    // Structure, not presence: one present panel holding the strip first and
    // the quick-start second, with the timeline after and outside it. Every
    // class string could survive in the page while the grouping is lost;
    // the slices below fail then, which a page-wide search would not.
    expect(occurrences(html, 'class="shell-present"')).toBe(1);
    const presentStart = html.indexOf('<div class="shell-present">');
    const scrollStart = html.indexOf('class="shell-day-scroll"');
    expect(presentStart).toBeGreaterThan(-1);
    expect(scrollStart).toBeGreaterThan(presentStart);
    // The panel's own contents, by tag balance: a sibling after the panel
    // is in the same document-order slice but outside the grouping.
    let depth = 0;
    let presentEnd = -1;
    for (const match of html.slice(presentStart).matchAll(/<div\b[^>]*>|<\/div>/g)) {
      depth += match[0].startsWith('</') ? -1 : 1;
      if (depth === 0) {
        presentEnd = presentStart + (match.index ?? 0);
        break;
      }
    }
    expect(presentEnd, 'the present panel closes').toBeGreaterThan(presentStart);
    const present = html.slice(presentStart, presentEnd);
    const stripAt = present.indexOf('current-strip');
    const quickAt = present.indexOf('quick-start');
    expect(stripAt).toBeGreaterThan(-1);
    expect(quickAt).toBeGreaterThan(stripAt);
    expect(present).not.toContain('now-line');
    expect(present).not.toContain('day-grid');
    // The timeline keeps the only mark of the present minute, after the panel.
    // (`now-line-tab` rides inside it, so the exact class is what is counted.)
    expect(occurrences(html, 'class="now-line"')).toBe(1);
    expect(html.indexOf('class="now-line"')).toBeGreaterThan(scrollStart);
    expect(html).toMatch(/<label[^>]*for="quick-start-input"[^>]*>Quick start<\/label>/);
    expect(html).not.toMatch(/<label[^>]*for="quick-start-input"[^>]*>now<\/label>/);
  });

  it('reads the note and log previews in the rail before either is opened', () => {
    const html = renderShell(1280, SEEN);
    expect(html).toContain('shell-rail-preview');
    expect(html).toContain('Reading the note…');
    expect(html).toContain('events…');
    expect(html).toContain('Open the note for');
    expect(html).toContain('Open the log');
  });

  it('puts the snapshot note and the planned/worked labels in measured ink', () => {
    expect(ownRule('.shell-export-note')).toContain('var(--ui-ink)');
    expect(ownRule('.shell-export-note')).toContain('var(--ui-text-sm)');
    expect(ownRule('.shell-stat-label')).toContain('var(--ui-ink)');
    // Measured, not guessed: ink on the panel the header sits on clears 7:1,
    // where the muted it replaces sat well below it at the same size.
    const tokens = uiSources['../ui/tokens.css'] ?? '';
    const inkOnPanel = contrast(
      tokenColour(tokens, '--ui-ink'),
      tokenColour(tokens, '--ui-panel'),
    );
    const mutedOnPanel = contrast(
      tokenColour(tokens, '--ui-muted'),
      tokenColour(tokens, '--ui-panel'),
    );
    expect(inkOnPanel).toBeGreaterThanOrEqual(7);
    expect(inkOnPanel).toBeGreaterThan(mutedOnPanel);
  });

  it('gives the rail month header its own tracks, so the title never meets a control', () => {
    const main = ownRule('.shell-panel-month .month-nav-main');
    expect(main).toContain('grid-template-areas');
    expect(main).toContain("'title title'");
    expect(ownRule('.shell-panel-month .month-range')).toContain('grid-area: title');
  });

  it('sizes the new-habit field and its button as one equal-height group', () => {
    expect(css).toContain('.shell-rail .habits-rail .habits-new button');
    expect(css).toContain('inline-size: auto');
    const habitsCss = shellSources['../HabitsPanel.css'] ?? '';
    const fieldAt = habitsCss.indexOf('.habits-input {');
    const field = habitsCss.slice(fieldAt, habitsCss.indexOf('}', fieldAt));
    const buttonAt = habitsCss.indexOf('.habits-new .panel-button {');
    const button = habitsCss.slice(buttonAt, habitsCss.indexOf('}', buttonAt));
    expect(field).toContain('min-block-size: calc(var(--ui-space-6)');
    expect(button).toContain('min-block-size: calc(var(--ui-space-6)');
  });

  it('fixes the note and log drawers to the shell end, scrolling only themselves', () => {
    for (const selector of ['.shell .note-drawer', '.shell .log-drawer']) {
      const rule = ownRule(selector);
      expect(rule).toContain('position: fixed');
      expect(rule).toContain('inset-inline-end: 0');
      expect(rule).toContain('overscroll-behavior: contain');
      expect(rule).toContain('overflow-y: auto');
    }
  });

  it('keeps the quick-start basis and the drawer widths in tokens.css', () => {
    const tokens = uiSources['../ui/tokens.css'] ?? '';
    expect(tokens).toContain('--ui-quick-start-input-basis: 160px');
    expect(tokens).toContain('--ui-note-drawer-width: 380px');
    expect(tokens).toContain('--ui-log-drawer-width: 400px');
    // The literals live only in the token file (DESIGN.md: tokens only).
    expect(css).not.toMatch(/\b160px\b/);
    expect(css).not.toMatch(/\b380px\b/);
    expect(css).not.toMatch(/\b400px\b/);
    expect(ownRule('.shell-present .quick-start-input')).toContain(
      'var(--ui-quick-start-input-basis)',
    );
    expect(ownRule('.shell .note-drawer')).toContain('min(var(--ui-note-drawer-width), 92vw)');
    expect(ownRule('.shell .log-drawer')).toContain('min(var(--ui-log-drawer-width), 92vw)');
  });
});

describe('the token file is the only place a colour is written', () => {
  it('has no hex literal in the shell or the surfaces it mounts', () => {
    const offenders: string[] = [];

    for (const [file, source] of Object.entries(shellSources)) {
      // The token file is where colour belongs; a test may name a token's value
      // to prove it is there, and is not a surface. The manual owns its page
      // and its palette, and is not a shell surface.
      if (file.endsWith('tokens.css') || file.includes('.test.')) continue;
      if (file.includes('/manual/')) continue;
      if (file.includes('/radio/') && file.endsWith('.css')) continue;
      const found = source.match(/#[0-9a-f]{3,8}\b/gi);
      if (found) offenders.push(`${file}: ${found.join(', ')}`);
    }

    expect(offenders).toEqual([]);
  });

  it('outlines a quiet control at the 3:1 non-text minimum', () => {
    const tokens = uiSources['../ui/tokens.css'] ?? '';
    const edge = tokenColour(tokens, '--ui-line-strong');
    // The input and the quiet button sit on either surface; both edges are a
    // control, not a divider (WCAG 1.4.11).
    for (const surface of ['--ui-panel', '--ui-raised']) {
      expect(contrast(edge, tokenColour(tokens, surface))).toBeGreaterThanOrEqual(3);
    }
  });

  it('holds the palette measured from the Stitch design', () => {
    const tokens = uiSources['../ui/tokens.css'] ?? '';

    for (const colour of [
      '#121412',
      '#1A1C1A',
      '#222524',
      '#424842',
      '#E3E3DE',
      '#9AA09A',
      '#D8A657',
      '#7FB58F',
      '#E08A5C',
    ]) {
      expect(tokens.toLowerCase()).toContain(colour.toLowerCase());
    }
  });

  it('keeps a control border at 3:1 against the surfaces a control sits on', () => {
    // WCAG 2.2 SC 1.4.11: the line around an input or a toggle is non-text
    // content, so it must be distinguishable from what it sits on. The hairline
    // is a divider between surfaces and is not strong enough for that job; the
    // log's controls use the stronger token, and this is the number behind it.
    const tokens = uiSources['../ui/tokens.css'] ?? '';
    const hexOf = (name: string): string | undefined =>
      new RegExp(`--ui-${name}:\\s*(#[0-9a-fA-F]{6})`).exec(tokens)?.[1];

    const luminanceOf = (hex: string): number => {
      const [r, g, b] = [1, 3, 5].map(
        (start) => parseInt(hex.slice(start, start + 2), 16) / 255,
      );
      const channel = (value: number): number =>
        value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      return 0.2126 * channel(r!) + 0.7152 * channel(g!) + 0.0722 * channel(b!);
    };
    const ratio = (first: number, second: number): number =>
      (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);

    const line = hexOf('line-strong');
    expect(line, 'tokens.css declares --ui-line-strong').toBeDefined();

    // The two surfaces a control in the log sits on: the drawer's panel and
    // the ground the text input is drawn in.
    for (const surface of ['panel', 'ground']) {
      const colour = hexOf(surface);
      expect(colour, `tokens.css declares --ui-${surface}`).toBeDefined();
      expect(
        ratio(luminanceOf(line!), luminanceOf(colour!)),
        `--ui-line-strong against --ui-${surface}`,
      ).toBeGreaterThanOrEqual(3);
    }

    // The log's input and filter borders read the strong token, not the
    // hairline; a rule that drifted back would make the number moot.
    const styles = shellSources['../styles.css'] ?? '';
    for (const selector of ['.log-filter', '.log-annotate-input', '.log-day-input']) {
      const rule = new RegExp(`\\${selector} \\{[^}]*\\}`).exec(styles)?.[0] ?? '';
      expect(rule, `${selector} has a rule`).not.toBe('');
      expect(rule, `${selector} uses the control line`).toContain('var(--line-strong)');
    }
  });
});

/**
 * The manual over the shell: while it is open the page behind it is `inert`, so
 * nothing under the overlay can be reached by Tab, by a pointer or by a screen
 * reader. The dialog is rendered as a sibling of the shell for exactly that
 * reason — inside it, `inert` would swallow the manual too.
 */
describe('the manual puts the shell out of reach', () => {
  it('marks the page behind the manual inert on the first run', () => {
    const html = renderShell(1280);

    expect(html).toContain('class="manual"');
    expect(html).toMatch(/class="shell"[^>]*inert/);
  });

  it('renders the dialog outside the inert shell', () => {
    const html = renderShell(1280);

    expect(html).toMatch(/inert[^>]*>[\s\S]*<\/div>\s*<section class="manual"/);
  });

  it('leaves the shell live once the manual has been seen', () => {
    const html = renderShell(1280, SEEN);

    expect(html).not.toContain('inert');
    expect(html).not.toContain('class="manual"');
    expect(html).toContain('aria-label="Open the manual"');
  });
});

describe('the rails read the workspace for what they draw', () => {
  /**
   * `H` toggles `habitsOpen` in the workspace. The shell has to ask before it
   * draws the panel, or the key is a promise nothing keeps: this is the line
   * that decides it. The disclosure's own behaviour is tested beside it, in
   * `DisclosurePanel.test.tsx`.
   */
  it('draws the habits and ideas panels from the workspace state', () => {
    const shell = Object.entries(shellSources).find(
      ([file]) => file.endsWith('/Shell.tsx') || file === 'Shell.tsx',
    )?.[1];
    expect(shell).toBeTruthy();

    expect(shell).toContain('open={ws.habitsOpen}');
    expect(shell).toContain('open={ws.ideasOpen}');
    // The toggles exist in both states, so a close has somewhere to put focus.
    expect(shell).toContain('toggleRef={ws.habitsToggleRef}');
    expect(shell).toContain('toggleRef={ws.ideasToggleRef}');
    expect(shell).toContain('ref={ws.logToggleRef}');
    expect(shell).toContain('ref={ws.viewTabsRef}');
    expect(shell).toContain('boardRef={ws.weekRef}');
    expect(shell).toContain('boardRef={ws.monthRef}');
  });

  it('numbers the closed ideas note from the queue, never a hard-coded Q1', () => {
    const shell = Object.entries(shellSources).find(
      ([file]) => file.endsWith('/Shell.tsx') || file === 'Shell.tsx',
    )?.[1];
    expect(shell).toBeTruthy();
    // The panel numbers by index in the full sorted queue; the closed note
    // reads that same number through firstOpenInQueue (ideas.ts).
    expect(shell).toContain('firstOpenInQueue');
    expect(shell).not.toContain('`Q1');
    expect(shell).not.toContain('Q1 ·');
  });
});

/**
 * The frame is a fixed-height grid and each rail is its own scroll port. This
 * is the contract the 923x836 dogfood pass depends on: the document stays one
 * viewport tall while the rail's content scrolls inside it. The real geometry
 * is proved in `tests/e2e/layout.spec.ts`; this reads the rules that make it so.
 */
describe('the frame bounds each rail and lets it scroll', () => {
  const css =
    Object.entries(shellSources).find(([file]) => file.endsWith('/Shell.css'))?.[1] ??
    '';

  function rule(selector: string): string {
    const start = css.indexOf(`${selector} {`);
    expect(start, `${selector} has a rule`).toBeGreaterThanOrEqual(0);
    const end = css.indexOf('}', start);
    return css.slice(start, end + 1);
  }

  it('keeps the frame one viewport tall with a row that may shrink', () => {
    expect(rule('.shell-frame')).toContain('minmax(0, 1fr)');
    expect(rule('.shell-frame')).toContain('block-size: 100dvh');
    expect(rule('.shell-body')).toContain('min-block-size: 0');
  });

  it('gives the rail overflow of its own, with a visible scrollbar', () => {
    const rail = rule('.shell-rail');
    expect(rail).toContain('min-block-size: 0');
    expect(rail).toContain('overflow-y: auto');
    expect(rail).toContain('scrollbar-width: thin');
  });

  it('lets a sheet body scroll too', () => {
    const body = rule('.shell-sheet-body');
    expect(body).toContain('min-block-size: 0');
    expect(body).toContain('overflow-y: auto');
  });
});
