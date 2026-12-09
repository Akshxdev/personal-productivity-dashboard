import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  CANVAS_MAX_HEIGHT,
  CANVAS_MAX_WIDTH,
  INTRO_COLUMNS,
  INTRO_DURATION_MS,
  INTRO_ROWS,
  IntroCanvas,
  drawIntro,
  drawIntroStill,
  fitCanvas,
  makeIntroPoints,
  resolvesReducedMotion,
  runIntro,
  settleAt,
  type IntroContext,
} from './IntroCanvas';

/**
 * The canvas is tested through the functions the component drives, because a
 * static render runs no effects and this repo has no DOM test environment.
 * What is proven here: the field is deterministic, it settles onto a 24-hour
 * grid, the still frame is a single settled paint, reduced motion never asks
 * for a frame, and the backing store is capped.
 */

interface Fill {
  x: number;
  y: number;
  width: number;
  height: number;
  style: string;
  alpha: number;
}

function recorder(): { ctx: IntroContext; fills: Fill[]; clear: number[] } {
  const fills: Fill[] = [];
  const clear: number[] = [];
  let style = '';
  let alpha = 1;
  const ctx = {
    get globalAlpha(): number {
      return alpha;
    },
    set globalAlpha(value: number) {
      alpha = value;
    },
    get fillStyle(): string {
      return style;
    },
    set fillStyle(value: string) {
      style = value;
    },
    setTransform: (): void => {},
    clearRect: (x: number, y: number, width: number, height: number): void => {
      clear.push(x, y, width, height);
    },
    fillRect: (x: number, y: number, width: number, height: number): void => {
      fills.push({ x, y, width, height, style, alpha });
    },
  };
  return { ctx: ctx as IntroContext, fills, clear };
}

const WIDTH = 1000;
const HEIGHT = 500;

describe('the field', () => {
  it('is deterministic and covers every hour', () => {
    const first = makeIntroPoints();
    const second = makeIntroPoints();

    expect(first).toEqual(second);
    expect(first).toHaveLength(INTRO_COLUMNS * INTRO_ROWS);

    const columns = new Set(first.map((point) => point.tx.toFixed(6)));
    expect(columns.size).toBe(INTRO_COLUMNS);
    expect(first.filter((point) => point.marker)).toHaveLength(4);

    for (const point of first) {
      expect(point.tx).toBeGreaterThan(0);
      expect(point.tx).toBeLessThan(1);
      expect(point.ty).toBeGreaterThan(0);
      expect(point.ty).toBeLessThan(1);
      expect(point.delay).toBeGreaterThanOrEqual(0);
      expect(point.delay).toBeLessThan(0.7);
    }
  });

  it('starts scattered and ends exactly on its target', () => {
    const [point] = makeIntroPoints();
    expect(point).toBeDefined();
    if (!point) return;

    const start = settleAt(point, 0);
    const end = settleAt(point, 1);

    expect(start.x).toBeCloseTo(point.sx, 10);
    expect(start.y).toBeCloseTo(point.sy, 10);
    expect(end.x).toBeCloseTo(point.tx, 10);
    expect(end.y).toBeCloseTo(point.ty, 10);

    const half = settleAt(point, 0.5);
    expect(half.x).toBeGreaterThanOrEqual(Math.min(point.sx, point.tx));
    expect(half.x).toBeLessThanOrEqual(Math.max(point.sx, point.tx));
  });
});

describe('the still frame', () => {
  it('draws the 24 hour rules, the rows and every point', () => {
    const { ctx, fills } = recorder();
    const points = makeIntroPoints();

    drawIntroStill(ctx, points, WIDTH, HEIGHT);

    expect(fills).toHaveLength(INTRO_COLUMNS + INTRO_ROWS + points.length);
    // The first rule sits at the grid's left edge, the last at its right.
    expect(fills[0]).toMatchObject({ x: Math.round(0.055 * WIDTH), y: Math.round(0.16 * HEIGHT) });
    expect(fills[INTRO_COLUMNS - 1]?.x).toBe(Math.round(0.945 * WIDTH));
    // Rules are hairlines, points are squares, and nothing carries a shadow.
    expect(fills[0]?.width).toBe(1);
    expect('shadowBlur' in ctx).toBe(false);
  });

  it('is not the same picture as the scattered first frame', () => {
    const points = makeIntroPoints();
    const first = recorder();
    const still = recorder();

    drawIntro(first.ctx, points, WIDTH, HEIGHT, 0);
    drawIntroStill(still.ctx, points, WIDTH, HEIGHT);

    const pointFills = (fills: Fill[]): Fill[] => fills.slice(INTRO_COLUMNS + INTRO_ROWS);
    expect(pointFills(first.fills)).not.toEqual(pointFills(still.fills));
  });
});

describe('reduced motion', () => {
  it('paints once and never requests a frame', () => {
    const draw = vi.fn();
    const requestFrame = vi.fn(() => 1);

    const run = runIntro({ reduced: true, draw, requestFrame });

    expect(draw).toHaveBeenCalledTimes(1);
    expect(draw).toHaveBeenCalledWith(1);
    expect(requestFrame).not.toHaveBeenCalled();

    run.stop();
    expect(draw).toHaveBeenCalledTimes(1);
  });

  it('lets a forced value win over the media query', () => {
    expect(resolvesReducedMotion(undefined, { matches: true })).toBe(true);
    expect(resolvesReducedMotion(undefined, { matches: false })).toBe(false);
    expect(resolvesReducedMotion(undefined, null)).toBe(false);
    expect(resolvesReducedMotion(false, { matches: true })).toBe(false);
    expect(resolvesReducedMotion(true, { matches: false })).toBe(true);
  });

  it('renders the same canvas box, so the still frame cannot shift layout', () => {
    const html = renderToStaticMarkup(<IntroCanvas reducedMotion />);

    expect(html).toContain('<canvas');
    expect(html).toContain('class="manual-canvas"');
    expect(html).toContain(`width="${CANVAS_MAX_WIDTH}"`);
    expect(html).toContain(`height="${CANVAS_MAX_HEIGHT}"`);
    expect(html).toContain('aria-hidden="true"');
  });
});

describe('the loop', () => {
  it('asks for a frame, draws progress, and stops once settled', () => {
    const draw = vi.fn();
    const callbacks: Array<(time: number) => void> = [];
    const requestFrame = vi.fn((callback: (time: number) => void) => {
      callbacks.push(callback);
      return callbacks.length;
    });

    const run = runIntro({ reduced: false, draw, requestFrame });

    expect(requestFrame).toHaveBeenCalledTimes(1);
    expect(draw).not.toHaveBeenCalled();

    callbacks[0]?.(0);
    expect(draw).toHaveBeenLastCalledWith(0);
    expect(requestFrame).toHaveBeenCalledTimes(2);

    callbacks[1]?.(INTRO_DURATION_MS / 2);
    expect(draw).toHaveBeenLastCalledWith(0.5);
    expect(requestFrame).toHaveBeenCalledTimes(3);

    callbacks[2]?.(INTRO_DURATION_MS);
    expect(draw).toHaveBeenLastCalledWith(1);
    // Settled: no fourth frame is requested.
    expect(requestFrame).toHaveBeenCalledTimes(3);

    run.stop();
  });

  it('cancels the pending frame on stop, and stopping twice is safe', () => {
    const cancelFrame = vi.fn();
    const run = runIntro({
      reduced: false,
      draw: vi.fn(),
      requestFrame: () => 7,
      cancelFrame,
    });

    run.stop();
    run.stop();

    expect(cancelFrame).toHaveBeenCalledTimes(1);
    expect(cancelFrame).toHaveBeenCalledWith(7);
  });
});

describe('the backing store', () => {
  it('caps a large box at 1200x600 and keeps a small box as it is', () => {
    const large = {
      width: 0,
      height: 0,
      getBoundingClientRect: () => ({ width: 3000, height: 2000 }),
    } as unknown as HTMLCanvasElement;
    const small = {
      width: 0,
      height: 0,
      getBoundingClientRect: () => ({ width: 320, height: 160 }),
    } as unknown as HTMLCanvasElement;

    expect(fitCanvas(large)).toEqual({ width: CANVAS_MAX_WIDTH, height: CANVAS_MAX_HEIGHT });
    expect(large.width).toBe(CANVAS_MAX_WIDTH);
    expect(large.height).toBe(CANVAS_MAX_HEIGHT);

    expect(fitCanvas(small)).toEqual({ width: 320, height: 160 });
    expect(small.width).toBe(320);
  });

  it('refuses a box too small to draw', () => {
    const empty = {
      width: 0,
      height: 0,
      getBoundingClientRect: () => ({ width: 1, height: 1 }),
    } as unknown as HTMLCanvasElement;

    expect(fitCanvas(empty)).toBeNull();
  });
});
