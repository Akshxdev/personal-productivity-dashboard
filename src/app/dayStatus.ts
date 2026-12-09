/**
 * One mark, four states. `ok` hides it; the others say what is true and never
 * turn the page into an error screen.
 */
export type DayStatus = 'ok' | 'offline' | 'rejected' | 'not-saved';

export const STATUS_MARK: Record<DayStatus, string> = {
  ok: '',
  offline: 'offline · not saved',
  rejected: 'change refused',
  'not-saved': 'not saved · storage full',
};
