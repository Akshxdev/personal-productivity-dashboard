import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { KEYBOARD_MAP } from '../app/keyboard';
import { Manual } from './Manual';

function render(): string {
  return renderToStaticMarkup(<Manual />);
}

describe('the standalone manual page', () => {
  it('renders as a page, not a modal dialog', () => {
    const html = render();

    expect(html).toContain('class="manual"');
    expect(html).toContain('class="manual-scroll"');
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain('aria-modal="true"');
    expect(html).not.toContain('manual-skip');
    expect(html).not.toContain('manual-go');
  });

  it('offers only the Home and Open Dashboard routes in the top bar', () => {
    const html = render();
    const navMatch = /<nav class="manual-nav"[^>]*>([\s\S]*?)<\/nav>/.exec(html);
    expect(navMatch).not.toBeNull();
    const nav = navMatch![1]!;
    expect((nav.match(/<a\b/g) ?? []).length).toBe(2);
    expect(nav).toContain('href="/?landing=1"');
    expect(nav).toContain('>Home<');
    expect(nav).toContain('href="/dashboard"');
    expect(nav).toContain('>Open Dashboard<');
    expect(nav).not.toContain('Back to Dashboard');
    expect(nav).not.toContain('Skip');
  });

  it('brands the manual top bar as PPBoard · Manual', () => {
    const html = render();
    expect(html).toContain('<p class="manual-mark">PPBoard · Manual</p>');
    expect(html).toContain('aria-label="PPBoard · Manual — Home"');
  });

  it('carries the legal dialog trigger in its footer', () => {
    const html = render();
    expect(html).toContain('class="manual-foot-legal"');
    expect(html).toContain('class="legal-trigger"');
    expect(html).toContain('Terms, Privacy &amp; Attribution');
  });

  it('keeps the focused interactive component sandboxes', () => {
    const html = render();
    expect(html).toContain('manual-preview');
    expect(html).toContain('This preview writes nothing.');
    expect(html).toContain('inert=""');
    expect(html).toContain('current-strip');
    expect(html).toContain('class="day-grid"');
    expect(html).toContain('Write the week notes');
    expect(html).toContain('now-line');
    expect(html).toContain('class="backlog');
    expect(html).toContain('class="radio"');
    expect(html).toContain('manual-quick-start-input');
    expect(html).toContain('manual-sandbox-cadence');
    expect(html).not.toContain('ideas-rail');
    // Real Dashboard parity: Focus Timer card, compact Backlog, compact Habits,
    // compact Month rail panel, real Cadence archive and Urgent dialog.
    expect(html).toContain('shell-focus-timer');
    expect(html).toContain('focus-timer-card');
    expect(html).toContain('backlog-compact');
    expect(html).toContain('habits-rail-compact');
    expect(html).toContain('habits-card');
    expect(html).toContain('shell-panel-month');
    expect(html).toContain('class="cadence"');
    expect(html).toContain('urgent-dialog');
    expect(html).toContain('Start urgent task');
    expect(html).toContain('quick-start-dur-btn');
    expect(html).toContain('manual-notes-log');
    expect(html).toContain('manual-sandbox-log');
    expect(html).toContain('manual-agent-sandbox');
    expect(html).toContain('Next step');
    expect(html).toContain('npx -y @mcp-b/webmcp-local-relay@latest');
    expect(html).toContain('month-board');
    expect(html).toContain('month-board-compact');
    expect(html).toContain('month-cell-button');
    expect(html).toContain('month-compact-legend');
    expect(html).toContain('data-off="true"');
    expect(html).toContain('Month sits in the left rail');
    expect(html).toContain('7-day planning board');
    expect(html).toContain('<kbd>W</kbd>');
    expect(html).toContain('<kbd>D</kbd>');
    expect(html).toContain('<kbd>C</kbd>');
  });

  it('walks through the key flows in order, with concise copy', () => {
    const html = render();
    const order = [
      'id="manual-walk-timeline"',
      'id="manual-walk-plan"',
      'id="manual-walk-quickstart"',
      'id="manual-walk-backlog"',
      'id="manual-walk-habits"',
      'id="manual-walk-cadence"',
      'id="manual-walk-notes"',
      'id="manual-walk-agent"',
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
      'Month sits in the left rail: click any day to open its Day timeline and schedule.',
      'Week (<kbd>W</kbd>) in the top tabs opens a 7-day planning board showing daily totals, off days, blocks you can move between days, Backlog and Ideas.',
      'In the Dashboard, click Urgent in the Day toolbar to start an immediate block right now.',
      'Every day holds multiple Markdown notes',
      'What a block did not finish lands here, with its cause, until you schedule, defer or dismiss it.',
      'A habit is ticked by the day, never by adding a zero-length block.',
      'Ideas wait in a queue, in order, until you pick one into the day.',
      'Every action is',
      'Nothing runs until you opt in.',
      'Focus synth offers five offline procedural soundscapes — brown noise, pink noise, rain, warm pad and pulse — with zero network.',
      'Everything lives in this browser by default with no account and zero tracking.',
    ]) {
      expect(html, sentence).toContain(sentence);
    }
  });

  it('names the Cadence section and note-append copy to match the Dashboard', () => {
    const html = render();
    expect(html).toContain('<h2 id="manual-walk-cadence">Cadence</h2>');
    expect(html).not.toContain('Habits + Cadence');
    expect(html).not.toContain('Add to note');
  });

  it('carries every reference section the manual promises', () => {
    const html = render();

    expect(html).toContain('Your day, on one timeline.');
    expect(html).toContain('What this is');
    expect(html).toContain('The Day');
    expect(html).toContain('The event log');
    expect(html).toContain('Where your data lives');
    expect(html).toContain('What deletes it');
    expect(html).toContain('Backup and export');
    expect(html).toContain('Keyboard shortcuts');
  });

  it('states the Storage facts in the Storage panel order, once', () => {
    const html = render();
    expect(html).toContain('Where it lives');
    expect(html).toContain('Kept on this device');
    expect(html).toContain('Last export');
    expect(html).not.toContain('persist() status');
    expect(html.match(/What deletes it/g)).toHaveLength(1);
  });

  it('documents Now jump, explicit off days, Month & Week, AI Agent, Radio and Storage drawer features', () => {
    const html = render();

    // Timeline: Now auto-scroll / pill and explicit off day.
    expect(html).toContain('timeline scrolls to Now');
    expect(html).toContain('Now jump pill');
    expect(html).toContain('Mark off day');
    expect(html).toContain('Resume day');
    expect(html).toContain('sweep planned blocks back to the Backlog');
    expect(html).not.toContain('A day with no blocks is an off day.');

    // Month & Week: real compact MonthBoard, explicit off day, W / D / C tabs.
    expect(html).toContain('month-board-compact');
    expect(html).toContain('data-off="true"');
    expect(html).toContain('Month sits in the left rail');
    expect(html).toContain('7-day planning board');
    expect(html).toContain('Day (<kbd>D</kbd>), Week (<kbd>W</kbd>) and Cadence (<kbd>C</kbd>)');

    // AI Agent: no old local-agent jargon; one toggle, llms.txt, background tab, badge, human-only.
    expect(html).not.toContain('Local agent flow');
    expect(html).not.toContain('local browser agent');
    expect(html).toContain('Allow AI agent access');
    expect(html).toContain('/llms.txt');
    expect(html).toContain('background tab keeps');
    expect(html).toContain('working until closed');
    expect(html).toContain('agent badge');
    expect(html).toContain('wipe, import and seal stay human-only');

    // Radio: offline Focus synth five soundscapes + opt-in Nightride FM + volume row.
    expect(html).toContain('Focus synth');
    expect(html).toContain('brown noise');
    expect(html).toContain('pink noise');
    expect(html).toContain('rain, warm pad and pulse');
    expect(html).toContain('zero network');
    expect(html).toContain('Nightride FM');
    expect(html).toContain('dedicated row');

    // Storage drawer now owns .ics, .zip, Persist and auto-export; Alerts + Home named.
    expect(html).toContain('Storage drawer');
    expect(html).toContain('Export Day / Week .ics');
    expect(html).toContain('archive .zip export and restore');
    expect(html).toContain('browser storage protection check (Persist)');
    expect(html).toContain('auto-export');
    expect(html).toContain('auto-export folder');
    expect(html).not.toContain('Export now sits in the app shell');
    expect(html).not.toContain('Shown in the app shell and in the Storage panel');
    expect(html).toContain('Dismiss');
    expect(html).toContain('Dismiss all');
    expect(html).toContain('Home sits beside the date on the left');
    expect(html).toContain('Sync sits between AI Agent and Alerts');
  });

  it('says the iPhone Safari seven-day deletion plainly', () => {
    const html = render();
    expect(html).toContain('local data after seven days');
    expect(html).toContain('seven days without a tap');
    expect(html).toContain('Home Screen');
  });

  it('documents only shortcuts the dashboard implements, from the one keyboard map', () => {
    const html = render();
    const text = html.replaceAll('&#x27;', "'");
    for (const row of KEYBOARD_MAP) {
      expect(text, row.id).toContain(row.label);
      for (const key of row.keys) {
        expect(html, `${row.id} key ${key}`).toContain(`<kbd>${key}</kbd>`);
      }
    }
  });

  it('has no canvas, image or script of its own', () => {
    const html = render();
    expect(html).not.toContain('<canvas');
    expect(html).not.toContain('manual-canvas');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script');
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

  it('is a standalone page, not a fixed modal backdrop', () => {
    expect(css).not.toMatch(/\.manual \{[^}]*position:\s*fixed/);
    expect(css).toContain('min-block-size: 100dvh');
  });

  it('animates the walkthrough from native scroll position, never from a library or a timer', () => {
    expect(css).toContain('animation-timeline: view()');
    expect(css).toContain('@supports (animation-timeline: view())');
    expect(css).toContain('@keyframes manual-walk-in');
    expect(css.toLowerCase()).not.toContain('lenis');
    const kfStart = css.indexOf('@keyframes manual-walk-in');
    const kfEnd = css.indexOf('\n}', kfStart);
    const kfBody = css.slice(kfStart, kfEnd + 2);
    expect(kfBody).not.toMatch(/opacity\s*:\s*0(?:\.[0-9]+)?\b/);
  });

  it('keeps the same walkthrough readable with reduced motion', () => {
    const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)', css.indexOf('.manual-walk-item')));
    expect(reduced).toContain('.manual-walk-item');
    expect(reduced).toContain('animation: none');
  });

  it('gives every control an instant focus ring and a reduced-motion fallback', () => {
    expect(css).toContain('.manual-nav-link:focus-visible');
    expect(css).toContain('.manual-agent-next:focus-visible');
    expect(css).toContain('prefers-reduced-motion: reduce');
  });

  it('keeps the scroll region focusable without painting an amber viewport frame', () => {
    expect(css).toMatch(/\.manual-scroll:focus\s*\{\s*outline:\s*none;/);
    expect(css).not.toContain('.manual-scroll:focus-visible');
    expect(css).toContain('.manual:focus-visible');
    expect(css).not.toMatch(/\.manual:focus\s*\{[^}]*outline:\s*none/);
  });

  it('uses warm amber accent for the primary Open Dashboard header CTA', () => {
    expect(css).toMatch(/\.manual-nav-primary\s*\{[^}]*background:\s*var\(--ui-accent\)/);
    expect(css).toMatch(/\.manual-nav-primary\s*\{[^}]*color:\s*var\(--ui-on-accent\)/);
  });
});
