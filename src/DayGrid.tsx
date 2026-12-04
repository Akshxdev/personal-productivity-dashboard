import type { ReactNode } from 'react';
import { DAY_START_HOUR, MINUTES_PER_DAY } from '../service/day.mjs';
import type { DayBlock } from './api';

export const HOUR_HEIGHT = 54;
export const GRID_HEIGHT = MINUTES_PER_DAY * (HOUR_HEIGHT / 60);

// One rule per hour, plus the closing rule at 05:00 the next morning.
const HOUR_OFFSETS = Array.from({ length: MINUTES_PER_DAY / 60 + 1 }, (_, index) => index);

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * Wall-clock label for a minute offset from the start of the day. Offsets past
 * 24:00 belong to the small hours of the next calendar date and wrap to 00:xx.
 * Placement is never wrapped: the offset is the distance down the grid.
 */
export function formatDayMinutes(minutesSinceDayStart: number): string {
  const absolute = DAY_START_HOUR * 60 + Math.floor(minutesSinceDayStart);
  const hours = Math.floor(absolute / 60) % 24;
  const minutes = absolute % 60;
  return `${pad2(hours)}:${pad2(minutes)}`;
}

export interface DayGridProps {
  /** Blocks for the displayed day. Empty for now: the plan write path lands later. */
  blocks: readonly DayBlock[];
  /** Overlays pinned to the grid coordinates, such as the now line. */
  children?: ReactNode;
}

export function DayGrid({ blocks, children }: DayGridProps) {
  return (
    <div
      className="day-grid"
      style={{ height: GRID_HEIGHT }}
      role="group"
      aria-label="Day schedule"
    >
      <div className="hour-lines">
        {HOUR_OFFSETS.map((offset) => {
          const hour = DAY_START_HOUR + offset;
          return (
            <div
              key={offset}
              className="hour-rule"
              style={
                offset === HOUR_OFFSETS.length - 1
                  ? { bottom: 0 }
                  : { top: offset * HOUR_HEIGHT }
              }
            >
              {offset < HOUR_OFFSETS.length - 1 ? (
                <span className="hour-label">{pad2(hour % 24)}:00</span>
              ) : null}
            </div>
          );
        })}
      </div>

      <div className="block-layer">
        {blocks.map((block) => {
          // The day is 05:00 to 05:00: a 23:00–01:00 block runs past 24:00
          // down the grid instead of wrapping to the top.
          const start = block.startMin;
          const end = Math.max(start, block.endMin);
          const height = Math.max(18, ((end - start) / 60) * HOUR_HEIGHT - 4);

          return (
            <article
              key={block.id}
              className="block"
              style={{ top: (start / 60) * HOUR_HEIGHT, height }}
            >
              <h2 className="block-title">{block.title}</h2>
              <p className="block-time">
                {formatDayMinutes(block.startMin)} – {formatDayMinutes(block.endMin)}
              </p>
            </article>
          );
        })}
      </div>

      {children}
    </div>
  );
}
