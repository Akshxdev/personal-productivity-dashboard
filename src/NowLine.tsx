import { HOUR_HEIGHT, VISIBLE_MINUTES, formatDayMinutes } from './DayGrid';

export interface NowLineProps {
  /** Minutes since 05:00 of the displayed day; fractional values are allowed. */
  minutes: number;
}

/**
 * The one moving thing on the page. It renders nothing when the clock is
 * outside the visible grid (00:00–05:00 is the tail of the day, past 24:00).
 */
export function NowLine({ minutes }: NowLineProps) {
  if (!Number.isFinite(minutes) || minutes < 0 || minutes > VISIBLE_MINUTES) {
    return null;
  }

  return (
    <div
      className="now-line"
      style={{ top: (minutes / 60) * HOUR_HEIGHT }}
      aria-hidden="true"
    >
      <span className="now-line-tab">{formatDayMinutes(minutes)}</span>
    </div>
  );
}
