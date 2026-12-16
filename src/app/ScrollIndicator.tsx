import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { computeScrollThumb, type ScrollThumbState } from './nowScroll';

/** How long the scrolling flag stays on after the last scroll event. */
export const SCROLL_SETTLE_MS = 500;

export interface ScrollIndicatorOptions {
  /** Skip observing when the paired rail is not mounted. */
  enabled?: boolean;
  /** Extra dependencies that re-measure the port (e.g. the now line moving). */
  deps?: readonly unknown[];
  /** Called after each throttled measurement with the observed container. */
  onMeasure?: (container: HTMLElement) => void;
}

export interface ScrollIndicatorState {
  thumb: ScrollThumbState;
  scrolling: boolean;
}

/**
 * Shared scroll-indicator measurement: rAF-throttled scroll/resize tracking
 * for the thumb geometry, plus a short settle flag so the thumb can fade back
 * after the person stops scrolling. Used by the Day timeline and the compact
 * Backlog rail so both follow the same arithmetic and event lifecycle.
 */
export function useScrollIndicator<T extends HTMLElement>(
  containerRef: RefObject<T | null>,
  { enabled = true, deps = [], onMeasure }: ScrollIndicatorOptions = {},
): ScrollIndicatorState {
  const [thumb, setThumb] = useState<ScrollThumbState>({
    visible: false,
    top: 0,
    ratio: 1,
  });
  const [scrolling, setScrolling] = useState(false);
  const onMeasureRef = useRef(onMeasure);
  onMeasureRef.current = onMeasure;

  useEffect(() => {
    if (!enabled) {
      setScrolling(false);
      setThumb({ visible: false, top: 0, ratio: 1 });
      return;
    }
    const container = containerRef.current;
    if (!container) return;

    let frame = 0;
    let settleTimer: number | null = null;

    const measure = () => {
      frame = 0;
      const { scrollTop, scrollHeight, clientHeight } = container;
      setThumb(computeScrollThumb({ scrollTop, scrollHeight, clientHeight }));
      onMeasureRef.current?.(container);
    };
    const scheduleMeasure = () => {
      if (frame) return;
      frame = requestAnimationFrame(measure);
    };
    const onScroll = () => {
      scheduleMeasure();
      setScrolling(true);
      if (settleTimer !== null) window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(() => {
        settleTimer = null;
        setScrolling(false);
      }, SCROLL_SETTLE_MS);
    };

    measure();
    container.addEventListener('scroll', onScroll, { passive: true });
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(scheduleMeasure);
      observer.observe(container);
    } else {
      window.addEventListener('resize', scheduleMeasure);
    }
    return () => {
      if (frame) cancelAnimationFrame(frame);
      if (settleTimer !== null) {
        window.clearTimeout(settleTimer);
        settleTimer = null;
        setScrolling(false);
      }
      container.removeEventListener('scroll', onScroll);
      observer?.disconnect();
      window.removeEventListener('resize', scheduleMeasure);
    };
  }, [containerRef, enabled, ...deps]);

  return { thumb, scrolling };
}

export interface ScrollRailProps {
  thumb: ScrollThumbState;
  /** `subtle` is the compact Backlog rail; `timeline` is the Day rail. */
  variant?: 'timeline' | 'subtle';
  /** True while the paired port is actively scrolling, to brighten the thumb. */
  scrolling?: boolean;
  /** Optional accessible label (the rail itself stays decorative/hidden). */
  label?: string;
  /** Replaces the default rail class (and derives `<stem>-thumb` for the thumb). */
  className?: string;
}

/** The aria-hidden custom rail and transform-driven thumb shared by the ports. */
export function ScrollRail({
  thumb,
  variant = 'timeline',
  scrolling = false,
  label,
  className,
}: ScrollRailProps) {
  const subtle = variant === 'subtle';
  const railClass = className ?? (subtle ? 'backlog-scroll-rail' : 'shell-scroll-rail');
  const thumbClass = className
    ? className.endsWith('-rail')
      ? `${className.slice(0, -'-rail'.length)}-thumb`
      : `${className}-thumb`
    : subtle
      ? 'backlog-scroll-thumb'
      : 'shell-scroll-thumb';
  return (
    <div
      className={railClass}
      aria-hidden="true"
      aria-label={label}
      data-visible={thumb.visible ? 'true' : 'false'}
      data-scrolling={scrolling ? 'true' : undefined}
    >
      <div
        className={thumbClass}
        style={{
          transform: `translateY(${thumb.top}px) scaleY(${thumb.ratio})`,
        }}
      />
    </div>
  );
}
