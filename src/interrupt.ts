import type { InterruptResolution, InterruptionPrompt } from './api';
import { formatWindow } from './time';

/**
 * The words the interruption sheet uses. The service decides what each answer
 * writes; this module only says what the person is choosing, in the same
 * order every time.
 */

export interface ResolutionCopy {
  /** The radio's label, short enough to scan. */
  label: string;
  /** One line under it: what will be recorded. */
  detail: string;
}

export const RESOLUTION_COPY: Record<InterruptResolution, ResolutionCopy> = {
  reschedule: {
    label: 'Move it',
    detail: 'Move the running block to another slot, then start the urgent work.',
  },
  backlog: {
    label: 'Send it to the backlog',
    detail: 'Record the cause interrupted, and let you say why.',
  },
  end: {
    label: 'Mark it interrupted and end it',
    detail: 'Record the interruption and end it, without carrying it forward.',
  },
  keep: {
    label: 'Keep running',
    detail: 'Queue the urgent task; it starts when the running session ends.',
  },
};

/** The order the sheet offers the answers, whatever order the service sent. */
export const RESOLUTION_ORDER: readonly InterruptResolution[] = [
  'reschedule',
  'backlog',
  'end',
  'keep',
];

/**
 * The answer the sheet starts on. Reschedule is the default when there is a
 * free slot to offer; otherwise the queue is the safe answer, because ending
 * the work is a decision that should not be preselected only by availability.
 */
export function defaultResolution(prompt: InterruptionPrompt): InterruptResolution {
  return prompt.suggested ? 'reschedule' : 'backlog';
}

/**
 * A fresh idempotency key for one submit. The service answers a repeated key
 * from the record it already wrote, so pressing Enter twice cannot start the
 * urgent work twice or queue the displaced block twice.
 */
export function newInterruptId(): string {
  const source = globalThis.crypto;
  if (source && typeof source.randomUUID === 'function') {
    return source.randomUUID();
  }
  // A browser without randomUUID: unique enough for one local request, and
  // still a string the service accepts.
  return `interrupt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/** The slot the sheet suggests, written as a day and a window. */
export function suggestedLabel(prompt: InterruptionPrompt): string | null {
  const { suggested } = prompt;
  if (!suggested) return null;
  const day = suggested.day === prompt.urgent.day ? 'today' : suggested.day;
  return `${day} ${formatWindow(suggested.startMin, suggested.endMin)}`;
}

/** The urgent window, for the sheet's one sentence about what is starting. */
export function urgentLabel(prompt: InterruptionPrompt): string {
  return formatWindow(prompt.urgent.startMin, prompt.urgent.endMin);
}

/**
 * The choices the sheet may offer. Only the answers the service named, in the
 * sheet's fixed order, so a malformed answer cannot invent a fourth button.
 */
export function offeredResolutions(prompt: InterruptionPrompt): InterruptResolution[] {
  return RESOLUTION_ORDER.filter((resolution) => prompt.choices.includes(resolution));
}

/**
 * The minute offset a time control shows for the suggested slot. The control
 * is `HH:MM`, so the offset is formatted back through the same day clock.
 */
export function clockValue(minutesSinceDayStart: number): string {
  const absolute = 5 * 60 + Math.floor(minutesSinceDayStart);
  const hours = Math.floor(absolute / 60) % 24;
  const minutes = absolute % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}
