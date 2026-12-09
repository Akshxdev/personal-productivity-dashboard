import { MINUTES_PER_DAY } from '../service/day.mjs';
import { HOUR_HEIGHT, formatDayMinutes } from './DayGrid';

export interface NowLineProps {
  /** Minutes since midnight of the displayed day; fractional values are allowed. */
  minutes: number;
}

/**
 * The one moving thing on the page. The full day is on the grid — 00:00 to
 * 24:00 — so any minute in [0, 1440) has a place to sit.
 */
export function NowLine({ minutes }: NowLineProps) {
  if (!Number.isFinite(minutes) || minutes < 0 || minutes >= MINUTES_PER_DAY) {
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
