import { useEffect, useRef } from 'react';
import { animate, createAnimatable, stagger } from 'animejs';
import { dashboardHref, manualHref } from '../routes';
import { gsap, prefersFinePointer, prefersReducedMotion, SplitText, useGSAP } from './motion';

const HOURS = Array.from({ length: 25 }, (_, hour) => hour);

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

const TRUST_PILLS = [
  { label: '0 Cookies', tone: 'accent' },
  { label: 'Saved in Browser', tone: 'action' },
  { label: 'Works Offline', tone: 'action' },
] as const;

export function DraftingHero() {
  const heroRef = useRef<HTMLElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const taglineRef = useRef<HTMLSpanElement>(null);
  const crosshairRef = useRef<HTMLDivElement>(null);
  const glowRef = useRef<HTMLDivElement>(null);
  const slotRefs = useRef<Array<HTMLSpanElement | null>>([]);

  useGSAP(
    () => {
      const mm = gsap.matchMedia();
      mm.add('(prefers-reduced-motion: no-preference)', () => {
        const title = titleRef.current;
        if (!title) return undefined;
        const split = SplitText.create(title, {
          type: 'chars,words',
          charsClass: 'hero-char',
          wordsClass: 'hero-word',
          aria: 'none',
        });
        const tagline = taglineRef.current;
        const taglineSplit = tagline
          ? SplitText.create(tagline, {
              type: 'chars,words',
              charsClass: 'hero-tagline-char',
              wordsClass: 'hero-tagline-word',
              aria: 'none',
            })
          : null;
        const tl = gsap.timeline({ defaults: { ease: 'power3.out' } });
        tl.from(
          split.chars,
          {
            yPercent: 118,
            rotate: 5,
            opacity: 0,
            duration: 0.78,
            stagger: 0.027,
          },
          0.06,
        )
          .fromTo(
            '.hero-tagline-rule',
            { scaleX: 0, opacity: 0 },
            {
              scaleX: 1,
              opacity: 1,
              duration: 0.72,
              stagger: 0.05,
              ease: 'power2.out',
              clearProps: 'transform,opacity',
            },
            0.34,
          )
          .from(
            taglineSplit ? taglineSplit.chars : [],
            {
              y: 8,
              opacity: 0,
              duration: 0.54,
              stagger: 0.024,
              ease: 'power2.out',
              clearProps: 'transform,opacity',
            },
            0.4,
          )
          .fromTo(
            '.hero-tagline-sweep',
            { scaleX: 0, opacity: 0 },
            {
              scaleX: 1,
              opacity: 0.85,
              duration: 0.5,
              stagger: 0.06,
              ease: 'power2.out',
            },
            0.44,
          )
          .to(
            '.hero-tagline-sweep',
            {
              opacity: 0,
              duration: 0.32,
              stagger: 0.06,
              ease: 'power1.out',
              clearProps: 'transform,opacity',
            },
            0.86,
          )
          .from(
            '.hero-reveal',
            {
              y: 16,
              opacity: 0,
              duration: 0.62,
              stagger: 0.075,
              clearProps: 'transform,opacity',
            },
            0.22,
          )
          .from(
            '.hero-slot-dot',
            {
              scale: 0.4,
              opacity: 0,
              duration: 0.5,
              stagger: { each: 0.018, from: 'center' },
              ease: 'power2.out',
            },
            0.18,
          )
          .from(
            '.hero-crosshair',
            { opacity: 0, duration: 0.9, ease: 'power1.out' },
            0.1,
          );
        return () => {
          tl.kill();
          taglineSplit?.revert();
          split.revert();
        };
      });
      return () => mm.revert();
    },
    { scope: heroRef },
  );

  useEffect(() => {
    const hero = heroRef.current;
    const canvas = canvasRef.current;
    if (!hero || !canvas) return undefined;
    if (!prefersFinePointer() || prefersReducedMotion()) return undefined;

    const crosshair = crosshairRef.current
      ? createAnimatable(crosshairRef.current, {
          x: 0,
          y: 0,
          rotate: 0,
          ease: 'out(3)',
          duration: 550,
        })
      : null;
    const glow = glowRef.current
      ? createAnimatable(glowRef.current, {
          x: 0,
          y: 0,
          ease: 'out(2)',
          duration: 480,
        })
      : null;

    const rect = () => hero.getBoundingClientRect();
    const initialRect = rect();
    glow?.x?.(initialRect.width / 2);
    glow?.y?.(initialRect.height * 0.46);

    let lastHour = -1;
    let started = false;
    const slotDots = () =>
      slotRefs.current
        .map((slot) => slot?.querySelector<HTMLElement>('.hero-slot-dot') ?? null)
        .filter((dot): dot is HTMLElement => dot !== null);

    const lightSlots = (hour: number) => {
      slotRefs.current.forEach((slot, index) => {
        if (!slot) return;
        const distance = Math.abs(index - hour);
        slot.classList.toggle('is-lit', distance <= 1);
        slot.classList.toggle('is-near', distance === 2);
      });
    };

    const ripple = (hour: number, strength: number) => {
      const dots = slotDots();
      if (dots.length === 0) return;
      const ordered = dots
        .map((dot, index) => ({ dot, distance: Math.abs(index - hour) }))
        .sort((a, b) => a.distance - b.distance)
        .map((entry) => entry.dot);
      animate(ordered, {
        scale: [1, strength, 1],
        duration: strength > 1.5 ? 720 : 460,
        delay: stagger(strength > 1.5 ? 26 : 34),
        ease: 'out(3)',
      });
    };

    const pointFromEvent = (event: PointerEvent | MouseEvent) => {
      const bounds = rect();
      const x = event.clientX - bounds.left;
      const y = event.clientY - bounds.top;
      return {
        x,
        y,
        nx: x / bounds.width - 0.5,
        ny: y / bounds.height - 0.5,
        hour: clamp(Math.round((x / bounds.width) * 24), 0, 24),
      };
    };

    const onMove = (event: PointerEvent) => {
      const point = pointFromEvent(event);
      crosshair?.x?.(point.nx * 30);
      crosshair?.y?.(point.ny * 20);
      crosshair?.rotate?.(point.nx * 12);
      glow?.x?.(point.x);
      glow?.y?.(point.y);
      if (point.hour !== lastHour) {
        lastHour = point.hour;
        lightSlots(point.hour);
        if (started) ripple(point.hour, 1.4);
        started = true;
      }
    };

    const onLeave = () => {
      lastHour = -1;
      started = false;
      slotRefs.current.forEach((slot) => {
        slot?.classList.remove('is-lit', 'is-near');
      });
      crosshair?.x?.(0);
      crosshair?.y?.(0);
      crosshair?.rotate?.(0);
      const bounds = rect();
      glow?.x?.(bounds.width / 2);
      glow?.y?.(bounds.height * 0.46);
    };

    const onClick = (event: MouseEvent) => {
      const point = pointFromEvent(event);
      lightSlots(point.hour);
      lastHour = point.hour;
      ripple(point.hour, 2.1);
      glow?.x?.(point.x);
      glow?.y?.(point.y);
    };

    hero.addEventListener('pointermove', onMove);
    hero.addEventListener('pointerleave', onLeave);
    canvas.addEventListener('click', onClick);

    return () => {
      hero.removeEventListener('pointermove', onMove);
      hero.removeEventListener('pointerleave', onLeave);
      canvas.removeEventListener('click', onClick);
      crosshair?.revert();
      glow?.revert();
    };
  }, []);

  return (
    <section className="hero" ref={heroRef} aria-labelledby="landing-title">
      <div className="hero-canvas" ref={canvasRef} aria-hidden="true">
        <div className="hero-grid" />
        <div className="hero-glow" ref={glowRef} />
        <div className="hero-frame">
          <span className="hero-frame-tag hero-frame-tag-left">Sheet 01 · Day grid · 24h</span>
          <span className="hero-frame-tag hero-frame-tag-right">Local-first · Zero cloud</span>
        </div>
        <div className="hero-crosshair" ref={crosshairRef}>
          <span className="crosshair-line crosshair-line-h" />
          <span className="crosshair-line crosshair-line-v" />
          <span className="crosshair-ring" />
          <svg className="crosshair-compass" viewBox="0 0 48 48">
            <circle cx="24" cy="24" r="21" fill="none" stroke="currentColor" strokeWidth="1" />
            <path d="M24 5 L27.5 24 L24 43 L20.5 24 Z" fill="none" stroke="currentColor" strokeWidth="1" />
            <path d="M24 8 L26 22 L24 24 Z" fill="currentColor" />
            <circle cx="24" cy="24" r="1.8" fill="currentColor" />
          </svg>
        </div>
        <div className="hero-slots">
          {HOURS.map((hour) => (
            <span
              className="hero-slot"
              key={hour}
              ref={(element) => {
                slotRefs.current[hour] = element;
              }}
            >
              <span className="hero-slot-dot" />
              <span className="hero-slot-label">
                {hour % 3 === 0 ? String(hour).padStart(2, '0') : ''}
              </span>
            </span>
          ))}
        </div>
      </div>

      <div className="hero-content">
        <div className="hero-reveal hero-eyebrow-row">
          <p className="landing-eyebrow">PPBoard · Local-first · Zero cookies · Works offline</p>
          <span className="hero-sheet-code">Daily desk · 00:00–24:00</span>
        </div>
        <h1
          id="landing-title"
          className="landing-title"
          ref={titleRef}
          aria-label="Personal Productivity Board."
        >
          Personal Productivity Board.
        </h1>
        <p className="hero-tagline">
          <span className="hero-tagline-rule" aria-hidden="true">
            <span className="hero-tagline-sweep" />
          </span>
          <span className="hero-tagline-text" ref={taglineRef}>
            Your quiet desk.
          </span>
          <span className="hero-tagline-rule" aria-hidden="true">
            <span className="hero-tagline-sweep" />
          </span>
        </p>
        <p className="landing-lead hero-reveal">
          A time-blocked schedule, backlog, notes and an honest event log — all on this device,
          in this browser. No account. No cloud. No tracking.
        </p>
        <div className="landing-actions hero-reveal">
          <a className="landing-cta motion-press" href={dashboardHref()}>
            Open Dashboard
            <span aria-hidden="true">→</span>
          </a>
          <a className="landing-secondary" href={manualHref()}>
            Interactive Manual
          </a>
        </div>
        <ul className="trust-pills hero-reveal" aria-label="At a glance">
          {TRUST_PILLS.map((pill) => (
            <li className="trust-pill" key={pill.label} data-tone={pill.tone}>
              <span className="trust-pill-mark" aria-hidden="true" />
              {pill.label}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
