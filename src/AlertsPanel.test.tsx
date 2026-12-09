import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AlertBanner, AlertsPanel } from './AlertsPanel';
import { resolveFocusPlan, type DueAlert } from './alerts';
import type { AlertsEngine } from './useAlerts';

/**
 * Static markup is the first paint, and it is also the state surface: the
 * panel must say what is true before any effect has run. These tests read the
 * empty, loading, sealed, muted and full states from the HTML.
 */

const nextWarning: DueAlert = {
  kind: 'pre',
  key: 'long:pre:600',
  blockId: 'long',
  title: 'Write the report',
  startMin: 600,
  endMin: 660,
  dueMin: 585,
  leadMinutes: 15,
  minutesAway: 15,
};

const focusPlan = resolveFocusPlan({
  session: {
    id: 'session-1',
    startedAt: '2026-12-05T14:00:00.000Z',
    title: 'Write the report',
    blockId: 'long',
  },
  block: { startMin: 840, endMin: 960 },
  dayStart: '2026-12-05T00:00:00.000Z',
  minutes: 25,
});

function engine(overrides: Partial<AlertsEngine> = {}): AlertsEngine {
  return {
    day: '2026-12-05',
    sealed: false,
    loading: false,
    unknown: false,
    announcement: null,
    pending: 0,
    next: null,
    minutesToNext: null,
    settings: { tone: false, mutedDay: null },
    muted: false,
    permission: 'denied',
    delivery: 'page',
    focus: null,
    runningBlockId: null,
    dismiss: () => undefined,
    muteToday: () => undefined,
    unmuteToday: () => undefined,
    toggleTone: () => undefined,
    requestPermission: () => undefined,
    chooseFocus: () => undefined,
    clearFocus: () => undefined,
    startBlock: () => undefined,
    ...overrides,
  };
}

function panel(overrides: Partial<AlertsEngine> = {}, offline = false): string {
  return renderToStaticMarkup(<AlertsPanel alerts={engine(overrides)} offline={offline} />);
}

describe('AlertsPanel', () => {
  it('says it is reading before the day is known, and offers no length yet', () => {
    const html = panel({ loading: true });

    expect(html).toContain('reading the day');
    expect(html).toContain('start a block to count down');
    expect(html).toContain('aria-disabled="true"');
  });

  it('says the day is sealed instead of pretending there is nothing next', () => {
    const html = panel({ sealed: true });

    expect(html).toContain('sealed · no alerts today');
    expect(html).not.toContain('no further alerts today');
  });

  it('says it is muted for today, and offers the way back', () => {
    const html = panel({
      muted: true,
      settings: { tone: false, mutedDay: '2026-12-05' },
    });

    expect(html).toContain('muted for today');
    expect(html).toContain('Unmute');
    expect(html).toContain('aria-pressed="true"');
  });

  it('says there is nothing further, which is not the same as unknown', () => {
    expect(panel()).toContain('no further alerts today');
    expect(panel({ unknown: true })).toContain('running session unreadable');
  });

  it('names the next alert and the countdown of a running session', () => {
    const html = panel({
      next: nextWarning,
      minutesToNext: 12,
      runningBlockId: 'long',
      focus: focusPlan
        ? {
            plan: focusPlan,
            label: '24:31',
            untilLabel: '14:25',
            remainingSeconds: 1471,
            minutes: 25,
            over: false,
            fromBlock: false,
          }
        : null,
    });

    expect(html).toContain('09:45'); // the warning minute, fifteen before 10:00
    expect(html).toContain('Write the report');
    expect(html).toContain('warning in 12 min');
    expect(html).toContain('24:31');
    expect(html).toContain('14:25');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('Mute today');
    expect(html).toContain('Tone off');
  });

  it('asks for notifications only through a button, and says when it cannot', () => {
    expect(panel({ permission: 'default' })).toContain('Allow notifications');
    expect(panel({ permission: 'denied' })).toContain('blocked · shown here');
    expect(panel({ permission: 'unsupported' })).toContain('no notifications here');
  });

  it('says the extension owns delivery instead of offering a permission prompt', () => {
    const html = panel({ delivery: 'worker', permission: 'denied' });

    expect(html).toContain('extension alerts on');
    expect(html).not.toContain('Allow notifications');
    expect(html).not.toContain('blocked · shown here');
  });

  it('marks an offline day as read from the cache', () => {
    expect(panel({}, true)).toContain('offline · from the last read');
  });

  it('does not claim to be reading when there is no cache and no service', () => {
    const html = panel({ loading: true }, true);
    expect(html).toContain('offline · nothing cached');
    expect(html).not.toContain('reading the day');
  });
});

describe('AlertBanner', () => {
  it('names the block, its window and the two buttons', () => {
    const html = renderToStaticMarkup(
      <AlertBanner alerts={engine({ announcement: nextWarning })} />,
    );

    expect(html).toContain('role="alert"');
    expect(html).toContain('In 15 min');
    expect(html).toContain('Write the report');
    expect(html).toContain('10:00 – 11:00');
    expect(html).toContain('Start');
    expect(html).toContain('Dismiss');
    expect(html).toContain('blocked · shown here');
  });

  it('offers no Start for a sealed day', () => {
    const html = renderToStaticMarkup(
      <AlertBanner alerts={engine({ announcement: nextWarning, sealed: true })} />,
    );

    expect(html).toContain('Write the report');
    expect(html).not.toContain('>Start<');
    expect(html).toContain('Dismiss');
  });

  it('reads a finished focus stretch as time up, with nothing to start', () => {
    const html = renderToStaticMarkup(
      <AlertBanner
        alerts={engine({
          permission: 'granted',
          announcement: {
            kind: 'focus',
            key: 'focus:session-1:2026-12-05T14:25:00.000Z',
            sessionId: 'session-1',
            title: 'Write the report',
            endsAt: '2026-12-05T14:25:00.000Z',
          },
        })}
      />,
    );

    expect(html).toContain('Time up');
    expect(html).toContain('Focus done');
    expect(html).not.toContain('>Start<');
    expect(html).not.toContain('notifications off');
  });

  it('renders nothing when there is no announcement', () => {
    expect(renderToStaticMarkup(<AlertBanner alerts={engine()} />)).toBe('');
  });
});
