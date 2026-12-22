import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { InfoIcon } from './SyncIcons';

const useIsoLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

const CLOSE_DELAY_MS = 240;
const VIEWPORT_MARGIN = 12;
const TIP_GAP = 8;

type TipMode = 'closed' | 'hover' | 'focus' | 'pinned';

export interface InfoTipProps {
  /** Short plain-English topic name used in `aria-label="About <topic>"`. */
  readonly topic: string;
  /** Concise 1–2 sentence clarification rendered inside the tooltip panel. */
  readonly children: ReactNode;
  readonly className?: string;
}

/**
 * Accessible hover / focus / tap toggletip (WCAG 1.4.13 + Modern Web Guidance).
 *
 * - Uses the toggletip ARIA model (`aria-expanded` on trigger, `role="tooltip"`
 *   on the adjacent panel, never conflicting `aria-describedby`).
 * - Hovering the trigger or moving the pointer across the bridged gap onto the
 *   panel keeps it open without vanishing.
 * - Keyboard focus opens it without stealing focus; Escape, blur, pointer leave,
 *   or outside click dismisses cleanly.
 */
export function InfoTip({ topic, children, className }: InfoTipProps) {
  const tipId = useId();
  const [mode, setMode] = useState<TipMode>('closed');
  const [coords, setCoords] = useState<CSSProperties | null>(null);

  const wrapRef = useRef<HTMLSpanElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const tipRef = useRef<HTMLSpanElement | null>(null);
  const pointerDownRef = useRef(false);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const open = mode !== 'closed';

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const scheduleHoverClose = useCallback(() => {
    clearCloseTimer();
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      setMode((current) => (current === 'hover' ? 'closed' : current));
    }, CLOSE_DELAY_MS);
  }, [clearCloseTimer]);

  useEffect(() => () => clearCloseTimer(), [clearCloseTimer]);

  const updatePosition = useCallback(() => {
    if (typeof window === 'undefined') return;
    const trigger = triggerRef.current;
    const tip = tipRef.current;
    if (!trigger || !tip) return;
    const triggerRect = trigger.getBoundingClientRect();
    const tipRect = tip.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    const centeredLeft = triggerRect.left + triggerRect.width / 2 - tipRect.width / 2;
    const maxLeft = Math.max(VIEWPORT_MARGIN, vw - tipRect.width - VIEWPORT_MARGIN);
    const left = Math.min(Math.max(VIEWPORT_MARGIN, centeredLeft), maxLeft);

    const belowTop = triggerRect.bottom + TIP_GAP;
    const aboveTop = triggerRect.top - tipRect.height - TIP_GAP;
    const top =
      belowTop + tipRect.height <= vh - VIEWPORT_MARGIN || aboveTop < VIEWPORT_MARGIN
        ? Math.min(belowTop, Math.max(VIEWPORT_MARGIN, vh - tipRect.height - VIEWPORT_MARGIN))
        : aboveTop;

    setCoords({ left: `${Math.round(left)}px`, top: `${Math.round(top)}px` });
  }, []);

  useIsoLayoutEffect(() => {
    if (!open) {
      setCoords(null);
      return undefined;
    }
    updatePosition();
    const onReposition = () => updatePosition();
    window.addEventListener('resize', onReposition);
    window.addEventListener('scroll', onReposition, true);
    return () => {
      window.removeEventListener('resize', onReposition);
      window.removeEventListener('scroll', onReposition, true);
    };
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      clearCloseTimer();
      setMode('closed');
    };
    const onPointerDown = (event: PointerEvent) => {
      if (wrapRef.current?.contains(event.target as Node)) return;
      clearCloseTimer();
      setMode('closed');
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [open, clearCloseTimer]);

  const handlePointerEnter = () => {
    clearCloseTimer();
    setMode((current) => (current === 'closed' ? 'hover' : current));
  };

  const handlePointerLeave = () => {
    if (mode === 'hover') {
      scheduleHoverClose();
    }
  };

  const handlePointerDown = () => {
    pointerDownRef.current = true;
    const clear = () => {
      pointerDownRef.current = false;
    };
    window.addEventListener('pointerup', clear, { once: true });
    window.addEventListener('pointercancel', clear, { once: true });
  };

  const handleFocus = () => {
    if (pointerDownRef.current) return;
    clearCloseTimer();
    setMode((current) => (current === 'pinned' ? 'pinned' : 'focus'));
  };

  const handleBlur = () => {
    setMode((current) => (current === 'focus' ? 'closed' : current));
  };

  const handleClick = () => {
    pointerDownRef.current = false;
    clearCloseTimer();
    // Clicking while hovered pins it open (MWG toggletip rule: hover often
    // opens before click arrives); clicking while pinned or keyboard-focused
    // toggles cleanly closed.
    setMode((current) => (current === 'pinned' || current === 'focus' ? 'closed' : 'pinned'));
  };

  const wrapClass = className ? `sync-infotip ${className}` : 'sync-infotip';

  return (
    <span
      ref={wrapRef}
      className={wrapClass}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
    >
      <button
        ref={triggerRef}
        type="button"
        className="sync-infotip-trigger"
        aria-label={`About ${topic}`}
        aria-expanded={open}
        onPointerDown={handlePointerDown}
        onFocus={handleFocus}
        onBlur={handleBlur}
        onClick={handleClick}
      >
        <InfoIcon className="sync-infotip-icon" />
      </button>
      {open ? (
        <span
          ref={tipRef}
          id={tipId}
          role="tooltip"
          className="sync-infotip-panel"
          style={coords ?? { visibility: 'hidden' }}
        >
          {children}
        </span>
      ) : null}
    </span>
  );
}
