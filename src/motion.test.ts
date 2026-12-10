import { describe, expect, it } from 'vitest';

/**
 * The motion review fixes, read as text.
 *
 * These behaviours live in the stylesheets, so this file reads them the way
 * the shell's colour rule in Shell.test.tsx does: as text through the token
 * file and the component sheets. A rule that drifted back (a hard-coded
 * duration, a dead data attribute, an ungated press scale) fails here
 * without needing a browser.
 */

const sources = import.meta.glob('./**/*.css', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const styles = sources['./styles.css'] ?? '';
const shellCss = sources['./app/Shell.css'] ?? '';
const tokens = sources['./ui/tokens.css'] ?? '';
const radioCss = sources['./radio/RadioPlayer.css'] ?? '';

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function sliceBetween(css: string, start: string, end: string): string {
  const startIdx = css.indexOf(start);
  expect(startIdx, start).toBeGreaterThanOrEqual(0);
  const endIdx = css.indexOf(end, startIdx + start.length);
  expect(endIdx, end).toBeGreaterThan(startIdx);
  return css.slice(startIdx, endIdx);
}

function selectorListBefore(
  css: string,
  bodyMarker: string,
  fromIndex = 0,
): { selectors: string[]; bodyIndex: number } {
  const bodyIndex = css.indexOf(bodyMarker, fromIndex);
  expect(bodyIndex, bodyMarker).toBeGreaterThanOrEqual(0);
  const ruleOpen = css.lastIndexOf('{', bodyIndex);
  const selectorStart = css.lastIndexOf('}', ruleOpen) + 1;
  const raw = stripComments(css.slice(selectorStart, ruleOpen));
  const selectors = raw
    .split(',')
    .map((selector) => selector.trim().replace(/\s+/g, ' '))
    .filter(Boolean);
  return { selectors, bodyIndex };
}

describe('motion tokens', () => {
  it('declares the tokens the hard-coded values were replaced with', () => {
    expect(tokens).toContain('--ui-motion-fast: 140ms;');
    expect(tokens).toContain('--ui-motion-press: 160ms;');
    expect(tokens).toContain('--ui-ease-out: cubic-bezier(0.23, 1, 0.32, 1);');
  });

  it('has no hard-coded duration and easing pair outside the token file', () => {
    for (const [file, css] of Object.entries(sources)) {
      if (file.endsWith('tokens.css')) continue;
      expect(stripComments(css), file).not.toMatch(
        /\d+ms\s+(ease-out|ease-in-out|ease-in|ease|linear)\b/,
      );
    }
  });
});

describe('press feedback', () => {
  it('gates the press scale on a pointer modality, so keyboard activation does not animate', () => {
    const press = selectorListBefore(styles, 'transform: scale(0.97);');
    expect(press.selectors.length).toBeGreaterThan(0);
    for (const selector of press.selectors) {
      expect(selector, selector).toMatch(/^html\[data-input-modality='pointer'\] /);
    }
    expect(press.selectors).toContain(
      "html[data-input-modality='pointer'] .block:active:not(:has(:active))",
    );
  });

  it('makes reduced motion win the press at equal specificity, later in the file', () => {
    const press = selectorListBefore(styles, 'transform: scale(0.97);');
    const mediaIdx = styles.indexOf('@media (prefers-reduced-motion: reduce)');
    const reduced = selectorListBefore(styles, 'transform: none;', mediaIdx);
    expect(reduced.selectors).toEqual(press.selectors);
    expect(reduced.bodyIndex).toBeGreaterThan(press.bodyIndex);
  });
});

describe('the shell sheet slides from its own edge', () => {
  const sheet = sliceBetween(shellCss, '.shell-sheet {', '.shell-sheet-grip');

  it('never scales from the centre', () => {
    expect(sheet).not.toContain('scale(');
  });

  it('slides from the right edge with its origin on that edge', () => {
    expect(sheet).toContain('transform-origin: right center');
    expect(sheet).toContain('translateX(100%)');
    expect(sheet).toContain(".shell-sheet[data-side='right'][data-starting-style]");
    expect(sheet).toContain(".shell-sheet[data-side='right'][data-ending-style]");
  });

  it('slides from the left and bottom edges the same way', () => {
    expect(sheet).toContain('transform-origin: left center');
    expect(sheet).toContain('translateX(-100%)');
    expect(sheet).toContain('transform-origin: center bottom');
    expect(sheet).toContain('translateY(100%)');
    expect(sheet).toContain(".shell-sheet[data-side='bottom'][data-starting-style]");
  });

  it('keeps the genuinely centred modal centred', () => {
    const panel = sliceBetween(
      styles,
      '.sheet-panel[data-starting-style]',
      '.sheet-title',
    );
    expect(panel).toContain('translate(-50%, -50%) scale(0.97)');
  });
});

describe('dead SDK attributes on plain elements', () => {
  it('has no data-starting/ending rules for elements the SDK never annotates', () => {
    for (const selector of [
      '.note-drawer[data-starting-style]',
      '.note-drawer[data-ending-style]',
      '.log-drawer[data-starting-style]',
      '.log-drawer[data-ending-style]',
      '.log-row[data-starting-style]',
      '.backlog-panel[data-starting-style]',
      '.backlog-panel[data-ending-style]',
    ]) {
      expect(styles, selector).not.toContain(selector);
    }
    expect(shellCss).not.toContain('.alerts-banner[data-starting-style]');
    expect(shellCss).not.toContain('.alerts-banner[data-ending-style]');
  });

  it('keeps the real @starting-style entries on the plain drawers', () => {
    const note = sliceBetween(styles, '.note-drawer {', '.note-head {');
    expect(note).toContain('@starting-style');
    const backlog = sliceBetween(styles, '.backlog-panel {', '.backlog-head {');
    expect(backlog).toContain('@starting-style');
  });

  it('keeps the live SDK rules', () => {
    expect(styles).toContain('.sheet-panel[data-starting-style]');
    expect(shellCss).toContain('.shell-sheet[data-side=');
    expect(shellCss).toContain('.alerts-control[data-starting-style]');
    expect(radioCss).toContain('.radio-stations[data-starting-style]');
  });
});

describe('alert banner and log stagger', () => {
  it('arrives opacity-only', () => {
    const banner = sliceBetween(shellCss, '.alerts-banner {', '.alerts-banner[data-type');
    expect(banner).toContain('@starting-style');
    expect(banner).toContain('opacity: 0');
    expect(banner).not.toContain('transform');
    expect(banner).toContain(
      'transition: opacity var(--ui-motion-slow) var(--ui-ease-out);',
    );
  });

  it('staggers log rows only behind the first-arrival gate', () => {
    expect(styles).not.toMatch(/^\.log-row:nth-child/m);
    expect(styles).toContain('.log-drawer[data-first-arrival] .log-row:nth-child(2)');
    const baseRow = sliceBetween(
      styles,
      '.log-row {',
      '.log-drawer[data-first-arrival] .log-row {',
    );
    expect(baseRow).not.toContain('@starting-style');
    expect(baseRow).not.toContain('transition:');
    const gatedCount = styles.split('.log-drawer[data-first-arrival] .log-row {').length - 1;
    expect(gatedCount).toBeGreaterThanOrEqual(2);
  });
});
