import { describe, expect, it } from 'vitest';
import {
  computeNowScrollTop,
  computeScrollThumb,
  HOUR_SLOT_HEIGHT,
  isNowOutOfView,
  NOW_OUT_OF_VIEW_MARGIN,
} from './nowScroll';

describe('scrollToNow target geometry', () => {
  it('places the now line about a third down, snapped to an hour slot', () => {
    const gridTop = 8;
    const clientHeight = 900;
    const lineTop = 600;
    const rawTarget = lineTop - clientHeight / 3; // 300
    const expected =
      Math.floor((rawTarget - gridTop) / HOUR_SLOT_HEIGHT) * HOUR_SLOT_HEIGHT + gridTop;
    expect(expected).toBe(278);
    expect(
      computeNowScrollTop({ gridTop, lineTop, clientHeight, scrollHeight: 2000 }),
    ).toBe(expected);
  });

  it('clamps a morning line to the top of the timeline', () => {
    expect(
      computeNowScrollTop({
        gridTop: 8,
        lineTop: 30,
        clientHeight: 900,
        scrollHeight: 2000,
      }),
    ).toBe(0);
  });

  it('clamps an evening line to the bottom of the scrollable range', () => {
    const clientHeight = 900;
    const scrollHeight = 1300;
    expect(
      computeNowScrollTop({
        gridTop: 8,
        lineTop: 1290,
        clientHeight,
        scrollHeight,
      }),
    ).toBe(scrollHeight - clientHeight);
  });

  it('never returns a negative target when the timeline is shorter than the port', () => {
    expect(
      computeNowScrollTop({
        gridTop: 0,
        lineTop: 200,
        clientHeight: 900,
        scrollHeight: 600,
      }),
    ).toBe(0);
  });
});

describe('now line visibility', () => {
  it('is in view in the middle of the scroll port', () => {
    expect(isNowOutOfView({ lineTop: 500, scrollTop: 300, clientHeight: 600 })).toBe(false);
  });

  it('is out of view above the top margin and below the bottom margin', () => {
    expect(
      isNowOutOfView({
        lineTop: 10,
        scrollTop: 100 + NOW_OUT_OF_VIEW_MARGIN,
        clientHeight: 600,
      }),
    ).toBe(true);
    expect(
      isNowOutOfView({
        lineTop: 1000,
        scrollTop: 100,
        clientHeight: 600,
      }),
    ).toBe(true);
  });

  it('is not treated as out of view while the port has no height', () => {
    expect(isNowOutOfView({ lineTop: 500, scrollTop: 0, clientHeight: 0 })).toBe(false);
  });
});

describe('custom timeline scroll thumb', () => {
  it('stays hidden when there is nothing to scroll', () => {
    expect(
      computeScrollThumb({ scrollTop: 0, scrollHeight: 600, clientHeight: 600 }),
    ).toEqual({ visible: false, top: 0, ratio: 1 });
    expect(
      computeScrollThumb({ scrollTop: 0, scrollHeight: 400, clientHeight: 600 }),
    ).toEqual({ visible: false, top: 0, ratio: 1 });
  });

  it('maps scroll position into the remaining track with a minimum thumb ratio', () => {
    const atTop = computeScrollThumb({
      scrollTop: 0,
      scrollHeight: 1300,
      clientHeight: 600,
    });
    expect(atTop.visible).toBe(true);
    expect(atTop.ratio).toBeCloseTo(600 / 1300);
    expect(atTop.top).toBeCloseTo(0);

    const atBottom = computeScrollThumb({
      scrollTop: 700,
      scrollHeight: 1300,
      clientHeight: 600,
    });
    expect(atBottom.top).toBeCloseTo(600 * (1 - atBottom.ratio));

    const tiny = computeScrollThumb({
      scrollTop: 0,
      scrollHeight: 10000,
      clientHeight: 100,
    });
    expect(tiny.ratio).toBe(0.08);
  });
});
