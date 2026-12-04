import type { ReactNode } from 'react';
import type { DayBlock } from './api';

export const DAY_START_HOUR = 5;
export const DAY_END_HOUR = 24;
export const HOUR_HEIGHT = 54;
export const VISIBLE_MINUTES = (DAY_END_HOUR - DAY_START_HOUR) * 60;

const HOURS = Array.from(
  { length: DAY_END_HOUR - DAY_START_HOUR + 1 },
  (_, index) => DAY_START_HOUR + index,
);

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * Wall-clock label for a minute offset from the start of the day. Offsets past
 * 24:00 belong to the small hours of the next calendar date and wrap to 00:xx.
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
      style={{ height: VISIBLE_MINUTES * (HOUR_HEIGHT / 60) }}
      role="group"
      aria-label="Day schedule"
    >
      <div className="hour-lines">
        {HOURS.map((hour) => (
          <div
            key={hour}
            className="hour-rule"
            style={
              hour === DAY_END_HOUR
                ? { bottom: 0 }
                : { top: (hour - DAY_START_HOUR) * HOUR_HEIGHT }
            }
          >
            {hour < DAY_END_HOUR ? (
              <span className="hour-label">{pad2(hour)}:00</span>
            ) : null}
          </div>
        ))}
      </div>

      <div className="block-layer">
        {blocks.map((block) => {
          const start = Math.max(0, Math.min(block.startMin, VISIBLE_MINUTES));
          const end = Math.max(start, Math.min(block.endMin, VISIBLE_MINUTES));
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
