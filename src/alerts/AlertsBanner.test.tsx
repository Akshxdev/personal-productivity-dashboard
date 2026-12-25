import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AlertsBanner, AlertsControl } from './AlertsBanner';
import type { InPageAlert } from './schedule';

/**
 * Static markup is the first paint: the banner must say what is true before any
 * effect has run, and it must say nothing when there is nothing to say. The
 * control must exist with its two switches and its one opt-in button.
 */

const alert: InPageAlert = {
  type: 'block-start',
  blockId: 'block-a',
  sessionId: null,
  title: 'Write the report',
  startMin: 10 * 60,
  endMin: 11 * 60,
  triggerTs: Date.UTC(2026, 11, 7, 10, 0),
};

describe('AlertsBanner', () => {
  it('is polite, and names the block and its window', () => {
    const html = renderToStaticMarkup(
      <AlertsBanner alert={alert} pending={1} onDismiss={() => undefined} />,
    );

    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('Write the report');
    expect(html).toContain('10:00 – 11:00');
    expect(html).toContain('Starts now');
    expect(html).toContain('Dismiss');
    expect(html).toContain('data-type="block-start"');
  });

  it('says how many are waiting behind the one shown', () => {
    const html = renderToStaticMarkup(
      <AlertsBanner alert={alert} pending={3} onDismiss={() => undefined} />,
    );
    expect(html).toContain('2 more waiting');
    expect(html).not.toContain('alerts-banner-dismiss-all');
  });

  it('offers Dismiss all only when more than one alert waits and the handler is given', () => {
    const several = renderToStaticMarkup(
      <AlertsBanner
        alert={alert}
        pending={3}
        onDismiss={() => undefined}
        onDismissAll={() => undefined}
      />,
    );
    expect(several).toContain('2 more waiting');
    expect(several).toContain('class="alerts-banner-dismiss-all"');
    expect(several).toContain('aria-label="Dismiss all alerts"');
    expect(several).toContain('>Dismiss all</button>');
    expect(several).toContain('class="alerts-banner-dismiss"');

    const single = renderToStaticMarkup(
      <AlertsBanner
        alert={alert}
        pending={1}
        onDismiss={() => undefined}
        onDismissAll={() => undefined}
      />,
    );
    expect(single).not.toContain('Dismiss all');
    expect(single).not.toContain('more waiting');
    expect(single).toContain('class="alerts-banner-dismiss"');
  });

  it('reads a catch-up as a block already under way, not as a late start', () => {
    const html = renderToStaticMarkup(
      <AlertsBanner
        alert={{ ...alert, catchUp: true }}
        pending={1}
        onDismiss={() => undefined}
      />,
    );
    expect(html).toContain('Under way');
    expect(html).toContain('already under way when the page opened');
    expect(html).toContain('data-type="catch-up"');
    expect(html).not.toContain('Starts now');
  });

  it('renders an explicit test alert without a synthetic clock range', () => {
    const html = renderToStaticMarkup(
      <AlertsBanner
        alert={{ ...alert, title: 'Alerts are working', test: true }}
        pending={1}
        onDismiss={() => undefined}
      />,
    );
    expect(html).toContain('Test alert');
    expect(html).toContain('Alerts are working');
    expect(html).toContain('data-type="test"');
    expect(html).not.toContain('10:00 – 11:00');
  });

  it('draws nothing when there is nothing to say', () => {
    const html = renderToStaticMarkup(
      <AlertsBanner alert={null} pending={0} onDismiss={() => undefined} />,
    );
    expect(html).toBe('');
  });
});

describe('AlertsControl', () => {
  const props = {
    enabled: true,
    sound: false,
    permission: 'default' as const,
    onEnabledChange: () => undefined,
    onSoundChange: () => undefined,
    onRequestNotifications: () => undefined,
    onTestAlert: () => undefined,
  };

  it('offers the two clear switches, notification opt-in, and test trigger', () => {
    const html = renderToStaticMarkup(<AlertsControl {...props} />);

    expect(html).toContain('aria-label="Alerts settings"');
    expect(html).toContain('>Alerts<');
    expect(html).toContain('Alerts &amp; reminders');
    expect(html).toContain('On-screen banners');
    expect(html).toContain('Chime sound');
    // The permission is asked for only by this button, and only on a click.
    expect(html).toContain('Enable desktop notifications');
    expect(html).toContain('Send test alert');
  });

  it('says where the alert shows when permission is refused', () => {
    const html = renderToStaticMarkup(<AlertsControl {...props} permission="denied" />);

    expect(html).not.toContain('Enable desktop notifications');
    expect(html).toContain('Blocked in browser settings');
  });
});
