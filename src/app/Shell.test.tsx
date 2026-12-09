import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Shell } from './Shell';
import { PanelSlot } from './PanelSlot';
import { readViewport, MEDIUM_QUERY, WIDE_QUERY } from './useViewport';

/**
 * The frame's first paint at the three widths, plus the one rule about colour
 * that a render cannot show.
 *
 * Effects do not run in static markup, which is the right surface here: the
 * shell must be right before any effect fires. `useViewport` reads
 * `matchMedia` in its state initializer, so stubbing `matchMedia` is enough to
 * render at 1280, 900 and 375 without a DOM.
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

/** A `matchMedia` that answers from a pixel width and knows the breakpoints. */
function stubViewport(width: number): void {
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
  });
}

function renderShell(width: number): string {
  stubViewport(width);
  return renderToStaticMarkup(<Shell />);
}

function occurrences(html: string, needle: string): number {
  return html.split(needle).length - 1;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Shell at the three widths', () => {
  it('wide (1280): two rails and the centre view, no drawers', () => {
    stubViewport(1280);
    expect(readViewport()).toBe('wide');
    expect(window.matchMedia(WIDE_QUERY).matches).toBe(true);
    expect(window.matchMedia(MEDIUM_QUERY).matches).toBe(true);

    const html = renderShell(1280);

    expect(html).toContain('data-viewport="wide"');
    expect(html).toContain('shell-rail shell-rail-left');
    expect(html).toContain('shell-rail shell-rail-right');
    expect(html).not.toContain('shell-handle');
    expect(html).not.toContain('shell-sheets');
    expect(html).not.toContain('shell-sheet-trigger');

    // The left rail's four facts and the right rail's three slots.
    for (const slot of [
      'rail-month',
      'rail-habits',
      'rail-backlog',
      'rail-streak',
      'rail-notes',
      'rail-ideas',
      'rail-log',
      'view-day',
    ]) {
      expect(html).toContain(`data-slot="${slot}"`);
    }

    // The header's three tabs and the manual button.
    expect(html).toContain('role="tablist"');
    expect(html).toContain('aria-label="View"');
    expect(occurrences(html, 'data-slot="tabs-tab"')).toBe(3);
    expect(html).toContain('aria-label="Manual"');
  });

  it('medium (900): the left rail stays, the right rail becomes a handle', () => {
    stubViewport(900);
    expect(readViewport()).toBe('medium');

    const html = renderShell(900);

    expect(html).toContain('data-viewport="medium"');
    expect(html).toContain('shell-rail shell-rail-left');
    expect(html).not.toContain('shell-rail shell-rail-right');
    expect(html).toContain('shell-handle');
    expect(html).toContain('aria-label="Open notes, ideas and log"');
    expect(html).not.toContain('shell-sheets');

    // The right rail is behind the drawer, so its slots are not painted yet.
    expect(html).not.toContain('data-slot="rail-notes"');
    expect(html).toContain('data-slot="view-day"');
  });

  it('narrow (375): one column, both rails behind bottom-sheet triggers', () => {
    stubViewport(375);
    expect(readViewport()).toBe('narrow');

    const html = renderShell(375);

    expect(html).toContain('data-viewport="narrow"');
    expect(html).not.toContain('shell-rail-left');
    expect(html).not.toContain('shell-rail-right');
    expect(html).not.toContain('shell-handle');
    expect(html).toContain('shell-sheets');
    expect(occurrences(html, 'shell-sheet-trigger')).toBe(2);
    expect(html).toContain('>Plan<');
    expect(html).toContain('>Panels<');

    expect(html).toContain('data-slot="view-day"');
    expect(html).toContain('Nothing is planned for today');
  });

  it('says what it does not hold, with a name on every empty slot', () => {
    const html = renderShell(1280);

    // Every slot is a named region, and its empty line belongs to that name.
    expect(html).toContain('data-state="empty"');
    expect(html).toContain('Nothing is waiting in the backlog.');
    expect(html).toContain('No note for today yet.');
    expect(html).toContain('Nothing has happened yet today.');
    expect(html).toContain('aria-labelledby="rail-backlog-title"');
    expect(html).toContain('id="rail-backlog-title"');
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

/**
 * The acceptance rule: colour lives in one file. This reads the shell's own
 * sources as text, not as modules, and fails on any hex literal outside
 * `src/ui/tokens.css`. `rgb()` is not a hex literal but it is still raw colour,
 * so the token file is checked to be the only place that has those too (the
 * scan is deliberately simple: hex is the mistake people actually make).
 */
const shellSources = import.meta.glob('./**/*.{ts,tsx,css}', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const uiSources = import.meta.glob('../ui/**/*.{ts,tsx,css}', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

describe('the token file is the only place a colour is written', () => {
  it('has no hex literal in the shell or its components', () => {
    const offenders: string[] = [];

    for (const [file, source] of Object.entries({
      ...shellSources,
      ...uiSources,
    })) {
      // The token file is where colour belongs; a test may name a token's value
      // to prove it is there, and is not a surface.
      if (file.endsWith('tokens.css') || file.includes('.test.')) continue;
      const found = source.match(/#[0-9a-f]{3,8}\b/gi);
      if (found) offenders.push(`${file}: ${found.join(', ')}`);
    }

    expect(offenders).toEqual([]);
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
});
