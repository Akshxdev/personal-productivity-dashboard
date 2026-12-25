import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger,
} from '@ui-sdk/react/popover';
import { Switch, SwitchThumb } from '@ui-sdk/react/switch';
import type { PermissionState } from '../notification';
import { Icon } from '../ui/Icon';
import { formatDayMinutes } from '../time';
import type { InPageAlert } from './schedule';

/**
 * The two surfaces of the in-page alert engine, both small.
 *
 * The banner is the alert itself: polite, because a block starting is news, not
 * an interruption of what a person is doing. It carries the block's title and
 * its planned window, and one Dismiss button; the rest wait their turn behind
 * it rather than vanishing unread, with Dismiss all offered once more than one
 * waits.
 *
 * The control is the three settings the ticket asks for: alerts on or off, the
 * chime on or off, and browser notifications, which are asked for only when
 * that button is pressed. The page never prompts on its own, and every state
 * works if the answer is no.
 *
 * Banner and popover entries use short token-based motion; exits are quicker.
 * The banner's colours live in `Shell.css`, from the tokens, and the popover's
 * behaviour is the UI SDK's.
 */

const WHEN: Record<InPageAlert['type'], string> = {
  'block-start': 'Starts now',
  'block-end': 'Ends now',
  'session-checkin': 'Check-in',
};

const PERMISSION_NOTE: Record<PermissionState, string> = {
  granted: 'Desktop notifications on — alerts pop up even in another tab.',
  denied: 'Blocked in browser settings — on-screen banners still show.',
  default: 'On-screen only until desktop notifications are enabled.',
  unsupported: 'Not supported in this browser — on-screen banners still show.',
};

export interface AlertsBannerProps {
  alert: InPageAlert | null;
  /** How many lines are waiting, including the one shown. */
  pending: number;
  onDismiss: () => void;
  /** Clear every waiting alert at once, offered only when more than one waits. */
  onDismissAll?: () => void;
}

/**
 * The banner's empty state is no banner: a page with nothing to say says
 * nothing, rather than drawing a strip that is usually blank.
 */
export function AlertsBanner({
  alert,
  pending,
  onDismiss,
  onDismissAll,
}: AlertsBannerProps) {
  if (!alert) return null;

  const isTest = alert.test === true;
  const when = isTest ? 'Test alert' : alert.catchUp ? 'Under way' : WHEN[alert.type];
  const time = `${formatDayMinutes(alert.startMin)} – ${formatDayMinutes(alert.endMin)}`;

  return (
    <div
      className="alerts-banner"
      data-type={isTest ? 'test' : alert.catchUp ? 'catch-up' : alert.type}
      role="status"
      aria-live="polite"
      aria-atomic="true"
    >
      <span className="alerts-banner-when mono">{when}</span>
      <span className="alerts-banner-title">{alert.title}</span>
      {!isTest ? <span className="alerts-banner-time mono">{time}</span> : null}
      {alert.catchUp ? (
        <span className="alerts-banner-note">
          already under way when the page opened
        </span>
      ) : null}

      <span className="alerts-banner-actions">
        {pending > 1 ? (
          <span className="alerts-banner-note mono">{pending - 1} more waiting</span>
        ) : null}
        <button
          type="button"
          className="alerts-banner-dismiss"
          onClick={onDismiss}
          aria-label={`Dismiss alert: ${alert.title}`}
        >
          Dismiss
        </button>
        {pending > 1 && onDismissAll ? (
          <button
            type="button"
            className="alerts-banner-dismiss-all"
            onClick={onDismissAll}
            aria-label="Dismiss all alerts"
          >
            Dismiss all
          </button>
        ) : null}
      </span>
    </div>
  );
}

export interface AlertsControlProps {
  enabled: boolean;
  sound: boolean;
  permission: PermissionState;
  onEnabledChange: (on: boolean) => void;
  onSoundChange: (on: boolean) => void;
  onRequestNotifications: () => void;
  onTestAlert?: () => void;
}

export function AlertsControl({
  enabled,
  sound,
  permission,
  onEnabledChange,
  onSoundChange,
  onRequestNotifications,
  onTestAlert,
}: AlertsControlProps) {
  return (
    <Popover>
      <PopoverTrigger
        className="shell-tool alerts-control-trigger"
        aria-label="Alerts settings"
        title="Alerts settings"
        data-alerts-on={enabled ? 'true' : 'false'}
      >
        <Icon name="alerts" size={16} />
        <span className="shell-tool-label">Alerts</span>
        {enabled ? <span className="alerts-trigger-dot" aria-hidden="true" /> : null}
      </PopoverTrigger>
      <PopoverContent
        className="alerts-control"
        side="bottom"
        align="end"
        keepMounted
      >
        <PopoverTitle className="alerts-control-title">Alerts &amp; reminders</PopoverTitle>
        <PopoverDescription className="alerts-control-note">
          Active while this tab is open. Reminds you when a block starts, when it
          ends, and 25 min into a running session.
        </PopoverDescription>

        <label className="alerts-control-field">
          <span className="alerts-control-field-copy">
            <span className="alerts-control-field-label">On-screen banners</span>
            <span className="alerts-control-field-sub">Show a banner at the top of the page</span>
          </span>
          <Switch aria-label="On-screen banners" checked={enabled} onCheckedChange={onEnabledChange}>
            <SwitchThumb />
          </Switch>
        </label>

        <label className="alerts-control-field">
          <span className="alerts-control-field-copy">
            <span className="alerts-control-field-label">Chime sound</span>
            <span className="alerts-control-field-sub">Play a soft tone when a reminder fires</span>
          </span>
          <Switch
            aria-label="Chime sound"
            checked={sound}
            onCheckedChange={onSoundChange}
            disabled={!enabled}
          >
            <SwitchThumb />
          </Switch>
        </label>

        <div className="alerts-control-actions">
          {permission === 'default' ? (
            <button
              type="button"
              className="alerts-control-button"
              onClick={onRequestNotifications}
            >
              Enable desktop notifications
            </button>
          ) : (
            <p className="alerts-control-permission" data-permission={permission}>
              {PERMISSION_NOTE[permission]}
            </p>
          )}

          {onTestAlert ? (
            <button
              type="button"
              className="alerts-control-button alerts-control-test"
              disabled={!enabled}
              onClick={onTestAlert}
            >
              Send test alert
            </button>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}
