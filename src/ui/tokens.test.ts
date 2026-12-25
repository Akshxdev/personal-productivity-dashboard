import { describe, expect, it } from 'vitest';

/**
 * The design foundation, read as text: the palette lives in one file, the
 * contrast numbers behind it are measured rather than guessed, and the motion
 * primitives respect transform/opacity and prefers-reduced-motion.
 */

const rawSources = import.meta.glob('../**/*.{ts,tsx,css}', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const tokens = rawSources['./tokens.css'] ?? '';
const motion = rawSources['./motion.css'] ?? '';
const allCss = import.meta.glob('../**/*.css', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

function tokenHex(name: string): string {
  const match = new RegExp(`--ui-${name}:\\s*(#[0-9a-fA-F]{6})`).exec(tokens);
  if (!match) throw new Error(`tokens.css declares no --ui-${name}`);
  return match[1]!;
}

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

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

describe('the palette lives only in tokens.css', () => {
  it('has zero hex literals outside src/ui/tokens.css', () => {
    const offenders: string[] = [];

    for (const [file, source] of Object.entries(rawSources)) {
      if (file.endsWith('tokens.css') || file.includes('.test.')) continue;
      const hay = file.endsWith('.css') ? stripComments(source) : source;
      const found = hay.match(/#[0-9a-f]{3,8}\b/gi);
      if (found) offenders.push(`${file}: ${found.join(', ')}`);
    }

    expect(offenders).toEqual([]);
  });

  it('declares the Stitch obsidian-sage surface planes and semantic colours', () => {
    expect(tokens.toLowerCase()).toContain('--ui-rail: #0d0f0d;');
    expect(tokens.toLowerCase()).toContain('--ui-ground: #121412;');
    expect(tokens.toLowerCase()).toContain('--ui-panel: #1a1c1a;');
    expect(tokens.toLowerCase()).toContain('--ui-raised: #222524;');
    expect(tokens.toLowerCase()).toContain('--ui-accent: #e09f3e;');
    expect(tokens.toLowerCase()).toContain('--ui-accent-soft: #2b2212;');
    expect(tokens.toLowerCase()).toContain('--ui-on-accent: #1a1405;');
    expect(tokens.toLowerCase()).toContain('--ui-action: #accfae;');
    expect(tokens.toLowerCase()).toContain('--ui-action-strong: #78997a;');
    expect(tokens.toLowerCase()).toContain('--ui-on-action: #18371f;');
    expect(tokens.toLowerCase()).toContain('--ui-live: #d9534f;');
    expect(tokens.toLowerCase()).toContain('--ui-warn: #e08a5c;');
  });

  it('keeps every existing semantic token name', () => {
    for (const name of [
      'rail',
      'ground',
      'panel',
      'raised',
      'hairline',
      'line-strong',
      'quiet-ink',
      'planned',
      'ink',
      'ink-2',
      'muted',
      'ink-muted',
      'accent',
      'accent-soft',
      'on-accent',
      'action',
      'action-strong',
      'on-action',
      'live',
      'live-ink',
      'warn',
    ]) {
      expect(tokens, `--ui-${name}`).toContain(`--ui-${name}:`);
    }
  });

  it('defines the body type token between label and meta sizes', () => {
    expect(tokens).toContain('--ui-type-body: 0.875rem;');
  });

  it('defines every --ui-* custom property that a stylesheet references', () => {
    const defined = new Set<string>();
    for (const css of Object.values(allCss)) {
      for (const match of stripComments(css).matchAll(/(--ui-[a-z0-9-]+)\s*:/g)) {
        defined.add(match[1]!);
      }
    }

    const missing = new Set<string>();
    for (const [file, css] of Object.entries(allCss)) {
      for (const match of stripComments(css).matchAll(/var\(\s*(--ui-[a-z0-9-]+)/g)) {
        if (!defined.has(match[1]!)) missing.add(`${file}: ${match[1]}`);
      }
    }

    expect([...missing].sort()).toEqual([]);
  });
});

describe('measured WCAG contrast of the palette', () => {
  const surfaces = ['rail', 'ground', 'panel', 'raised'] as const;

  it('clears 4.5:1 for every text ink on every surface plane', () => {
    for (const ink of ['ink', 'ink-2', 'muted', 'quiet-ink', 'ink-muted', 'live-ink']) {
      for (const surface of surfaces) {
        expect(
          contrast(tokenHex(ink), tokenHex(surface)),
          `--ui-${ink} on --ui-${surface}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('clears 3.0:1 for control edges on every surface plane', () => {
    for (const surface of surfaces) {
      expect(
        contrast(tokenHex('line-strong'), tokenHex(surface)),
        `--ui-line-strong on --ui-${surface}`,
      ).toBeGreaterThanOrEqual(3);
    }
  });

  it('clears 7:1 for dark ink on amber and sage fills', () => {
    expect(contrast(tokenHex('on-accent'), tokenHex('accent'))).toBeGreaterThanOrEqual(7);
    expect(contrast(tokenHex('on-action'), tokenHex('action'))).toBeGreaterThanOrEqual(7);
  });

  it('keeps the non-text semantic marks distinguishable on panel and raised', () => {
    for (const mark of ['planned', 'action', 'action-strong', 'accent', 'live', 'warn']) {
      for (const surface of ['panel', 'raised'] as const) {
        expect(
          contrast(tokenHex(mark), tokenHex(surface)),
          `--ui-${mark} on --ui-${surface}`,
        ).toBeGreaterThanOrEqual(3);
      }
    }
  });
});

describe('motion primitives and reduced motion', () => {
  const motionCode = stripComments(motion);
  const reducedAt = motionCode.indexOf('@media (prefers-reduced-motion: reduce)');
  const reduced = reducedAt >= 0 ? motionCode.slice(reducedAt) : '';

  it('declares the easing tokens alongside ease-out and drawer', () => {
    expect(tokens).toContain('--ui-ease-out: cubic-bezier(0.23, 1, 0.32, 1);');
    expect(tokens).toContain('--ui-ease-in-out: cubic-bezier(0.77, 0, 0.175, 1);');
    expect(tokens).toContain('--ui-ease-drawer: cubic-bezier(0.32, 0.72, 0, 1);');
  });

  it('never uses transition: all and never animates layout properties in motion.css', () => {
    expect(motionCode).not.toMatch(/transition\s*:\s*all\b/i);
    expect(motionCode).not.toMatch(/\btransition\s*:[^;]*\b(width|height|top|left)\b/i);
    for (const [file, css] of Object.entries(allCss)) {
      expect(stripComments(css), file).not.toMatch(/transition\s*:\s*all\b/i);
    }
  });

  it('defines the four Emil motion primitives', () => {
    expect(motionCode).toContain('.motion-slot-enter');
    expect(motionCode).toContain('@starting-style');
    expect(motionCode).toContain('transform: translateY(4px) scale(0.97)');
    expect(motionCode).not.toContain('scale(0)');
    expect(motionCode).toContain('.motion-live-pulse');
    expect(motionCode).toContain('@keyframes motion-live-pulse');
    expect(motionCode).toContain('.motion-radio-bar');
    expect(motionCode).toContain('@keyframes motion-radio-bar');
    expect(motionCode).toContain('.motion-press');
  });

  it('gates press on pointer modality and hover on hover+fine pointer', () => {
    const press = /html\[data-input-modality='pointer'\] \.motion-press:active[^{]*\{[^}]*transform:\s*scale\(0\.97\)/.exec(
      motionCode,
    );
    expect(press, 'pointer-gated .motion-press:active scale').not.toBeNull();

    const hoverAt = motionCode.indexOf('@media (hover: hover) and (pointer: fine)');
    expect(hoverAt).toBeGreaterThanOrEqual(0);
    const hoverBlock = motionCode.slice(hoverAt, motionCode.indexOf('\n}', hoverAt));
    expect(hoverBlock).toMatch(/\.motion-press[^\s]*:hover/);
    expect(hoverBlock).not.toContain('background');
    expect(motionCode.slice(0, hoverAt)).not.toContain('.motion-press:hover');
    expect(motionCode.slice(0, hoverAt)).not.toContain('.motion-press:not(:disabled):hover');
  });

  it('zeroes the motion durations at the token level under reduced motion', () => {
    const reducedTokens = tokens.slice(tokens.indexOf('@media (prefers-reduced-motion: reduce)'));
    for (const tokenName of [
      '--ui-motion-fast',
      '--ui-motion-slow',
      '--ui-motion-press',
      '--ui-motion-enter',
      '--ui-motion-drag',
      '--ui-motion-pulse',
      '--ui-motion-bar',
    ]) {
      expect(reducedTokens, tokenName).toContain(`${tokenName}: 0ms;`);
    }
  });

  it('disables the new animations and transitions under reduced motion', () => {
    expect(reducedAt).toBeGreaterThanOrEqual(0);
    for (const selector of [
      '.motion-slot-enter',
      '.motion-live-pulse',
      '.motion-radio-bar',
      '.motion-press',
      '.motion-press:not(:disabled):hover',
      "html[data-input-modality='pointer'] .motion-press:active:not(:disabled)",
    ]) {
      expect(reduced, selector).toContain(selector);
    }
    expect(reduced).toContain('transition: none;');
    expect(reduced).toContain('animation: none;');
    expect(reduced).toContain('animation-play-state: paused;');
    expect(reduced).toContain('transform: none;');
  });
});
