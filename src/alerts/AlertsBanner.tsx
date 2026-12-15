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
 * it rather than vanishing unread.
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
  granted: 'Browser notifications on.',
  denied: 'Blocked in the browser · the banner still shows.',
  default: 'Shown on this page only.',
  unsupported: 'No browser notifications here · the banner still shows.',
};

export interface AlertsBannerProps {
  alert: InPageAlert | null;
  /** How many lines are waiting, including the one shown. */
  pending: number;
  onDismiss: () => void;
}

/**
 * The banner's empty state is no banner: a page with nothing to say says
 * nothing, rather than drawing a strip that is usually blank.
 */
export function AlertsBanner({ alert, pending, onDismiss }: AlertsBannerProps) {
  if (!alert) return null;

  const when = alert.catchUp ? 'Under way' : WHEN[alert.type];
  const time = `${formatDayMinutes(alert.startMin)} – ${formatDayMinutes(alert.endMin)}`;

  return (
    <div
      className="alerts-banner"
      data-type={alert.catchUp ? 'catch-up' : alert.type}
      role="status"
      aria-live="polite"
      aria-atomic="true"
    >
      <span className="alerts-banner-when mono">{when}</span>
      <span className="alerts-banner-title">{alert.title}</span>
      <span className="alerts-banner-time mono">{time}</span>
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
}

export function AlertsControl({
  enabled,
  sound,
  permission,
  onEnabledChange,
  onSoundChange,
  onRequestNotifications,
}: AlertsControlProps) {
  return (
    <Popover>
      <PopoverTrigger
        className="shell-tool shell-icon-btn alerts-control-trigger"
        aria-label="Alert settings"
        title="Alert settings"
        data-alerts-on={enabled ? 'true' : 'false'}
      >
        <Icon name="alerts" size={16} />
        <span className="visually-hidden">Alerts</span>
        {enabled ? <span className="alerts-trigger-dot" aria-hidden="true" /> : null}
      </PopoverTrigger>
      <PopoverContent
        className="alerts-control"
        side="bottom"
        align="end"
        keepMounted
      >
        <PopoverTitle className="alerts-control-title">Alerts</PopoverTitle>
        <PopoverDescription className="alerts-control-note">
          While this page is open. At each block&rsquo;s start and end, and one
          check-in while a session runs.
        </PopoverDescription>

        <label className="alerts-control-field">
          <span>Alerts</span>
          <Switch aria-label="Alerts" checked={enabled} onCheckedChange={onEnabledChange}>
            <SwitchThumb />
          </Switch>
        </label>

        <label className="alerts-control-field">
          <span>Sound</span>
          <Switch
            aria-label="Sound"
            checked={sound}
            onCheckedChange={onSoundChange}
            disabled={!enabled}
          >
            <SwitchThumb />
          </Switch>
        </label>

        {permission === 'default' ? (
          <button
            type="button"
            className="alerts-control-button"
            onClick={onRequestNotifications}
          >
            Enable browser notifications
          </button>
        ) : (
          <p className="alerts-control-permission" data-permission={permission}>
            {PERMISSION_NOTE[permission]}
          </p>
        )}

        <p className="alerts-control-note">
          The chime is generated by the page. No sound file is loaded.
        </p>
      </PopoverContent>
    </Popover>
  );
}
