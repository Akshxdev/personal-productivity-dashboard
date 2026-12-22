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

const CLOSE_DELAY_MS = 120;
const VIEWPORT_MARGIN = 12;
const TIP_GAP = 8;

export interface InfoTipProps {
  /** Short plain-English topic name used in `aria-label="About <topic>"`. */
  readonly topic: string;
  /** Concise 1–2 sentence clarification rendered inside the tooltip panel. */
  readonly children: ReactNode;
  readonly className?: string;
}

/**
 * Accessible hover / focus / tap toggletip (WCAG 1.4.13).
 *
 * - Hovering the trigger or moving the pointer onto the panel keeps it open.
 * - Keyboard focus opens it without stealing focus.
 * - Click/tap toggles it open on touch devices and desktop alike.
 * - Escape, blur, pointer leave, or outside click dismisses cleanly.
 */
export function InfoTip({ topic, children, className }: InfoTipProps) {
  const tipId = useId();
  const [hoverOpen, setHoverOpen] = useState(false);
  const [focusOpen, setFocusOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [coords, setCoords] = useState<CSSProperties | null>(null);

  const wrapRef = useRef<HTMLSpanElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const tipRef = useRef<HTMLSpanElement | null>(null);
  const pointerDownRef = useRef(false);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const open = !dismissed && (pinned || hoverOpen || focusOpen);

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
      setHoverOpen(false);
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
      setPinned(false);
      setHoverOpen(false);
      setFocusOpen(false);
      setDismissed(true);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (wrapRef.current?.contains(event.target as Node)) return;
      setPinned(false);
      setHoverOpen(false);
      setFocusOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [open]);

  const handlePointerEnter = () => {
    clearCloseTimer();
    setDismissed(false);
    setHoverOpen(true);
  };

  const handlePointerLeave = () => {
    scheduleHoverClose();
  };

  const handleFocus = () => {
    if (pointerDownRef.current) return;
    setDismissed(false);
    setFocusOpen(true);
  };

  const handleBlur = () => {
    setFocusOpen(false);
    setDismissed(false);
  };

  const handleClick = () => {
    pointerDownRef.current = false;
    clearCloseTimer();
    if (open && (pinned || !hoverOpen || focusOpen)) {
      setPinned(false);
      setHoverOpen(false);
      setFocusOpen(false);
      setDismissed(true);
    } else {
      setDismissed(false);
      setPinned(true);
    }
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
        aria-describedby={open ? tipId : undefined}
        onPointerDown={() => {
          pointerDownRef.current = true;
        }}
        onPointerUp={() => {
          pointerDownRef.current = false;
        }}
        onPointerCancel={() => {
          pointerDownRef.current = false;
        }}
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
