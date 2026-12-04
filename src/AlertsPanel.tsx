import { FOCUS_CHOICES, isFocusDone, type Announcement } from './alerts';
import { formatDayMinutes } from './time';
import type { AlertsEngine } from './useAlerts';

/**
 * Two surfaces, both small.
 *
 * The banner is the alert itself: it is in the page whether or not the browser
 * granted a notification, so the alert is never lost to a permission that was
 * not given. The panel is the standing line under the strip: what is next, the
 * focus countdown for the running session, the three lengths, the tone and the
 * day's mute.
 *
 * Every state is written: reading, sealed, muted, unknown, empty and full.
 * Nothing animates on arrival, because an alert is not a change the person
 * made; only hover and press states move, at 140 ms ease-out, and reduced
 * motion turns even those off.
 */

const PERMISSION_LABEL: Record<AlertsEngine['permission'], string> = {
  granted: 'notifications on',
  denied: 'blocked · shown here',
  default: 'notifications off · shown here',
  unsupported: 'no notifications here · shown here',
};

function minutesToNext(minutes: number | null): string {
  if (minutes === null) return '';
  if (minutes <= 0) return 'now';
  return `in ${minutes} min`;
}

function announcementWhen(alert: Announcement): string {
  if (alert.kind === 'focus') return 'Time up';
  if (alert.kind === 'pre') return `In ${alert.minutesAway} min`;
  return 'Now';
}

function announcementWindow(alert: Announcement): string | null {
  if (alert.kind === 'focus') return null;
  return `${formatDayMinutes(alert.startMin)} – ${formatDayMinutes(alert.endMin)}`;
}

export interface AlertBannerProps {
  alerts: AlertsEngine;
}

export function AlertBanner({ alerts }: AlertBannerProps) {
  const { announcement: alert } = alerts;
  if (!alert) return null;

  const focus = isFocusDone(alert);
  const canStart =
    alert.kind !== 'focus' && !alerts.sealed && alerts.runningBlockId !== alert.blockId;
  const window = announcementWindow(alert);

  return (
    <div
      className="alert-banner"
      data-kind={alert.kind}
      role="alert"
      aria-live="assertive"
      onKeyDown={(event) => {
        // Escape dismisses from anywhere inside the banner, keyboard included.
        if (event.key !== 'Escape') return;
        event.preventDefault();
        alerts.dismiss();
      }}
    >
      <span className="alert-when mono">{announcementWhen(alert)}</span>
      <span className="alert-title">
        {focus ? `Focus done · ${alert.title}` : alert.title}
      </span>
      {window ? <span className="alert-window mono">{window}</span> : null}
      {focus ? (
        <span className="alert-note mono">
          planned stretch ended at{' '}
          {new Date(alert.endsAt).toLocaleTimeString([], {
            hour: '2-digit',
            minute: '2-digit',
          })}
        </span>
      ) : null}

      <span className="alert-actions">
        {canStart ? (
          <button
            type="button"
            className="alert-button"
            onClick={() => alerts.startBlock(alert.blockId)}
          >
            Start
          </button>
        ) : null}
        <button
          type="button"
          className="alert-button"
          onClick={alerts.dismiss}
          aria-keyshortcuts="Escape"
        >
          Dismiss
        </button>
      </span>

      {alerts.pending > 1 ? (
        <span className="alert-note mono">{alerts.pending - 1} more waiting</span>
      ) : null}

      {alerts.permission !== 'granted' ? (
        <span className="alert-note">{PERMISSION_LABEL[alerts.permission]}</span>
      ) : null}
    </div>
  );
}

export interface AlertsPanelProps {
  alerts: AlertsEngine;
  /** The day read failed; alerts run on the cache, and the line says so. */
  offline: boolean;
}

export function AlertsPanel({ alerts, offline }: AlertsPanelProps) {
  const { focus, next, settings, permission } = alerts;
  const running = focus !== null || alerts.runningBlockId !== null;

  const state = alerts.loading
    ? offline
      ? 'unreachable'
      : 'loading'
    : alerts.unknown
      ? 'unknown'
      : alerts.sealed
        ? 'sealed'
        : alerts.muted
          ? 'muted'
          : next
            ? 'next'
            : 'empty';

  const nextLabel = next
    ? `${next.kind === 'pre' ? 'warning' : 'starts'} ${minutesToNext(alerts.minutesToNext)}`
    : null;

  return (
    <section className="alerts-panel" data-state={state} aria-label="Alerts and focus">
      <span className="alerts-label mono">Alerts</span>

      {state === 'loading' ? (
        <span className="alerts-note">reading the day</span>
      ) : state === 'unreachable' ? (
        <span className="alerts-note">offline · nothing cached</span>
      ) : state === 'unknown' ? (
        <span className="alerts-note">running session unreadable · no countdown</span>
      ) : state === 'sealed' ? (
        <span className="alerts-note">sealed · no alerts today</span>
      ) : state === 'muted' ? (
        <span className="alerts-note">muted for today</span>
      ) : state === 'empty' ? (
        <span className="alerts-note">no further alerts today</span>
      ) : next ? (
        <span className="alerts-next">
          <span className="alerts-next-when mono">{formatDayMinutes(next.dueMin)}</span>
          <span className="alerts-next-title">{next.title}</span>
          <span className="alerts-next-eta mono">{nextLabel}</span>
        </span>
      ) : null}

      {offline && !alerts.loading ? (
        <span className="alerts-note mono">offline · from the last read</span>
      ) : null}

      <span
        className="focus-block"
        data-running={running ? 'true' : 'false'}
        data-over={focus?.over ? 'true' : 'false'}
      >
        <span className="focus-label mono">Focus</span>
        {focus ? (
          <>
            <span
              className="focus-count mono"
              role="timer"
              aria-label={`${focus.label} left in the planned stretch`}
            >
              {focus.label}
            </span>
            <span className="focus-until mono">
              → {focus.untilLabel}
              {focus.fromBlock ? ' · block end' : ''}
            </span>
          </>
        ) : (
          <span className="focus-until mono">start a block to count down</span>
        )}

        <span className="focus-choices" role="group" aria-label="Focus length">
          {FOCUS_CHOICES.map((minutes) => (
            <button
              key={minutes}
              type="button"
              className="focus-choice"
              aria-pressed={focus?.minutes === minutes ? true : undefined}
              aria-disabled={running && !alerts.sealed ? undefined : true}
              onClick={() => {
                if (!running || alerts.sealed) return;
                alerts.chooseFocus(minutes);
              }}
            >
              {minutes}m
            </button>
          ))}
          {focus && !focus.fromBlock ? (
            <button type="button" className="focus-choice" onClick={alerts.clearFocus}>
              block end
            </button>
          ) : null}
        </span>
      </span>

      <span className="alerts-actions">
        {alerts.delivery === 'worker' ? (
          <span className="alerts-note" data-permission="worker">
            extension alerts on
          </span>
        ) : permission === 'default' ? (
          <button
            type="button"
            className="alerts-button"
            onClick={alerts.requestPermission}
            title="Ask the browser once. Alerts stay on the page if you say no."
          >
            Allow notifications
          </button>
        ) : (
          <span className="alerts-note" data-permission={permission}>
            {PERMISSION_LABEL[permission]}
          </span>
        )}

        <button
          type="button"
          className="alerts-button"
          aria-pressed={settings.tone}
          onClick={alerts.toggleTone}
          title="One soft tone when a focus stretch ends"
        >
          Tone {settings.tone ? 'on' : 'off'}
        </button>

        <button
          type="button"
          className="alerts-button"
          aria-pressed={alerts.muted}
          onClick={alerts.muted ? alerts.unmuteToday : alerts.muteToday}
          title="Mute this day's block alerts. A focus stretch you started still counts down."
        >
          {alerts.muted ? 'Unmute' : 'Mute today'}
        </button>
      </span>
    </section>
  );
}
