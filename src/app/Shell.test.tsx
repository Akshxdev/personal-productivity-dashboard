import { renderToStaticMarkup } from 'react-dom/server';
import { Tabs } from '@ui-sdk/react/tabs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HeaderDate, NowJumpButton, Shell } from './Shell';
import { PanelSlot } from './PanelSlot';
import { readViewport, MEDIUM_QUERY, WIDE_QUERY } from './useViewport';
import { executeShellEscape } from './keyboard';
import { dayOf } from '../../service/day.mjs';

/**
 * The shell's first paint at the three widths, the landing-page rule, and the
 * one rule about colour that a render cannot show.
 *
 * Effects do not run in static markup, which is the right surface here: the
 * shell must be right before any effect fires. `useViewport` reads
 * `matchMedia` in its state initializer, so stubbing it is enough to render at
 * 1280, 900 and 375 without a DOM. `localStorage` is stubbed too, because the
 * cached reads are read during the first render.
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

/** An empty local store for first-paint reads. */
const SEEN: Record<string, string> = {};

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

    // The left rail is orientation and rhythm: progress, mini-calendar,
    // habits and the streak at the foot. The backlog moved to the right rail.
    const leftStart = html.indexOf('shell-rail shell-rail-left');
    const mainStart = html.search(/<main\b[^>]*\bshell-main\b/);
    const rightStart = html.indexOf('shell-rail shell-rail-right');
    expect(leftStart).toBeGreaterThan(-1);
    expect(mainStart).toBeGreaterThan(leftStart);
    expect(rightStart).toBeGreaterThan(mainStart);
    const leftRail = html.slice(leftStart, mainStart);
    const rightRail = html.slice(rightStart);

    for (const surface of [
      'shell-progress-card',
      'month-board',
      'habits-rail',
      'shell-streak',
    ]) {
      expect(leftRail).toContain(surface);
    }
    expect(leftRail).not.toContain('class="backlog"');
    expect(leftRail.indexOf('shell-progress-card')).toBeLessThan(
      leftRail.indexOf('month-board'),
    );
    expect(leftRail.indexOf('month-board')).toBeLessThan(leftRail.indexOf('habits-rail'));
    expect(leftRail.indexOf('habits-rail')).toBeLessThan(leftRail.indexOf('shell-streak'));

    // The right rail holds the Focus timer card above the scrollable backlog
    // list and pinned bottom dock (Activity log + Nightride FM radio).
    for (const surface of [
      'data-slot="focus-timer"',
      'class="focus-timer-card"',
      'current-strip',
      'class="backlog backlog-compact"',
      'shell-right-bottom',
      'shell-log-link',
      'class="radio"',
    ]) {
      expect(rightRail).toContain(surface);
    }
    expect(rightRail).not.toContain('ideas-rail');
    expect(rightRail).not.toContain('rail-notes-card');
    expect(rightRail).not.toContain('rail-ideas-card');
    expect(rightRail).not.toContain('rail-log');
    expect(rightRail).not.toContain('shell-rail-preview');
    expect(rightRail).not.toContain('month-board');
    // Order: Focus timer first, then Backlog, then pinned bottom dock (Activity log above radio).
    expect(rightRail.indexOf('data-slot="focus-timer"')).toBeLessThan(
      rightRail.indexOf('class="backlog backlog-compact"'),
    );
    expect(rightRail.indexOf('class="backlog backlog-compact"')).toBeLessThan(
      rightRail.indexOf('shell-right-bottom'),
    );
    expect(rightRail.indexOf('shell-log-link')).toBeLessThan(
      rightRail.indexOf('class="radio"'),
    );

    // The centre is the real day: timeline bar (day nav, Urgent & Schedule task), grid and now line.
    expect(html).toContain('shell-present shell-timeline-bar');
    expect(html).toContain('shell-urgent-btn');
    expect(html).toContain('class="day-grid"');
    expect(html).toContain('now-line');
    expect(html).toContain('00:00');

    // The header's three tabs — Day, Week and Cadence — with no visual keycap
    // glyphs, plus the timeline amber primary action, Urgent, and expanded header tools.
    expect(html).toContain('role="tablist"');
    expect(html).toContain('aria-label="View"');
    expect(occurrences(html, 'data-slot="tabs-tab"')).toBe(3);
    expect(html).toContain('>Day<');
    expect(html).toContain('>Week<');
    expect(html).toContain('>Cadence<');
    expect(html).not.toContain('>Month<');
    expect(html).not.toContain('shell-tab-key');
    expect(html).toContain('class="shell-add-block motion-press"');
    expect(html).toContain('aria-label="Schedule task"');
    expect(html).toContain('aria-label="Home"');
    expect(html).toContain('>Home<');
    expect(html).toContain('href="/?landing=1"');
    expect(html).toContain('aria-label="Sync, off"');
    expect(html).toContain('href="/sync"');
    expect(html).toContain('aria-label="Guide"');
    expect(html).toContain('href="/manual"');
    expect(html).not.toContain('aria-label="Open the manual"');
  });

  it('places Home right of the date on the left, and Sync between AI Agent and Alerts on the right', () => {
    const html = renderShell(1280, SEEN);

    expect(html).toContain('aria-label="Home"');
    expect(html).toContain('aria-label="Connect AI Agent"');
    expect(html).toContain('aria-label="Sync, off"');
    expect(html).toContain('aria-label="Alerts settings"');
    expect(html).toContain('>Home<');
    expect(html).toContain('>AI Agent<');
    expect(html).toContain('>Sync<');
    expect(html).toContain('>Alerts<');
    expect(html).toContain('>Guide<');
    expect(html).toContain('>Storage<');

    // Home sits inside the left date block, right after the viewed date.
    const dateStart = html.indexOf('shell-head-date');
    const tabsStart = html.indexOf('role="tablist"');
    const homeAt = html.indexOf('aria-label="Home"');
    expect(homeAt).toBeGreaterThan(dateStart);
    expect(homeAt).toBeLessThan(tabsStart);

    // Sync sits between AI Agent and Alerts in the top-right header controls.
    expect(html.indexOf('aria-label="Connect AI Agent"')).toBeLessThan(
      html.indexOf('aria-label="Sync, off"'),
    );
    expect(html.indexOf('aria-label="Sync, off"')).toBeLessThan(
      html.indexOf('aria-label="Alerts settings"'),
    );

    // The calendar snapshot moved into Storage, so the header no longer
    // carries a second export button.
    expect(html).not.toContain('>Export .ics<');
    expect(html).not.toContain('shell-more-trigger');
    expect(html).not.toContain('shell-export-note');

    // With no plan read there is nothing to say, so the banner draws nothing.
    expect(html).not.toContain('class="alerts-banner"');
  });

  it('carries the single-line storage entry, with the age of the last export in its name', () => {
    const fresh = renderShell(1280, SEEN);
    expect(fresh).toContain('shell-storage-trigger');
    // The accessible name contains the visible words, so voice control can say
    // what the button says (WCAG 2.5.3).
    expect(fresh).toContain('aria-label="Storage, last export never"');
    expect(fresh).toContain('title="Storage, last export never"');
    expect(fresh).not.toContain('shell-tool-note');

    // A stored export time is read on the first paint: the one number this
    // control exists to say without being opened.
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    const stored = renderShell(1280, {
      ...SEEN,
      'ppd.storage': JSON.stringify({ lastExportAt: threeDaysAgo, firstSeenAt: threeDaysAgo }),
    });
    expect(stored).toContain('aria-label="Storage, last export 3 days ago"');
  });

  it('medium (900): the left rail stays, the right rail becomes a handle', () => {
    stubViewport(900);
    expect(readViewport()).toBe('medium');

    const html = renderShell(900, SEEN);

    expect(html).toContain('data-viewport="medium"');
    expect(html).toContain('shell-rail shell-rail-left');
    expect(html).not.toContain('shell-rail shell-rail-right');
    expect(html).toContain('shell-handle');
    expect(html).toContain('aria-label="Backlog · Log · Radio"');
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
    expect(html).toContain('Reading habits…');
    expect(html).toContain('reading…');
    expect(html).toContain('reading the month…');
    expect(html).toContain('shell-progress-card');
    expect(html).toContain('worked / planned');
    expect(html).toContain('shell-day-nav');
    expect(html).toContain('aria-label="Activity log"');
  });

  it('keeps every labeled control accessible name containing its visible text (WCAG 2.5.3)', () => {
    const check = (html: string, label: string) => {
      const re = /<(button|a)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
      const mismatches: string[] = [];
      let match: RegExpExecArray | null;
      while ((match = re.exec(html)) !== null) {
        const attrs = match[2] ?? '';
        const aria = /aria-label="([^"]+)"/.exec(attrs)?.[1];
        if (!aria) continue;
        // Strip icons/hidden elements and kbd shortcut hints, then normalize whitespace.
        const inner = (match[3] ?? '')
          .replace(/<(svg|kbd)\b[\s\S]*?<\/\1>/gi, ' ')
          .replace(/<[^>]+>/g, ' ')
          .replace(/&amp;/g, '&')
          .replace(/&#x27;/g, "'")
          .replace(/[^\p{L}\p{N}]+/gu, ' ')
          .trim()
          .toLowerCase();
        if (!inner) continue;
        const name = aria
          .replace(/&amp;/g, '&')
          .replace(/&#x27;/g, "'")
          .replace(/[^\p{L}\p{N}]+/gu, ' ')
          .trim()
          .toLowerCase();
        if (!name.includes(inner)) {
          mismatches.push(`${label}: visible="${inner}" aria-label="${aria}"`);
        }
      }
      expect(mismatches).toEqual([]);
    };

    check(renderShell(1280, SEEN), 'wide');
    check(renderShell(900, SEEN), 'medium');
    check(renderShell(375, SEEN), 'narrow');
    check(renderToStaticMarkup(<NowJumpButton onJump={() => undefined} />), 'now-jump');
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

describe('the header links to the standalone routes', () => {
  it('carries a Home link (BrandMark + text) to landing, Sync to /sync, and Guide to manual', () => {
    const html = renderShell(1280);
    expect(html).toContain('class="shell-tool shell-home-trigger motion-press"');
    expect(html).toContain('aria-label="Home"');
    expect(html).toContain('title="Home"');
    expect(html).toContain('href="/?landing=1"');
    expect(html).toContain('data-brand="ppboard"');
    expect(html).toContain('<span class="shell-home-label">Home</span>');
    expect(html).toContain('class="shell-tool shell-sync-trigger motion-press"');
    expect(html).toContain('href="/sync"');
    expect(html).toContain('data-icon="sync"');
    expect(html).toContain('class="shell-tool shell-guide-trigger motion-press"');
    expect(html).toContain('aria-label="Guide"');
    expect(html).toContain('href="/manual"');
  });

  it('never embeds the full-screen manual modal in the dashboard shell', () => {
    const html = renderShell(1280);
    expect(html).not.toContain('class="manual"');
    expect(html).not.toContain('Your day, on one timeline.');
    expect(html).not.toMatch(/class="shell"[^>]*inert/);
    expect(html).not.toContain('inert=""');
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

  it('keeps day nav, Urgent, and Schedule task in the timeline bar and places Focus timer in the right rail', () => {
    const html = renderShell(1280, SEEN);
    expect(occurrences(html, 'data-slot="focus-timer"')).toBe(1);
    const presentStart = html.indexOf('class="shell-present shell-timeline-bar"');
    const scrollStart = html.indexOf('class="shell-day-scroll"');
    expect(presentStart).toBeGreaterThan(-1);
    expect(scrollStart).toBeGreaterThan(-1);
    expect(presentStart).toBeLessThan(scrollStart);
    const present = html.slice(presentStart, scrollStart);
    const navAt = present.indexOf('shell-day-nav');
    const actionsAt = present.indexOf('shell-timeline-actions');
    expect(navAt).toBeGreaterThan(-1);
    expect(actionsAt).toBeGreaterThan(navAt);
    expect(present).toContain('shell-urgent-btn');
    expect(present).toContain('shell-add-block');
    expect(present).not.toContain('current-strip');
    expect(present).not.toContain('now-line');
    expect(present).not.toContain('day-grid');
    // The timeline keeps the only mark of the present minute inside the day scroll.
    expect(occurrences(html, 'class="now-line"')).toBe(1);
    expect(html.indexOf('class="now-line"')).toBeGreaterThan(scrollStart);
  });

  it('keeps Activity log one click away in the right rail and keeps day-nav controls in the timeline bar', () => {
    const html = renderShell(1280, SEEN);
    expect(html).not.toContain('shell-rail-preview');
    expect(html).not.toContain('Reading the note…');
    expect(html).not.toContain('rail-notes-card');
    expect(html).not.toContain('rail-ideas-card');
    expect(html).toContain('shell-day-nav');
    expect(html).toContain('shell-right-bottom');
    expect(html).toContain('class="shell-log-link motion-press"');
    expect(html).toContain('Activity log');
    const storagePanel = Object.entries(shellSources).find(
      ([file]) => file.endsWith('/StoragePanel.tsx') || file === 'StoragePanel.tsx',
    )?.[1];
    expect(storagePanel).toContain('Export calendar (.ics)');
    expect(html).toContain('aria-label="Activity log"');
    expect(html).toContain('aria-keyshortcuts="l"');
  });

  it('provides accessible h1 and h2 headings inside main on Day view', () => {
    const html = renderShell(1280, SEEN);
    const mainStart = html.search(/<main\b[^>]*\bshell-main\b/);
    expect(mainStart).toBeGreaterThan(-1);
    const mainHtml = html.slice(mainStart);
    expect(mainHtml).toMatch(/<h1\b[^>]*>Day — /);
    expect(mainHtml).toMatch(/<h2\b[^>]*>Day schedule<\/h2>/);
  });

  it('puts the progress summary labels in measured ink and removes header subcaption bloat', () => {
    expect(css).not.toContain('.shell-export-note');
    expect(ownRule('.shell-progress-caption')).toContain('var(--ui-ink)');
    // Measured, not guessed: ink on the rail plane the summary sits on clears
    // 7:1, where the muted it replaces sat well below it at the same size.
    const tokens = uiSources['../ui/tokens.css'] ?? '';
    const inkOnRail = contrast(
      tokenColour(tokens, '--ui-ink'),
      tokenColour(tokens, '--ui-rail'),
    );
    const mutedOnRail = contrast(
      tokenColour(tokens, '--ui-muted'),
      tokenColour(tokens, '--ui-rail'),
    );
    expect(inkOnRail).toBeGreaterThanOrEqual(7);
    expect(inkOnRail).toBeGreaterThan(mutedOnRail);
  });

  it('frames the rails on the rail plane and pins the streak and utility bar to the bottom', () => {
    expect(ownRule('.shell-rail')).toContain('background: var(--ui-rail)');
    expect(ownRule('.shell-rail-left')).toContain(
      'border-inline-end: 1px solid var(--ui-hairline)',
    );
    expect(ownRule('.shell-rail-right')).toContain(
      'border-inline-start: 1px solid var(--ui-hairline)',
    );
    expect(ownRule('.shell-rail .shell-streak')).toContain('margin-block-start: auto');
    expect(ownRule('.shell-right-bottom')).toContain('margin-block-start: auto');
    const tokens = uiSources['../ui/tokens.css'] ?? '';
    expect(tokens).toContain('--ui-rail-left: 268px');
    expect(tokens).toContain('--ui-rail-right: 308px');
  });

  it('draws the progress summary with amber accent fill on a raised track', () => {
    const html = renderShell(1280, SEEN);
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('class="shell-progress-track"');
    expect(html).toContain('class="shell-progress-fill"');
    expect(html).toContain('style="transform:scaleX(0)"');
    const track = ownRule('.shell-progress-track');
    const fill = ownRule('.shell-progress-fill');
    expect(track).toContain('background: var(--ui-raised)');
    expect(fill).toContain('background: var(--ui-accent)');
    expect(fill).toContain('transform-origin: left center');
    expect(fill).not.toMatch(/transition:[^;]*\bwidth\b/);
    expect(ownRule('.shell-progress-pct')).toContain('color: var(--ui-accent)');
  });

  it('styles the Schedule task primary action with warm Stitch amber and press motion', () => {
    expect(css).toMatch(/\.shell-add-block \{[^}]*background: var\(--ui-accent\)/);
    expect(css).toMatch(/\.shell-add-block \{[^}]*color: var\(--ui-on-accent\)/);
    const html = renderShell(1280, SEEN);
    expect(html).toContain('class="shell-add-block motion-press"');
  });

  it('gives the month header one grid at every width, so the title never meets a control', () => {
    // The one layout lives in styles.css and the rail inherits it: the title
    // owns the first line, Previous/Next the second in their own tracks,
    // and This month is grouped on the line below — never absolutely
    // positioned over either, never squeezed onto the title's line.
    const styles = shellSources['../styles.css'] ?? '';
    const ruleIn = (source: string, selector: string): string => {
      const start = source.indexOf(selector);
      expect(start, selector + ' has a rule').toBeGreaterThanOrEqual(0);
      const open = source.indexOf('{', start);
      const end = source.indexOf('}', open);
      return source.slice(start, end + 1);
    };
    const nav = ruleIn(styles, '.month-nav {');
    expect(nav).toContain('grid-template-areas:');
    expect(nav).toContain("'main' 'actions'");
    const main = ruleIn(styles, '.month-nav-main {');
    expect(main).toContain('display: grid');
    expect(main).toContain("'title title title'");
    expect(main).toContain("'prev . next'");
    expect(ruleIn(styles, '.month-range {')).toContain('grid-area: title');
    expect(ruleIn(styles, '.month-nav-main .panel-button:first-child')).toContain(
      'grid-area: prev',
    );
    expect(ruleIn(styles, '.month-nav-main .panel-button:last-child')).toContain(
      'grid-area: next',
    );
    // This month keeps its words on one line and cannot shrink-wrap.
    const link = ruleIn(styles, '.month-nav-actions .panel-link');
    expect(link).toContain('white-space: nowrap');
    // No shared absolute positioning anywhere in the header.
    for (const selector of [
      '.month-nav {',
      '.month-nav-main {',
      '.month-range {',
      '.month-nav-actions {',
    ]) {
      expect(ruleIn(styles, selector)).not.toMatch(/position:\s*(absolute|fixed)/);
    }
    // The rail only compacts that grid; it does not redefine its tracks,
    // and its actions row cannot wrap This month onto a second line.
    expect(ownRule('.shell-panel-month .month-nav-main')).not.toContain(
      'grid-template-areas',
    );
    expect(ownRule('.shell-panel-month .month-nav-actions')).toContain('flex-wrap: nowrap');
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
    const basisRule =
      '.shell-present .quick-start-input,\n.shell-timeline-bar .quick-start-input';
    const basisStart = css.indexOf(basisRule);
    expect(basisStart, 'quick-start-input has a rule').toBeGreaterThanOrEqual(0);
    const basisBody = css.slice(basisStart, css.indexOf('}', basisStart) + 1);
    expect(basisBody).toContain('var(--ui-quick-start-input-basis)');
    expect(ownRule('.shell .note-drawer')).toContain('min(var(--ui-note-drawer-width), 92vw)');
    expect(ownRule('.shell .log-drawer')).toContain('min(var(--ui-log-drawer-width), 92vw)');
  });
});

describe('the token file is the only place a colour is written', () => {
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
      '#0D0F0D',
      '#121412',
      '#1A1C1A',
      '#222524',
      '#E3E3DE',
      '#C2C8BF',
      '#9AA09A',
      '#878D87',
      '#6B736B',
      '#E09F3E',
      '#2B2212',
      '#1A1405',
      '#ACCFAE',
      '#78997A',
      '#18371F',
      '#D9534F',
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

  it('reads the day view microtext in ink, measured against its real background', () => {
    // Every small text the screenshot review named: the mini-calendar
    // weekday heads, the habits legend and its status lines, and the hour
    // labels. Each is measured against the surface it actually sits on —
    // raised for the rail panels, ground for the day grid and the full
    // month — and must clear 4.5:1 as text. None may drift back to muted.
    const tokens = uiSources['../ui/tokens.css'] ?? '';
    const styles = shellSources['../styles.css'] ?? '';
    const habits = shellSources['../HabitsPanel.css'] ?? '';
    const shellCss =
      Object.entries(shellSources).find(([file]) => file.endsWith('/Shell.css'))?.[1] ?? '';
    const alias: Record<string, string> = {
      ink: '--ui-ink',
      muted: '--ui-muted',
      ground: '--ui-ground',
      panel: '--ui-panel',
      raised: '--ui-raised',
      'line-strong': '--ui-line-strong',
      'planned-bar': '--ui-planned',
      accent: '--ui-accent',
      warning: '--ui-warn',
      sage: '--ui-action',
    };
    const ruleBody = (source: string, selector: string): string => {
      // Prefer the selector's own rule over a later compound use of it.
      const exact = source.indexOf('\n' + selector + ' {');
      const start = exact >= 0 ? exact : source.indexOf(selector);
      expect(start, selector + ' has a rule').toBeGreaterThanOrEqual(0);
      const open = source.indexOf('{', start);
      const end = source.indexOf('}', open);
      return source.slice(open, end + 1);
    };
    const varOf = (body: string, property: string): string => {
      const match = new RegExp(property + ':\\s*var\\((--[a-z-]+)\\)').exec(body);
      expect(match, body + ' declares ' + property + ': var(--…)').not.toBeNull();
      return (match as RegExpExecArray)[1] as string;
    };
    const colourOf = (varName: string): string => {
      const tokenName = varName.startsWith('--ui-') ? varName : (alias[varName.slice(2)] ?? varName);
      return tokenColour(tokens, tokenName);
    };
    const ink = tokenColour(tokens, '--ui-ink');

    const textCases: Array<[string, string, string]> = [
      // [selector, source key, background token it sits on]
      ['.hour-label', styles, '--ui-ground'],
      ['.month-weekday-head', styles, '--ui-raised'],
      ['.month-weekday-head', styles, '--ui-ground'],
      ['.month-legend', styles, '--ui-ground'],
      ['.panel-mark', styles, '--ui-raised'],
      ['.panel-mark', styles, '--ui-panel'],
      ['.panel-mark', styles, '--ui-ground'],
      ['.habits-legend', habits, '--ui-raised'],
      ['.habits-save', habits, '--ui-raised'],
      ['.habits-best', habits, '--ui-raised'],
      ['.habits-streak-unit', habits, '--ui-raised'],
      ['.habits-off-note', habits, '--ui-raised'],
      ['.habits-empty', habits, '--ui-raised'],
      ['.habits-day-head', habits, '--ui-raised'],
      [".habits-day-head[data-verdict='off']", habits, '--ui-raised'],
      ['.shell-streak-unit', shellCss, '--ui-raised'],
    ];
    for (const [selector, source, background] of textCases) {
      const body = ruleBody(source, selector);
      // styles.css reads the alias, the ui-token sheets read the token itself.
      expect(body, selector + ' uses ink').toContain(
        source === styles ? 'var(--ink)' : 'var(--ui-ink)',
      );
      const foreground = colourOf(varOf(body, 'color'));
      expect(foreground, selector + ' resolves to the ink token').toBe(ink);
      expect(
        contrast(foreground, tokenColour(tokens, background)),
        selector + ' on ' + background,
      ).toBeGreaterThanOrEqual(4.5);
    }

    // An off day head used to dim its weekday and day number with opacity,
    // which measured 3.3:1 on raised. The dimming rule must stay gone.
    expect(habits).not.toContain(".habits-day-head[data-verdict='off'] .habits-weekday");
    expect(ruleBody(habits, ".habits-day-head[data-verdict='off']")).not.toContain('opacity:');
  });

  it('keeps the legend and bar marks at the 3:1 non-text minimum, undimmed', () => {
    const tokens = uiSources['../ui/tokens.css'] ?? '';
    const styles = shellSources['../styles.css'] ?? '';
    const habits = shellSources['../HabitsPanel.css'] ?? '';
    const ruleBody = (source: string, selector: string): string => {
      const start = source.indexOf(selector);
      expect(start, selector + ' has a rule').toBeGreaterThanOrEqual(0);
      const open = source.indexOf('{', start);
      const end = source.indexOf('}', open);
      return source.slice(open, end + 1);
    };
    const surface = (name: string): string => tokenColour(tokens, name);

    // Planned marks: token fill, no opacity dimming, on every cell ground.
    const plannedKey = ruleBody(styles, ".month-key[data-kind='planned']");
    expect(plannedKey).not.toContain('opacity');
    const plannedBar = ruleBody(styles, '.month-bar-planned > span');
    expect(plannedBar).not.toContain('opacity');
    for (const background of ['--ui-ground', '--ui-panel', '--ui-raised']) {
      expect(
        contrast(surface('--ui-planned'), surface(background)),
        'planned mark on ' + background,
      ).toBeGreaterThanOrEqual(3);
      // The planned legend key is a hollow border in the planned colour,
      // checked at 3:1 above; sealed has no legend key at all, because
      // sealed draws no glyph — it only mutes.
    }
    expect(styles).not.toContain(".month-key[data-kind='sealed']");
    expect(ruleBody(styles, ".month-key[data-kind='planned']")).toContain(
      'border: 1px solid var(--planned-bar)',
    );
    expect(ruleBody(styles, '.month-key {')).toContain('var(--line-strong)');

    // Habits legend keys on the raised panel they sit on.
    expect(ruleBody(habits, '.habits-key {')).toContain('var(--ui-muted)');
    for (const mark of ['--ui-muted', '--ui-action', '--ui-warn']) {
      expect(contrast(surface(mark), surface('--ui-raised')), mark + ' key on raised').toBeGreaterThanOrEqual(3);
    }
  });

  it('styles Urgent and live text labels with AA foreground contrast against every surface and live-soft wash', () => {
    const tokens = uiSources['../ui/tokens.css'] ?? '';
    const shellCss =
      Object.entries(shellSources).find(([file]) => file.endsWith('/Shell.css'))?.[1] ?? '';
    const stylesCss = shellSources['../styles.css'] ?? '';
    const parseHex = (hex: string): [number, number, number] => [
      parseInt(hex.slice(1, 3), 16),
      parseInt(hex.slice(3, 5), 16),
      parseInt(hex.slice(5, 7), 16),
    ];
    const toHex = ([r, g, b]: [number, number, number]): string =>
      `#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
    const blend = (fgHex: string, bgHex: string, alpha: number): string => {
      const f = parseHex(fgHex);
      const b = parseHex(bgHex);
      return toHex([
        f[0] * alpha + b[0] * (1 - alpha),
        f[1] * alpha + b[1] * (1 - alpha),
        f[2] * alpha + b[2] * (1 - alpha),
      ]);
    };

    const liveInk = tokenColour(tokens, '--ui-live-ink');
    const live = tokenColour(tokens, '--ui-live');
    for (const surface of ['--ui-rail', '--ui-ground', '--ui-panel', '--ui-raised']) {
      expect(
        contrast(liveInk, tokenColour(tokens, surface)),
        `--ui-live-ink on ${surface}`,
      ).toBeGreaterThanOrEqual(4.5);
    }
    for (const base of ['--ui-panel', '--ui-raised']) {
      const composited = blend(live, tokenColour(tokens, base), 0.14);
      expect(
        contrast(liveInk, composited),
        `--ui-live-ink on --ui-live-soft over ${base}`,
      ).toBeGreaterThanOrEqual(4.5);
    }

    const rules: Array<[string, string]> = [
      ['.shell-urgent-btn {', shellCss],
      ['.shell-off-error {', shellCss],
      [".shell-focus-timer .current-strip[data-state='current'] .strip-state {", shellCss],
      ['.shell-focus-timer .strip-urgent-badge {', shellCss],
      [".backlog-detail-cause[data-cause='interrupted'] {", shellCss],
      ['.block-urgent-badge {', stylesCss],
      [".week-block-flag[data-urgent='true'] {", stylesCss],
    ];
    for (const [selector, source] of rules) {
      const start = source.indexOf(selector);
      expect(start, `${selector} has a rule`).toBeGreaterThanOrEqual(0);
      const rule = source.slice(start, source.indexOf('}', start) + 1);
      expect(rule, `${selector} uses --ui-live-ink`).toContain('color: var(--ui-live-ink)');
    }
  });

  it('never shrinks a rail panel below its content, so the streak row cannot clip', () => {
    const shellCss =
      Object.entries(shellSources).find(([file]) => file.endsWith('/Shell.css'))?.[1] ?? '';
    const start = shellCss.indexOf('.shell-rail > *,\n.shell-sheet-body > *');
    expect(start, 'rail children have a rule').toBeGreaterThanOrEqual(0);
    const open = shellCss.indexOf('{', start);
    const railRule = shellCss.slice(start, shellCss.indexOf('}', open) + 1);
    expect(railRule).toContain('flex: 0 0 auto');
  });
});

/**
 * The manual is a standalone route now, not an overlay. The shell source must
 * not import or render the embedded modal or its first-run key, while the
 * header keeps the two plain links.
 */
describe('the shell keeps the manual out of the dashboard bundle', () => {
  it('does not import or render the manual modal in Shell.tsx', () => {
    const shell =
      Object.entries(shellSources).find(
        ([file]) => file.endsWith('/Shell.tsx') || file === 'Shell.tsx',
      )?.[1] ?? '';
    expect(shell).not.toContain("from '../manual/Manual'");
    expect(shell).not.toContain('<Manual');
    expect(shell).not.toContain('ManualButton');
    expect(shell).not.toContain('hasSeenManual');
    expect(shell).not.toContain('manualOpen');
    expect(shell).toContain('shell-home-trigger');
    expect(shell).toContain('shell-guide-trigger');
  });
});

/**
 * The Note and Log drawers sit after the frame so the frame itself can go
 * inert while either is open: keyboard and assistive technology stay inside
 * the open drawer without the drawers being swallowed by their own frame's
 * `inert`. The workspace opens them on demand, so the wiring is asserted from
 * the shell source and the SDK's forwarding of `inert` from a render.
 */
describe('the note and log drawers put the shell frame out of reach', () => {
  it('marks the frame inert while the note or log drawer is open', () => {
    const shell =
      Object.entries(shellSources).find(
        ([file]) => file.endsWith('/Shell.tsx') || file === 'Shell.tsx',
      )?.[1] ?? '';
    expect(shell).toContain('inert={ws.noteDay || ws.logOpen ? true : undefined}');
  });

  it('renders both drawers outside the inert frame', () => {
    const shell =
      Object.entries(shellSources).find(
        ([file]) => file.endsWith('/Shell.tsx') || file === 'Shell.tsx',
      )?.[1] ?? '';
    const frameStart = shell.indexOf('<Tabs');
    const frameEnd = shell.indexOf('</Tabs>');
    expect(frameStart).toBeGreaterThanOrEqual(0);
    expect(frameEnd, 'the frame closes').toBeGreaterThan(frameStart);
    expect(shell.indexOf('<NoteDrawer')).toBeGreaterThan(frameEnd);
    expect(shell.indexOf('<LogDrawer')).toBeGreaterThan(frameEnd);
  });

  it('forwards inert through the Tabs root that carries the frame class', () => {
    const html = renderToStaticMarkup(
      <Tabs className="shell-frame" inert={true}>
        <div>frame</div>
      </Tabs>,
    );
    expect(html).toMatch(/<div[^>]*class="shell-frame"[^>]*\binert=""/);
  });
});

describe('the rails read the workspace for what they draw', () => {
  /**
   * `H` toggles `habitsOpen` in the workspace. The shell has to ask before it
   * draws the panel, or the key is a promise nothing keeps: this is the line
   * that decides it. The disclosure's own behaviour is tested beside it, in
   * `DisclosurePanel.test.tsx`.
   */
  it('draws the habits panel and wires the rail controls from workspace state', () => {
    const shell = Object.entries(shellSources).find(
      ([file]) => file.endsWith('/Shell.tsx') || file === 'Shell.tsx',
    )?.[1];
    expect(shell).toBeTruthy();

    expect(shell).toContain('open={ws.habitsOpen}');
    expect(shell).not.toContain('open={ws.ideasOpen}');
    // The toggles exist in both states, so a close has somewhere to put focus.
    expect(shell).toContain('toggleRef={ws.habitsToggleRef}');
    expect(shell).toContain('ref={ws.logToggleRef}');
    expect(shell).toContain('ref={ws.viewTabsRef}');
    expect(shell).toContain('boardRef={ws.weekRef}');
    expect(shell).not.toContain('boardRef={ws.monthRef}');
    expect(shell).toContain('createSignal={ws.addBlockSignal}');
    expect(shell).toContain('onConsumeCreateSignal={ws.consumeAddBlockSignal}');
    expect(shell).toContain('onClick={ws.requestAddBlock}');
  });

  it('wires the rail month board to the workspace month navigation', () => {
    const shell =
      Object.entries(shellSources).find(
        ([file]) => file.endsWith('/Shell.tsx') || file === 'Shell.tsx',
      )?.[1] ?? '';
    // The rail board owns the workspace press handlers: the anchor arithmetic
    // lives in one place, so the board cannot drift into feeding a day-key
    // anchor to a month-key shifter again.
    expect(shell.match(/onPrevMonth=\{ws\.prevMonth\}/g)).toHaveLength(1);
    expect(shell.match(/onNextMonth=\{ws\.nextMonth\}/g)).toHaveLength(1);
    expect(shell.match(/onThisMonth=\{ws\.thisMonth\}/g)).toHaveLength(1);
    expect(shell).not.toContain('shiftMonth(');
  });

  it('removes the redundant Month tab and keeps right-rail previews bounded', () => {
    const shell = Object.entries(shellSources).find(
      ([file]) => file.endsWith('/Shell.tsx') || file === 'Shell.tsx',
    )?.[1];
    expect(shell).toBeTruthy();
    expect(shell).not.toContain("value: 'month'");
    expect(shell).not.toContain('<TabsPanel className="shell-view" value="month">');
    expect(shell).not.toContain('NoteRailPreview');
    expect(shell).not.toContain('LogRailPreview');
    expect(shell).not.toContain('<IdeasPanel');
    expect(shell).not.toContain('RailNotesCard');
    expect(shell).not.toContain('RailIdeasCard');
    expect(shell).not.toContain('rail-log');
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

  it('lets a sheet body scroll with a hidden native scrollbar and a custom rail', () => {
    const body = rule('.shell-sheet-body');
    expect(body).toContain('flex: 1 1 auto');
    expect(body).toContain('min-block-size: 0');
    expect(body).toContain('padding-inline-end: 0');
    expect(body).toContain('overflow-y: auto');
    expect(body).toContain('scrollbar-width: none');
    expect(body).toContain('-ms-overflow-style: none');
    expect(css).toContain('.shell-sheet-body::-webkit-scrollbar');
    expect(css).toContain('display: none;');

    const wrap = rule('.shell-sheet-body-wrap');
    expect(wrap).toContain('position: relative');
    expect(wrap).toContain('display: flex');
    expect(wrap).toContain('flex-direction: column');
    expect(wrap).toContain('flex: 1 1 auto');
    expect(wrap).toContain('min-block-size: 0');
    expect(wrap).toContain('min-inline-size: 0');

    const rail = rule('.shell-sheet-scroll-rail');
    expect(rail).toContain('pointer-events: none');
    expect(rail).toContain('inline-size: 3px');
    expect(rail).toContain('background: var(--ui-hairline)');
    expect(css).toContain(".shell-sheet-scroll-rail[data-visible='false']");

    const thumb = rule('.shell-sheet-scroll-thumb');
    expect(thumb).toContain('background: var(--ui-accent)');
    expect(thumb).toContain('opacity: 0.22');
    expect(thumb).toContain('transform-origin: top center');
    expect(thumb).toContain('transform var(--ui-motion-fast) var(--ui-ease-out)');
    expect(thumb).toContain('opacity var(--ui-motion-fast) var(--ui-ease-out)');
    expect(thumb).not.toContain('background-color');
    const hoverAt = css.indexOf('.shell-sheet-body-wrap:hover .shell-sheet-scroll-thumb');
    expect(hoverAt).toBeGreaterThan(-1);
    expect(css.slice(hoverAt, css.indexOf('}', hoverAt))).toContain('opacity: 0.42');
    const scrollingAt = css.indexOf(
      ".shell-sheet-body-wrap[data-scrolling='true'] .shell-sheet-scroll-thumb",
    );
    expect(scrollingAt).toBeGreaterThan(-1);
    expect(css.slice(scrollingAt, css.indexOf('}', scrollingAt))).toContain('opacity: 0.68');
    expect(css).toContain(
      '.shell-sheet-scroll-thumb,\n  .shell-sheet-scroll-rail {\n    transition: none;',
    );
  });
});

/**
 * Issue #75: the day timeline keeps its own scroll port inside a relative
 * wrapper that carries an aria-hidden custom scroll rail, and the day still
 * auto-scrolls to the current-time line while offering a Now jump pill when it
 * leaves view.
 */
describe('timeline now auto-scroll and custom scrollbar indicator', () => {
  const css =
    Object.entries(shellSources).find(([file]) => file.endsWith('/Shell.css'))?.[1] ??
    '';
  const shell =
    Object.entries(shellSources).find(
      ([file]) => file.endsWith('/Shell.tsx') || file === 'Shell.tsx',
    )?.[1] ?? '';
  const workspaceSource =
    Object.entries(shellSources).find(
      ([file]) => file.endsWith('/useWorkspace.ts') || file === 'useWorkspace.ts',
    )?.[1] ?? '';
  const scrollIndicatorSource =
    Object.entries(shellSources).find(
      ([file]) =>
        file.endsWith('/ScrollIndicator.tsx') || file === 'ScrollIndicator.tsx',
    )?.[1] ?? '';

  function rule(selector: string): string {
    const start = css.indexOf(`${selector} {`);
    expect(start, `${selector} has a rule`).toBeGreaterThanOrEqual(0);
    const end = css.indexOf('}', start);
    return css.slice(start, end + 1);
  }

  it('wraps the scrolling day grid in a relative container with a hidden custom rail', () => {
    const html = renderShell(1280, SEEN);
    const wrapStart = html.indexOf('class="shell-day-scroll-wrap"');
    const scrollStart = html.indexOf('class="shell-day-scroll"');
    const railStart = html.indexOf('class="shell-scroll-rail"');
    expect(wrapStart).toBeGreaterThan(-1);
    expect(scrollStart).toBeGreaterThan(wrapStart);
    expect(railStart).toBeGreaterThan(scrollStart);
    expect(html.indexOf('class="now-line"')).toBeGreaterThan(scrollStart);
    expect(html).toContain('class="shell-scroll-thumb"');
    expect(html).toMatch(/class="shell-scroll-rail"[^>]*aria-hidden="true"/);

    expect(rule('.shell-day-scroll-wrap')).toContain('position: relative');
    const scroll = rule('.shell-day-scroll');
    expect(scroll).toContain('scrollbar-width: none');
    expect(scroll).not.toContain('scrollbar-color');
    expect(scroll).toContain('overscroll-behavior: contain');
    expect(scroll).toContain('overflow-y: auto');
    expect(css).toContain('.shell-day-scroll::-webkit-scrollbar');
    expect(css).toContain('display: none;');
  });

  it('keeps the timeline thumb amber at rest, on hover and while scrolling', () => {
    const rail = rule('.shell-scroll-rail');
    expect(rail).toContain('pointer-events: none');
    expect(rail).toContain('inline-size: 4px');
    expect(rail).toContain('background: var(--ui-hairline)');
    expect(css).toContain(".shell-scroll-rail[data-visible='false']");
    const thumb = rule('.shell-scroll-thumb');
    expect(thumb).toContain('transform-origin: top center');
    expect(thumb).toContain('background: var(--ui-accent)');
    expect(thumb).toContain('opacity: 0.36');
    expect(thumb).toContain('transform var(--ui-motion-fast) var(--ui-ease-out)');
    const hoverAt = css.indexOf('.shell-day-scroll-wrap:hover .shell-scroll-thumb');
    expect(hoverAt).toBeGreaterThan(-1);
    expect(css.slice(hoverAt, css.indexOf('}', hoverAt))).toContain('opacity: 0.65');
    const scrollingAt = css.indexOf(".shell-day-scroll-wrap[data-scrolling='true'] .shell-scroll-thumb");
    expect(scrollingAt).toBeGreaterThan(-1);
    expect(css.slice(scrollingAt, css.indexOf('}', scrollingAt))).toContain('opacity: 1');
    expect(css).toContain('transition: none;');
    expect(renderShell(1280, SEEN)).toContain('data-visible="false"');
    expect(rule('.shell-scroll-thumb')).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });

  it('gives compact Backlog the same shared rail with a quieter 3px treatment', () => {
    const wrap = rule('.backlog-scroll-wrap');
    expect(wrap).toContain('position: relative');
    expect(wrap).toContain('display: flex');
    expect(wrap).toContain('flex-direction: column');
    expect(wrap).toContain('flex: 1 1 auto');
    expect(wrap).toContain('min-block-size: 0');

    const list = rule('.shell-rail-right .backlog-compact .backlog-list');
    expect(list).toContain('overflow-y: auto');
    expect(list).toContain('overscroll-behavior: contain');
    expect(list).toContain('scrollbar-width: none');
    expect(list).not.toContain('scrollbar-color');
    expect(css).toContain('.shell-rail-right .backlog-compact .backlog-list::-webkit-scrollbar');

    const rail = rule('.backlog-scroll-rail');
    expect(rail).toContain('pointer-events: none');
    expect(rail).toContain('inline-size: 3px');
    expect(rail).toContain('inset-inline-end: 0');
    expect(css).toContain(".backlog-scroll-rail[data-visible='false']");
    const thumb = rule('.backlog-scroll-thumb');
    expect(thumb).toContain('background: var(--ui-accent)');
    expect(thumb).toContain('opacity: 0.22');
    expect(thumb).toContain('transform var(--ui-motion-fast) var(--ui-ease-out)');
    const hoverAt = css.indexOf('.backlog-scroll-wrap:hover .backlog-scroll-thumb');
    expect(hoverAt).toBeGreaterThan(-1);
    expect(css.slice(hoverAt, css.indexOf('}', hoverAt))).toContain('opacity: 0.42');
    const scrollingAt = css.indexOf(".backlog-scroll-wrap[data-scrolling='true'] .backlog-scroll-thumb");
    expect(scrollingAt).toBeGreaterThan(-1);
    expect(css.slice(scrollingAt, css.indexOf('}', scrollingAt))).toContain('opacity: 0.68');
    expect(css).toContain('.backlog-scroll-thumb,\n  .backlog-scroll-rail {\n    transition: none;');
  });

  it('renders the Now jump button with an accessible name and pointer press', () => {
    const jump = renderToStaticMarkup(<NowJumpButton onJump={() => undefined} />);
    expect(jump).toContain('class="shell-now-jump motion-press"');
    expect(jump).toContain('type="button"');
    expect(jump).toContain('aria-label="Now: scroll to current time"');
    expect(jump).toContain('title="Now: scroll to current time"');
    expect(jump).toContain('Now');
    expect(shell).toContain('ws.isToday && nowOutOfView');
    expect(shell).toContain("ws.scrollToNow('smooth')");
    const button = rule('.shell-now-jump');
    expect(button).toContain('color: var(--ui-accent)');
    expect(button).toContain('background: var(--ui-panel)');
  });

  it('wires the shared scroll rail into the sheet drawer body', () => {
    expect(shell).toContain('className="shell-sheet-body-wrap"');
    expect(shell).toContain('useScrollIndicator(bodyRef');
    expect(shell).toContain('className="shell-sheet-scroll-rail"');
    expect(shell).toContain('label="Drawer scroll position"');
  });

  it('exposes scrollToNow and positions the timeline on mount with a single rAF follow-up', () => {
    expect(workspaceSource).toContain('const scrollToNow = useCallback');
    expect(workspaceSource).toContain('scrollToNow,');
    expect(workspaceSource).toContain('computeNowScrollTop');
    expect(workspaceSource).toContain("prefers-reduced-motion: reduce");
    expect(workspaceSource).toContain('requestAnimationFrame');
    for (const event of ['pointerdown', 'wheel', 'touchstart']) {
      expect(workspaceSource).toContain(`'${event}'`);
    }
    expect(shell).toContain('ws.scrollToNow');
    expect(scrollIndicatorSource).toContain('computeScrollThumb');
    expect(scrollIndicatorSource).toContain('useScrollIndicator');
    expect(scrollIndicatorSource).toContain('ResizeObserver');
    expect(scrollIndicatorSource).toContain('requestAnimationFrame');
    expect(shell).toContain('useScrollIndicator');
    expect(shell).toContain('ScrollRail');
    expect(shell).toContain('isNowOutOfView');
  });
});

/**
 * Ticket #52: opening 9 December from the month grid left the Day surface on
 * 2026-12-09 under a header still naming today in full — two competing
 * dates, one of them wrong for the surface. The header now names the day
 * being viewed (`displayedDay`, the same day its planned/worked figures
 * describe) in every view, and today survives only as the one return
 * action beside it, never as a second full date.
 */
describe('ticket 52: the header names the day being viewed', () => {
  const viewedOtherDay = renderToStaticMarkup(
    <HeaderDate viewedDay="2026-12-09" today="2026-12-11" onToday={() => undefined} />,
  );

  it('shows the viewed day, with today only as the return chip', () => {
    expect(viewedOtherDay).toContain('class="shell-date"');
    expect(viewedOtherDay).toContain('dateTime="2026-12-09"');
    expect(viewedOtherDay).toMatch(/December 9|9 December/);
    // Today is never also stated as a full date beside the viewed one.
    expect(viewedOtherDay).not.toContain('December 11');
    expect(viewedOtherDay).not.toContain('11 December');
    expect(viewedOtherDay).not.toContain('2026-12-11');
    // The one marker: a native button that goes back to today.
    expect(viewedOtherDay).toContain('class="shell-today"');
    expect(viewedOtherDay).toContain('>Back to today<');
    expect(viewedOtherDay).toContain('aria-label="Back to today"');
    expect(viewedOtherDay).toMatch(/<button[^>]*type="button"[^>]*class="shell-today"/);
  });

  it('shows today plainly, with no return chip, when today is the viewed day', () => {
    const html = renderToStaticMarkup(
      <HeaderDate viewedDay="2026-12-11" today="2026-12-11" onToday={() => undefined} />,
    );
    expect(html).toContain('dateTime="2026-12-11"');
    expect(html).toMatch(/December 11|11 December/);
    expect(html).not.toContain('shell-today');
    expect(html).not.toContain('Back to today');
  });

  it('falls back to the key itself for a day that is not a date', () => {
    const html = renderToStaticMarkup(
      <HeaderDate viewedDay="not-a-day" today="2026-12-11" onToday={() => undefined} />,
    );
    expect(html).toContain('dateTime="not-a-day"');
    expect(html).toContain('>not-a-day<');
  });

  it('wires the header to the displayed day in the shell, not to the clock', () => {
    const shell =
      Object.entries(shellSources).find(
        ([file]) => file.endsWith('/Shell.tsx') || file === 'Shell.tsx',
      )?.[1] ?? '';
    expect(shell).toContain('viewedDay={ws.displayedDay}');
    expect(shell).toContain('today={ws.today}');
    expect(shell).toContain('onToday={backToToday}');
    expect(shell).not.toContain('dayLabel(today)');
    expect(shell).not.toContain('dateTime={dayKey(today)}');
    // And the week board opens days through the same workspace path the rail
    // month grid already used (ticket 51): rail month, week.
    expect(occurrences(shell, 'onOpenDay={ws.openDay}')).toBe(2);
  });

  it('returns the viewed day — and the week or month on show — to today', () => {
    const shell =
      Object.entries(shellSources).find(
        ([file]) => file.endsWith('/Shell.tsx') || file === 'Shell.tsx',
      )?.[1] ?? '';
    const start = shell.indexOf('const backToToday');
    expect(start).toBeGreaterThanOrEqual(0);
    const body = shell.slice(start, shell.indexOf('};', start));
    expect(body).toContain('ws.setSelectedDay(null)');
    expect(body).toContain('ws.setWeekAnchor(ws.today)');
    expect(body).toContain('ws.setMonthAnchor(ws.today)');
  });

  it('draws the Today chip as a control with a visible focus', () => {
    const css =
      Object.entries(shellSources).find(([file]) => file.endsWith('/Shell.css'))?.[1] ??
      '';
    const chipAt = css.indexOf('.shell-today {');
    expect(chipAt).toBeGreaterThanOrEqual(0);
    const chip = css.slice(chipAt, css.indexOf('}', chipAt));
    expect(chip).toContain('border: 1px solid var(--ui-line-strong)');
    expect(chip).toContain('cursor: pointer');
    const focusAt = css.indexOf('.shell-today:focus-visible');
    expect(focusAt).toBeGreaterThanOrEqual(0);
    const focus = css.slice(focusAt, css.indexOf('}', focusAt));
    expect(focus).toContain('outline:');
    expect(focus).toContain('var(--ui-accent)');
  });
});

describe('the Shell keyboard guard and Escape ladder', () => {
  const shell =
    Object.entries(shellSources).find(
      ([file]) => file.endsWith('/Shell.tsx') || file === 'Shell.tsx',
    )?.[1] ?? '';

  it('delegates global guard and Escape ladder to shared helpers in keyboard.ts', () => {
    expect(shell).toContain('when: () => pageShortcutsAllowed()');
    expect(shell).toContain('executeShellEscape(');
    expect(shell).not.toContain('!hasOpenModalDialog(document)');
  });

  it('climbs Escape one stage at a time: leave Habits/Backlog input -> close desktop panel -> return to Day', () => {
    const actions: string[] = [];
    let blurredPanel: 'backlog' | 'habits' | null = null;
    let habitsOpen = true;
    let backlogOpen = true;
    let view = 'week';

    const habitsFocus = vi.fn();
    const habitsInput = {
      tagName: 'INPUT',
      type: 'text',
      blur: vi.fn(),
      closest: (sel: string) =>
        sel.includes('#habits-panel') ? { id: 'habits-panel', focus: habitsFocus } : null,
    };

    const run = (target: Parameters<typeof executeShellEscape>[0]['target']) =>
      executeShellEscape({
        target,
        narrow: false,
        manualOpen: false,
        noteOpen: false,
        logOpen: false,
        habitsOpen,
        backlogOpen,
        blurredPanel,
        view,
        onBlurredPanel: (panel) => {
          blurredPanel = panel;
        },
        closeManual: () => actions.push('closeManual'),
        closeNote: () => actions.push('closeNote'),
        closeLog: () => actions.push('closeLog'),
        closeHabits: () => {
          habitsOpen = false;
          actions.push('closeHabits');
        },
        closeBacklog: () => {
          backlogOpen = false;
          actions.push('closeBacklog');
        },
        returnToDay: () => {
          view = 'day';
          actions.push('returnToDay');
        },
      });

    // 1. Focus in Habits input: Stage 1 leaves field to #habits-panel without closing panel.
    expect(run(habitsInput)).toBe('leave-field');
    expect(habitsFocus).toHaveBeenCalledWith({ preventScroll: true });
    expect(blurredPanel).toBe('habits');
    expect(actions).toEqual([]);

    // 2. Even if focus dropped to body, Stage 2 closes Habits before Backlog/Day.
    expect(run(null)).toBe('close-drawer');
    expect(actions).toEqual(['closeHabits']);
    expect(habitsOpen).toBe(false);
    expect(view).toBe('week');

    // 3. Next Escape closes open desktop Backlog before returning to Day.
    expect(run(null)).toBe('close-drawer');
    expect(actions).toEqual(['closeHabits', 'closeBacklog']);
    expect(backlogOpen).toBe(false);
    expect(view).toBe('week');

    // 4. Final Escape returns to Day.
    expect(run(null)).toBe('return-day');
    expect(actions).toEqual(['closeHabits', 'closeBacklog', 'returnToDay']);
    expect(view).toBe('day');
  });

  it('closes open modals before panels and leaves default-open Habits alone when never focused', () => {
    const actions: string[] = [];
    const base = {
      target: null,
      narrow: false,
      manualOpen: false,
      noteOpen: false,
      logOpen: true,
      habitsOpen: true,
      backlogOpen: false,
      blurredPanel: null as 'backlog' | 'habits' | null,
      view: 'cadence',
      onBlurredPanel: () => undefined,
      closeManual: () => actions.push('closeManual'),
      closeNote: () => actions.push('closeNote'),
      closeLog: () => actions.push('closeLog'),
      closeHabits: () => actions.push('closeHabits'),
      closeBacklog: () => actions.push('closeBacklog'),
      returnToDay: () => actions.push('returnToDay'),
    };

    expect(executeShellEscape(base)).toBe('close-drawer');
    expect(executeShellEscape({ ...base, logOpen: false })).toBe('return-day');
    expect(actions).toEqual(['closeLog', 'returnToDay']);
  });
});

describe('interrupted blocks on the Day surface', () => {
  it('counts and draws only active blocks, leaving the interrupted row to worked minutes', () => {
    const today = dayOf(new Date());
    const base = {
      taskId: null,
      ideaId: null,
      day: today,
      conflict: false,
      plannedMinutes: 60,
      workedMinutes: 0,
      coverage: null,
      outcome: null,
    };
    const snapshot = {
      payload: {
        date: today,
        dayStart: `${today}T00:00:00.000Z`,
        dayEnd: `${today}T23:59:59.000Z`,
        blocks: [
          {
            ...base,
            id: 'urgent',
            startMin: 570,
            endMin: 630,
            title: 'Urgent call',
            urgent: true,
          },
          {
            ...base,
            id: 'displaced',
            startMin: 570,
            endMin: 630,
            title: 'Parked work',
            interrupted: true,
          },
        ],
        sessions: [],
        openSession: null,
        sealed: false,
        markedOff: false,
        stats: { plannedMinutes: 60, workedMinutes: 0 },
        generatedAt: new Date().toISOString(),
      },
      fetchedAt: new Date().toISOString(),
    };
    const html = renderShell(1280, {
      ...SEEN,
      'ppd.snapshot': JSON.stringify(snapshot),
    });

    expect(html).toContain('1 block');
    expect(html).not.toContain('2 blocks');
    expect(html).toContain('Urgent call');
    expect(html).not.toContain('Parked work');
  });
});

describe('explicit Off day on the Day surface', () => {
  it('offers a quiet Mark off pill on an unsealed normal day', () => {
    const html = renderShell(1280, SEEN);
    expect(html).toContain('class="shell-off-toggle motion-press"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('title="Mark day off (keeps streak intact)"');
    expect(html).toContain('>Mark off</button>');
    expect(html).not.toContain('data-off="true"');
  });

  it('shows the active Off day pill, the calm card and disabled scheduling from cached state', () => {
    const today = dayOf(new Date());
    const snapshot = {
      payload: {
        date: today,
        dayStart: `${today}T00:00:00.000Z`,
        dayEnd: `${today}T23:59:59.000Z`,
        blocks: [],
        sessions: [],
        openSession: null,
        sealed: false,
        markedOff: true,
        stats: { plannedMinutes: 0, workedMinutes: 0 },
        generatedAt: new Date().toISOString(),
      },
      fetchedAt: new Date().toISOString(),
    };
    const html = renderShell(1280, {
      ...SEEN,
      'ppd.snapshot': JSON.stringify(snapshot),
    });

    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('data-active="true"');
    expect(html).toContain('>Off day</button>');
    expect(html).toContain('data-off="true"');
    expect(html).toContain('Off day — streak stays intact');
    expect(html).toContain('>Resume day</button>');
    expect(html).toContain('title="Resume the day before scheduling blocks on it."');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Schedule task"/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Urgent"/);
    // The toolbar toggle stays reachable (not disabled) so the day can resume.
    expect(html).toMatch(/class="shell-off-toggle motion-press"[^>]*aria-pressed="true"/);
    expect(html).not.toMatch(/class="shell-off-toggle motion-press"[^>]*disabled/);
  });

  it('styles the Off controls with tokens only and no layout transition', () => {
    const css =
      Object.entries(shellSources).find(([file]) => file.endsWith('/Shell.css'))?.[1] ?? '';
    const start = css.indexOf('.shell-off-toggle {');
    expect(start).toBeGreaterThanOrEqual(0);
    const rule = css.slice(start, css.indexOf('}', start));
    expect(rule).toContain('var(--ui-panel)');
    expect(rule).toContain('var(--ui-muted)');
    expect(rule).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(rule).not.toMatch(/transition:[^;]*\b(width|height|top|left)\b/i);
    expect(css).toContain('.shell-off-toggle[aria-pressed=\'true\']');
  });
});

describe('the day notes sidebar and centered note modal wiring', () => {
  const shell =
    Object.entries(shellSources).find(
      ([file]) => file.endsWith('/Shell.tsx') || file === 'Shell.tsx',
    )?.[1] ?? '';
  const tokens = uiSources['../ui/tokens.css'] ?? '';

  it('renders the centered note modal outside the inert frame and wires Cadence note actions', () => {
    const frameEnd = shell.indexOf('</Tabs>');
    expect(frameEnd).toBeGreaterThan(-1);
    expect(shell).toContain("from '../NoteModal'");
    expect(shell.indexOf('<NoteModal')).toBeGreaterThan(frameEnd);
    expect(shell).toContain('onOpenDayNotes={ws.openNote}');
    expect(shell).toContain('onOpenNoteItem={ws.openNoteModal}');
    expect(shell).toContain('onNewNote={ws.openNewNote}');
    expect(shell).toContain('inert={ws.noteModal !== null}');
    expect(shell).toContain('frameRef');
    expect(shell).toContain('ws.noteModal !== null');
    expect(tokens).toContain('--ui-note-modal-width: 680px;');
    expect(tokens).toContain('--ui-note-modal-max-block-size: 86dvh;');
  });

  it('lets a field-owning escape handler keep one press on both capture and page shortcut paths', () => {
    expect(shell).toContain("if (target.closest('[' + FIELD_ESCAPE_ATTR + ']')) return;");
    expect(shell).toContain("if (target?.closest('[' + FIELD_ESCAPE_ATTR + ']')) return;");
    // The modal and the day sidebar both own Escape, so one press closes them.
    const modal = shellSources['../NoteModal.tsx'] ?? '';
    const drawer = shellSources['../NoteDrawer.tsx'] ?? '';
    expect(modal).toContain('data-escape-handles="true"');
    expect(drawer).toContain('data-escape-handles="true"');
  });
});
