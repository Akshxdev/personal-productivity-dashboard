import { useEffect, useRef } from 'react';

/**
 * The manual's opening, and the only motion in it.
 *
 * A field of points drifts into the shape of a day: 24 vertical rules, one per
 * hour, with points settling on them. The field is deterministic — a seeded
 * scatter, not `Math.random` — so the first frame is the same every time and a
 * resize repaints the same picture.
 *
 * Cost: one canvas, one `requestAnimationFrame` loop that stops itself when the
 * field has settled, and no shadow, blur or filter pass. The loop also stops on
 * `visibilitychange`, so a hidden tab does no work. Under
 * `prefers-reduced-motion` it never starts: the settled frame is drawn once.
 *
 * The backing store is capped at 1200x600 and scaled by the device pixel ratio
 * up to that cap. The element always carries its intrinsic 1200x600 size, so
 * the box exists before the first paint and the canvas cannot shift the page.
 */

export const CANVAS_MAX_WIDTH = 1200;
export const CANVAS_MAX_HEIGHT = 600;

/** How long the field takes to settle, in milliseconds. Slow on purpose. */
export const INTRO_DURATION_MS = 2600;

export const INTRO_COLUMNS = 24;
export const INTRO_ROWS = 9;

const GRID_LEFT = 0.055;
const GRID_RIGHT = 0.945;
const GRID_TOP = 0.16;
const GRID_BOTTOM = 0.84;

const RULE_COLOR = 'rgba(232, 230, 224, 0.07)';
const POINT_COLOR = 'rgba(154, 159, 155, 0.5)';
const MARKER_COLOR = 'rgba(216, 166, 87, 0.72)';

/**
 * One point in the field. Start and target are normalised to the canvas, so
 * the drawing survives a resize and the canvas needs no second layout pass.
 */
export interface IntroPoint {
  readonly sx: number;
  readonly sy: number;
  readonly tx: number;
  readonly ty: number;
  readonly delay: number;
  readonly alpha: number;
  readonly radius: number;
  readonly marker: boolean;
}

/** The slice of the canvas context this module draws with. */
export interface IntroContext {
  globalAlpha: number;
  fillStyle: string;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  clearRect(x: number, y: number, width: number, height: number): void;
  fillRect(x: number, y: number, width: number, height: number): void;
}

export interface MediaQueryLike {
  readonly matches: boolean;
}

/**
 * A forced value wins; otherwise the media query answers. `media` is null when
 * `matchMedia` is missing, which is a browser without the query, not a claim
 * that motion is welcome.
 */
export function resolvesReducedMotion(
  override?: boolean | undefined,
  media?: MediaQueryLike | null,
): boolean {
  if (override !== undefined) return override;
  return media?.matches === true;
}

/**
 * The settled field: 24 columns of the day, nine points down each one, with a
 * marker on the hour (every sixth column, top row).
 */
export function makeIntroPoints(): IntroPoint[] {
  const points: IntroPoint[] = [];
  // A small LCG. Deterministic scatter, so a test and a repaint agree.
  let seed = 0x2f6e2b1;
  const random = (): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };

  for (let row = 0; row < INTRO_ROWS; row += 1) {
    for (let column = 0; column < INTRO_COLUMNS; column += 1) {
      const tx = GRID_LEFT + (GRID_RIGHT - GRID_LEFT) * (column / (INTRO_COLUMNS - 1));
      const ty = GRID_TOP + (GRID_BOTTOM - GRID_TOP) * (row / (INTRO_ROWS - 1));
      points.push({
        sx: random(),
        sy: random(),
        tx,
        ty,
        // Columns arrive left to right, each with a little jitter, so the
        // grid assembles instead of appearing.
        delay: Math.min(0.62, (column / (INTRO_COLUMNS - 1)) * 0.5 + random() * 0.12),
        alpha: 0.22 + random() * 0.34,
        radius: 0.9 + random() * 0.9,
        marker: row === 0 && column % 6 === 0,
      });
    }
  }

  return points;
}

export interface PointPosition {
  readonly x: number;
  readonly y: number;
}

/** Where one point sits at `progress` (0 = scattered, 1 = settled). */
export function settleAt(point: IntroPoint, progress: number): PointPosition {
  const clamped = Math.max(0, Math.min(1, progress));
  const local =
    point.delay >= 1
      ? 1
      : Math.max(0, Math.min(1, (clamped - point.delay) / (1 - point.delay)));
  const eased = local * local * (3 - 2 * local);
  return {
    x: point.sx + (point.tx - point.sx) * eased,
    y: point.sy + (point.ty - point.sy) * eased,
  };
}

/**
 * Paints one frame. `width` and `height` are device pixels: the caller has
 * already multiplied the CSS size by the device pixel ratio.
 */
export function drawIntro(
  ctx: IntroContext,
  points: readonly IntroPoint[],
  width: number,
  height: number,
  progress: number,
): void {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, width, height);
  if (width < 2 || height < 2) return;

  const left = GRID_LEFT * width;
  const right = GRID_RIGHT * width;
  const top = GRID_TOP * height;
  const bottom = GRID_BOTTOM * height;
  const clamped = Math.max(0, Math.min(1, progress));

  // The hour rules fade in with the field. One device pixel, no blur.
  ctx.fillStyle = RULE_COLOR;
  ctx.globalAlpha = clamped;
  for (let column = 0; column < INTRO_COLUMNS; column += 1) {
    const x = left + ((right - left) * column) / (INTRO_COLUMNS - 1);
    ctx.fillRect(Math.round(x), Math.round(top), 1, Math.round(bottom - top));
  }
  for (let row = 0; row < INTRO_ROWS; row += 1) {
    const y = top + ((bottom - top) * row) / (INTRO_ROWS - 1);
    ctx.fillRect(Math.round(left), Math.round(y), Math.round(right - left), 1);
  }

  const scale = Math.max(1, width / 1000);
  for (const point of points) {
    const at = settleAt(point, clamped);
    const radius = Math.max(1, point.radius * scale);
    ctx.globalAlpha = point.alpha;
    ctx.fillStyle = point.marker ? MARKER_COLOR : POINT_COLOR;
    ctx.fillRect(
      Math.round(at.x * width - radius),
      Math.round(at.y * height - radius),
      Math.round(radius * 2),
      Math.round(radius * 2),
    );
  }

  ctx.globalAlpha = 1;
}

/** The reduced-motion frame: the field already settled, drawn once. */
export function drawIntroStill(
  ctx: IntroContext,
  points: readonly IntroPoint[],
  width: number,
  height: number,
): void {
  drawIntro(ctx, points, width, height, 1);
}

export interface IntroDriver {
  /** Cancels the loop. Safe to call twice. */
  stop(): void;
}

export interface IntroDriverOptions {
  reduced: boolean;
  draw(progress: number): void;
  requestFrame?(callback: (time: number) => void): number;
  cancelFrame?(handle: number): void;
}

function defaultRequestFrame(callback: (time: number) => void): number {
  if (typeof requestAnimationFrame !== 'function') return 0;
  return requestAnimationFrame(callback);
}

function defaultCancelFrame(handle: number): void {
  if (typeof cancelAnimationFrame !== 'function') return;
  cancelAnimationFrame(handle);
}

/**
 * Starts the field. Under reduced motion the settled frame is drawn and no
 * frame is requested. Otherwise one frame is requested and the next only while
 * the field is still moving, so the loop ends by itself.
 */
export function runIntro(options: IntroDriverOptions): IntroDriver {
  const { reduced, draw } = options;
  const requestFrame = options.requestFrame ?? defaultRequestFrame;
  const cancelFrame = options.cancelFrame ?? defaultCancelFrame;

  if (reduced) {
    draw(1);
    return { stop() {} };
  }

  let handle: number | null = null;
  let stopped = false;
  let startedAt: number | null = null;

  const frame = (time: number): void => {
    if (stopped) return;
    if (startedAt === null) startedAt = time;
    const progress = Math.max(0, Math.min(1, (time - startedAt) / INTRO_DURATION_MS));
    draw(progress);
    if (progress < 1) {
      handle = requestFrame(frame);
    } else {
      handle = null;
    }
  };

  handle = requestFrame(frame);

  return {
    stop(): void {
      stopped = true;
      if (handle !== null) {
        cancelFrame(handle);
        handle = null;
      }
    },
  };
}

/**
 * Sizes the backing store from the CSS box, up to the 1200x600 cap and the
 * device pixel ratio (capped at 2: a third device pixel buys nothing here).
 * Changing the backing store does not change the layout box, because the
 * stylesheet fixes the box with `aspect-ratio`.
 */
export function fitCanvas(canvas: HTMLCanvasElement): { width: number; height: number } | null {
  const rect = canvas.getBoundingClientRect();
  const cssWidth = rect.width > 0 ? Math.min(rect.width, CANVAS_MAX_WIDTH) : CANVAS_MAX_WIDTH;
  const cssHeight =
    rect.height > 0 ? Math.min(rect.height, CANVAS_MAX_HEIGHT) : cssWidth / 2;
  const ratio = Math.min(typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1, 2);
  const width = Math.max(1, Math.min(Math.round(cssWidth * ratio), CANVAS_MAX_WIDTH));
  const height = Math.max(1, Math.min(Math.round(cssHeight * ratio), CANVAS_MAX_HEIGHT));
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  return width > 1 && height > 1 ? { width, height } : null;
}

export interface IntroCanvasProps {
  /** Overrides the media query. Tests use it; the page leaves it unset. */
  reducedMotion?: boolean | undefined;
}

export function IntroCanvas({ reducedMotion }: IntroCanvasProps = {}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof window === 'undefined') return;

    let context: IntroContext | null = null;
    try {
      const native = canvas.getContext('2d');
      context = native ? (native as unknown as IntroContext) : null;
    } catch {
      // A browser that refuses a 2d context gets the box and its border, no
      // error screen. The manual is readable without the picture.
      context = null;
    }
    if (!context) return;
    const ctx = context;

    const media =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;
    let reduced = resolvesReducedMotion(reducedMotion, media);
    const points = makeIntroPoints();
    let run: IntroDriver | null = null;
    let progress = 0;

    const paint = (next: number): void => {
      progress = next;
      const size = fitCanvas(canvas);
      if (!size) return;
      drawIntro(ctx, points, size.width, size.height, next);
    };

    const stop = (): void => {
      if (!run) return;
      run.stop();
      run = null;
    };

    const start = (): void => {
      if (run) return;
      if (reduced || progress >= 1) {
        paint(1);
        return;
      }
      run = runIntro({
        reduced: false,
        draw: (next) => {
          paint(next);
          if (next >= 1) stop();
        },
      });
    };

    const onVisibility = (): void => {
      if (document.hidden) stop();
      else start();
    };

    const onMediaChange = (): void => {
      const next = resolvesReducedMotion(reducedMotion, media);
      if (next === reduced) return;
      reduced = next;
      stop();
      if (reduced) {
        paint(1);
      } else {
        progress = 0;
        start();
      }
    };

    const onResize = (): void => {
      paint(reduced ? 1 : progress);
    };

    if (reduced) {
      paint(1);
    } else {
      paint(0);
      start();
    }

    document.addEventListener('visibilitychange', onVisibility);
    if (media && typeof media.addEventListener === 'function') {
      media.addEventListener('change', onMediaChange);
    }
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(onResize);
      observer.observe(canvas);
    }

    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
      if (media && typeof media.removeEventListener === 'function') {
        media.removeEventListener('change', onMediaChange);
      }
      observer?.disconnect();
    };
  }, [reducedMotion]);

  return (
    <canvas
      ref={canvasRef}
      className="manual-canvas"
      width={CANVAS_MAX_WIDTH}
      height={CANVAS_MAX_HEIGHT}
      aria-hidden="true"
    />
  );
}
