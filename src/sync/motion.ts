import {
  animate,
  createDrawable,
  createTimeline,
  stagger,
  type DrawableSVGGeometry,
} from 'animejs';

/**
 * `/sync`-only motion helpers built on anime.js v5 module exports.
 *
 * Rules:
 * - Every helper is a no-op without a browser DOM (SSR / tests).
 * - Every helper returns an idempotent cleanup that cancels running
 *   animations and restores static, visible styles.
 * - Static CSS/DOM is always the visible resting state; animation only
 *   adjusts compositor-friendly properties (`opacity`, `transform`,
 *   SVG `draw`) and resets them when done or interrupted.
 * - `prefers-reduced-motion` keeps only gentle opacity feedback.
 */

export type MotionCleanup = () => void;

/**
 * Authored `/sync` choreography scale, centralised here. `src/ui/tokens.css`
 * is intentionally untouched so the frozen dashboard bundle stays at 299,994
 * B gzip; the shorter feedback beats match the token scale (140–280ms) while
 * the focal link-up draw gets the one longer authored beat (520ms).
 */
const MOTION_TIMING = {
  handshakeDraw: 520,
  handshakeRing: 420,
  handshakeNode: 360,
  handshakeDelay: 70,
  handshakeReduced: 180,
  settleRing: 360,
  settleNode: 320,
  settleText: 280,
  settleDelay: 40,
  settleReduced: 220,
  pulseDuration: 1180,
  pulseStagger: 90,
  pulseLoopDelay: 280,
  phraseDuration: 240,
  phraseReducedDuration: 180,
  phraseStagger: 10,
  phraseLift: 4,
  easeExpoOut: 'outExpo',
  easeInOutSine: 'inOutSine',
  easeOutQuad: 'outQuad',
} as const;

const NOOP: MotionCleanup = () => {};

function hasDom(): boolean {
  return typeof window !== 'undefined' && typeof document !== 'undefined';
}

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function safeCancel(animation: { cancel?: () => unknown } | null | undefined): void {
  if (!animation || typeof animation.cancel !== 'function') return;
  try {
    animation.cancel();
  } catch {
    // ignore cancellation errors
  }
}

function findMatch<T extends Element>(
  root: ParentNode,
  selector: string,
  attribute: string,
  value: string,
): T | null {
  const matches = root.querySelectorAll<T>(selector);
  for (const element of matches) {
    if (element.getAttribute(attribute) === value) return element;
  }
  return null;
}

function clearMotionStyle(element: Element | null | undefined): void {
  if (!element) return;
  const styled = element as HTMLElement | SVGElement;
  if (!styled.style) return;
  styled.style.removeProperty('opacity');
  styled.style.removeProperty('transform');
  styled.style.removeProperty('transform-origin');
}

function resetDrawable(edge: Element | null | undefined): void {
  if (!edge) return;
  edge.removeAttribute('pathLength');
  edge.removeAttribute('draw');
  edge.removeAttribute('stroke-dasharray');
  edge.removeAttribute('stroke-dashoffset');
  const styled = edge as SVGElement;
  if (styled.style) {
    styled.style.removeProperty('draw');
    styled.style.removeProperty('stroke-dasharray');
    styled.style.removeProperty('stroke-dashoffset');
    styled.style.removeProperty('stroke-linecap');
  }
}

/**
 * Focal moment: a newly joined peer's curved encrypted channel draws in from
 * the relay hub (520ms expo ease-out), the relay ring pulses once, and the
 * joined node settles from 0.94 to 1 (never from 0). Caller must skip this on
 * first paint and pass only genuinely new peer device IDs.
 */
export function animatePairHandshake(
  svg: SVGSVGElement | null | undefined,
  joinedDeviceIds: readonly string[],
): MotionCleanup {
  if (
    !svg ||
    joinedDeviceIds.length === 0 ||
    !hasDom() ||
    typeof svg.querySelectorAll !== 'function'
  ) {
    return NOOP;
  }

  const ids = [...new Set(joinedDeviceIds)];
  const nodes = ids
    .map((id) => findMatch<SVGGElement>(svg, '[data-sync-node]', 'data-sync-node', id))
    .filter((node): node is SVGGElement => node !== null);
  const edges = ids
    .map((id) => findMatch<SVGPathElement>(svg, 'path[data-sync-edge]', 'data-sync-edge', id))
    .filter((edge): edge is SVGPathElement => edge !== null);
  if (nodes.length === 0 && edges.length === 0) return NOOP;

  const hubRing = svg.querySelector<SVGCircleElement>('.sync-graph-hub-ring');
  const reduced = prefersReducedMotion();
  const drawables: DrawableSVGGeometry[] = [];
  const targets: Array<{ readonly node: SVGGElement; readonly body: SVGGElement | null }> =
    nodes.map((node) => ({
      node,
      body: node.querySelector<SVGGElement>('.sync-graph-node-body'),
    }));

  let timeline: ReturnType<typeof createTimeline> | null = null;
  let cleaned = false;

  const restore = (): void => {
    for (const edge of edges) resetDrawable(edge);
    for (const target of targets) {
      clearMotionStyle(target.node);
      clearMotionStyle(target.body);
    }
    clearMotionStyle(hubRing);
    drawables.length = 0;
  };

  try {
    timeline = createTimeline({
      defaults: { ease: MOTION_TIMING.easeExpoOut },
      onComplete: () => {
        restore();
      },
    });

    if (reduced) {
      // Reduced motion: brief opacity settle only, no spatial movement or draw.
      for (const target of targets) {
        timeline.add(
          target.body ?? target.node,
          { opacity: [0.72, 1], duration: MOTION_TIMING.handshakeReduced },
          0,
        );
      }
      if (hubRing) {
        timeline.add(
          hubRing,
          { opacity: [0.72, 1], duration: MOTION_TIMING.handshakeReduced },
          0,
        );
      }
    } else {
      for (const edge of edges) {
        try {
          const created = createDrawable(edge, 0, 0)[0];
          if (!created) {
            resetDrawable(edge);
            continue;
          }
          created.setAttribute('draw', '0 0');
          drawables.push(created);
          timeline.add(
            created,
            {
              draw: '0 1',
              duration: MOTION_TIMING.handshakeDraw,
              ease: MOTION_TIMING.easeExpoOut,
            },
            0,
          );
        } catch {
          resetDrawable(edge);
        }
      }

      if (hubRing) {
        timeline.add(
          hubRing,
          {
            scale: [1, 1.05, 1],
            opacity: [1, 0.72, 1],
            duration: MOTION_TIMING.handshakeRing,
            ease: MOTION_TIMING.easeInOutSine,
          },
          MOTION_TIMING.handshakeDelay,
        );
      }

      for (const target of targets) {
        timeline.add(
          target.node,
          { opacity: [0.7, 1], duration: MOTION_TIMING.handshakeNode },
          MOTION_TIMING.handshakeDelay,
        );
        if (target.body) {
          timeline.add(
            target.body,
            { scale: [0.94, 1], duration: MOTION_TIMING.handshakeNode },
            MOTION_TIMING.handshakeDelay,
          );
        }
      }
    }
  } catch {
    safeCancel(timeline);
    restore();
    return NOOP;
  }

  return () => {
    if (cleaned) return;
    cleaned = true;
    safeCancel(timeline);
    restore();
  };
}

/**
 * State indication: smooth directional packet pulses along the active
 * channels toward/from the relay hub. Only runs while `state === 'syncing'`;
 * the returned cleanup stops every loop, detaches visibility pausing, and
 * hides/resets the packets. Packet movement is compositor-only
 * (`transform: translate(...)`) while the circles stay fixed at `cx=0 cy=0`.
 */
export function startSyncPulse(
  svg: SVGSVGElement | null | undefined,
  currentDeviceId: string | null | undefined,
): MotionCleanup {
  if (!svg || !hasDom() || typeof svg.querySelectorAll !== 'function') return NOOP;

  const packets = Array.from(
    svg.querySelectorAll<SVGCircleElement>('circle.sync-graph-packet'),
  );
  if (packets.length === 0) return NOOP;

  const allEdges = Array.from(
    svg.querySelectorAll<SVGPathElement>('path.sync-graph-edge[data-sync-edge]'),
  );
  if (allEdges.length === 0) return NOOP;

  const currentEdge = currentDeviceId
    ? allEdges.find((edge) => edge.getAttribute('data-sync-edge') === currentDeviceId)
    : undefined;
  const orderedEdges = currentEdge
    ? [currentEdge, ...allEdges.filter((edge) => edge !== currentEdge)]
    : allEdges;

  const resetPackets = (): void => {
    for (const packet of packets) {
      clearMotionStyle(packet);
    }
  };

  // Reduced motion: state stays legible via the syncing edge/node colour;
  // no looping spatial packet movement.
  if (prefersReducedMotion()) {
    resetPackets();
    return NOOP;
  }

  const animations: Array<ReturnType<typeof animate>> = [];
  const usedPackets = new Set<SVGCircleElement>();
  let cleaned = false;

  try {
    orderedEdges.forEach((edge, index) => {
      const edgeId = edge.getAttribute('data-sync-edge') ?? '';
      const packet =
        packets.find(
          (candidate) =>
            !usedPackets.has(candidate) && candidate.getAttribute('data-sync-packet') === edgeId,
        ) ?? packets.find((candidate) => !usedPackets.has(candidate));
      if (!packet) return;
      usedPackets.add(packet);

      const length =
        typeof edge.getTotalLength === 'function' ? edge.getTotalLength() : Number.NaN;
      if (!Number.isFinite(length) || length <= 0) return;

      const place = (progress: number): void => {
        if (cleaned) return;
        const safe = Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : 0;
        try {
          const point = edge.getPointAtLength(safe * length);
          packet.style.transform = `translate(${point.x.toFixed(2)}px, ${point.y.toFixed(2)}px)`;
        } catch {
          // Geometry unavailable; leave the packet hidden.
        }
      };

      const state = { progress: 0 };
      place(0);
      packet.style.opacity = '1';

      const animation = animate(state, {
        progress: 1,
        duration: MOTION_TIMING.pulseDuration,
        delay: index * MOTION_TIMING.pulseStagger,
        loop: true,
        loopDelay: MOTION_TIMING.pulseLoopDelay,
        ease: MOTION_TIMING.easeInOutSine,
        onUpdate: () => place(state.progress),
      });
      animations.push(animation);
    });
  } catch {
    for (const animation of animations) safeCancel(animation);
    resetPackets();
    return NOOP;
  }

  const setPaused = (paused: boolean): void => {
    for (const animation of animations) {
      try {
        if (paused) animation.pause();
        else animation.resume();
      } catch {
        // ignore pause/resume errors
      }
    }
  };
  const onVisibilityChange = (): void => {
    if (!cleaned) setPaused(document.hidden === true);
  };

  let detachVisibility: MotionCleanup = NOOP;
  if (typeof document !== 'undefined') {
    onVisibilityChange();
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange);
      detachVisibility = () => {
        if (typeof document.removeEventListener === 'function') {
          document.removeEventListener('visibilitychange', onVisibilityChange);
        }
      };
    }
  }

  return () => {
    if (cleaned) return;
    cleaned = true;
    detachVisibility();
    for (const animation of animations) safeCancel(animation);
    resetPackets();
  };
}

/**
 * Quiet confirmation when `syncing` becomes `synced`: one gentle pulse on the
 * relay hub / current-node ring plus a 280ms opacity cross-settle on the
 * updated `Last synced` text. Never called on first paint.
 */
export function playSyncedSettle(
  svg: SVGSVGElement | null | undefined,
  timestampEl: HTMLElement | null | undefined,
): MotionCleanup {
  if (!hasDom()) return NOOP;
  const hasSvg = Boolean(svg && typeof svg.querySelectorAll === 'function');
  if (!hasSvg && !timestampEl) return NOOP;

  const root = hasSvg ? svg! : null;
  const hubRing = root?.querySelector<SVGCircleElement>('.sync-graph-hub-ring') ?? null;
  const currentState =
    root?.querySelector<SVGCircleElement>(
      '.sync-graph-node-current .sync-graph-node-state',
    ) ??
    root?.querySelector<SVGCircleElement>(
      '.sync-graph-node[data-current="true"] .sync-graph-node-state',
    ) ??
    null;
  const reduced = prefersReducedMotion();

  let timeline: ReturnType<typeof createTimeline> | null = null;
  let cleaned = false;

  const restore = (): void => {
    clearMotionStyle(hubRing);
    clearMotionStyle(currentState);
    clearMotionStyle(timestampEl);
  };

  try {
    timeline = createTimeline({
      defaults: { ease: MOTION_TIMING.easeOutQuad },
      onComplete: () => {
        restore();
      },
    });

    if (reduced) {
      if (hubRing) {
        timeline.add(
          hubRing,
          { opacity: [0.68, 1], duration: MOTION_TIMING.settleReduced },
          0,
        );
      }
      if (currentState) {
        timeline.add(
          currentState,
          { opacity: [0.68, 1], duration: MOTION_TIMING.settleReduced },
          0,
        );
      }
      if (timestampEl) {
        timeline.add(
          timestampEl,
          { opacity: [0.62, 1], duration: MOTION_TIMING.settleText },
          0,
        );
      }
    } else {
      if (hubRing) {
        timeline.add(
          hubRing,
          {
            scale: [1, 1.07, 1],
            opacity: [1, 0.72, 1],
            duration: MOTION_TIMING.settleRing,
            ease: MOTION_TIMING.easeInOutSine,
          },
          0,
        );
      }
      if (currentState) {
        timeline.add(
          currentState,
          {
            scale: [1, 1.16, 1],
            opacity: [1, 0.7, 1],
            duration: MOTION_TIMING.settleNode,
            ease: MOTION_TIMING.easeInOutSine,
          },
          0,
        );
      }
      if (timestampEl) {
        timeline.add(
          timestampEl,
          { opacity: [0.45, 1], duration: MOTION_TIMING.settleText },
          MOTION_TIMING.settleDelay,
        );
      }
    }
  } catch {
    safeCancel(timeline);
    restore();
    return NOOP;
  }

  return () => {
    if (cleaned) return;
    cleaned = true;
    safeCancel(timeline);
    restore();
  };
}

/**
 * Explicit user action: reveal the 24-word recovery phrase with a gentle
 * word-by-word stagger (`stagger(10)`, 24 words => last delay 230ms).
 * Reduced motion uses a clean opacity fade only. Final state is always
 * opacity 1; completion and cleanup both restore static visible words.
 */
export function revealRecoveryWords(
  container: HTMLElement | null | undefined,
): MotionCleanup {
  if (!container || !hasDom() || typeof container.querySelectorAll !== 'function') {
    return NOOP;
  }

  const words = Array.from(container.querySelectorAll<HTMLElement>('.sync-phrase-word'));
  if (words.length === 0) return NOOP;

  const reduced = prefersReducedMotion();
  let animation: ReturnType<typeof animate> | null = null;
  let cleaned = false;

  const restore = (): void => {
    for (const word of words) {
      clearMotionStyle(word);
    }
  };

  try {
    // Apply the initial frame synchronously (called from useLayoutEffect) so
    // the first painted frame is already the start state, never a flash.
    for (const word of words) {
      word.style.opacity = '0';
      if (reduced) word.style.removeProperty('transform');
      else word.style.transform = `translateY(${MOTION_TIMING.phraseLift}px)`;
    }

    animation = reduced
      ? animate(words, {
          opacity: [0, 1],
          duration: MOTION_TIMING.phraseReducedDuration,
          delay: stagger(MOTION_TIMING.phraseStagger),
          ease: MOTION_TIMING.easeOutQuad,
          onComplete: restore,
        })
      : animate(words, {
          opacity: [0, 1],
          translateY: [MOTION_TIMING.phraseLift, 0],
          duration: MOTION_TIMING.phraseDuration,
          delay: stagger(MOTION_TIMING.phraseStagger),
          ease: MOTION_TIMING.easeOutQuad,
          onComplete: restore,
        });
  } catch {
    restore();
    return NOOP;
  }

  return () => {
    if (cleaned) return;
    cleaned = true;
    safeCancel(animation);
    restore();
  };
}
