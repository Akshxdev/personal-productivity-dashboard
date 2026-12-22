import type { ReactNode, SVGProps } from 'react';
import type { SyncDevicePlatform } from '../../core/sync-types';

/**
 * Sync-only inline marks: 16×16 grid, stroke 1.5, `currentColor`, round caps
 * and joins, decorative by default.
 *
 * These intentionally live here rather than in `src/ui/Icon.tsx` so the
 * Dashboard entry bundle keeps its 6 B gzip headroom
 * (`dashboard-*.js`: 299,994 B / 300,000 B budget).
 */

type MarkProps = SVGProps<SVGSVGElement>;

function Mark({ children, ...rest }: MarkProps & { readonly children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      {children}
    </svg>
  );
}

export function CopyIcon(props: MarkProps) {
  return (
    <Mark {...props}>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M10.5 5.5V4A1.5 1.5 0 0 0 9 2.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5" />
    </Mark>
  );
}

export function CheckIcon(props: MarkProps) {
  return (
    <Mark {...props}>
      <path d="M3 8.5 6.5 12 13 4.5" />
    </Mark>
  );
}

export function AlertIcon(props: MarkProps) {
  return (
    <Mark {...props}>
      <path d="M8 2.5 14 13H2L8 2.5Z" />
      <path d="M8 6.5v3" />
      <circle cx="8" cy="11.1" r="0.65" fill="currentColor" stroke="none" />
    </Mark>
  );
}

export function LockIcon(props: MarkProps) {
  return (
    <Mark {...props}>
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.5" />
      <path d="M5.5 7V5.25a2.5 2.5 0 0 1 5 0V7" />
      <circle cx="8" cy="10.25" r="1" fill="currentColor" stroke="none" />
    </Mark>
  );
}

export function LinkIcon(props: MarkProps) {
  return (
    <Mark {...props}>
      <path d="M6.8 9.2a2.6 2.6 0 0 0 3.7 0l2-2a2.6 2.6 0 0 0-3.7-3.7l-1 1" />
      <path d="M9.2 6.8a2.6 2.6 0 0 0-3.7 0l-2 2a2.6 2.6 0 0 0 3.7 3.7l1-1" />
    </Mark>
  );
}

export function KeyIcon(props: MarkProps) {
  return (
    <Mark {...props}>
      <circle cx="5.5" cy="10.5" r="2.5" />
      <path d="M7.3 8.7 13 3M10.5 5.5 12.5 7.5M12 4l1.5 1.5" />
    </Mark>
  );
}

export function ShieldIcon(props: MarkProps) {
  return (
    <Mark {...props}>
      <path d="M8 2 13 4v3.6c0 3-2.1 5.2-5 6.4-2.9-1.2-5-3.4-5-6.4V4l5-2Z" />
      <path d="M5.8 8 7.4 9.6 10.4 6.4" />
    </Mark>
  );
}

export function InfoIcon(props: MarkProps) {
  return (
    <Mark {...props}>
      <circle cx="8" cy="8" r="6" />
      <path d="M8 7.5v3.5" />
      <circle cx="8" cy="5.2" r="0.65" fill="currentColor" stroke="none" />
    </Mark>
  );
}

export function CloseIcon(props: MarkProps) {
  return (
    <Mark {...props}>
      <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
    </Mark>
  );
}

export function DesktopIcon(props: MarkProps) {
  return (
    <Mark {...props}>
      <rect x="2" y="3" width="12" height="8.5" rx="1.5" />
      <path d="M5.5 13.5h5M8 11.5v2" />
    </Mark>
  );
}

export function MobileIcon(props: MarkProps) {
  return (
    <Mark {...props}>
      <rect x="4.5" y="2" width="7" height="12" rx="1.8" />
      <path d="M7.2 12.2h1.6" />
    </Mark>
  );
}

export function TabletIcon(props: MarkProps) {
  return (
    <Mark {...props}>
      <rect x="3" y="2" width="10" height="12" rx="1.8" />
      <path d="M7.2 12.2h1.6" />
    </Mark>
  );
}

export function UnknownDeviceIcon(props: MarkProps) {
  return (
    <Mark {...props}>
      <rect x="2.5" y="3.5" width="11" height="8" rx="1.5" strokeDasharray="2 2" />
      <path d="M6 14h4" />
    </Mark>
  );
}

export function DeviceIcon({
  platform,
  ...rest
}: MarkProps & { readonly platform: SyncDevicePlatform }) {
  switch (platform) {
    case 'desktop':
      return <DesktopIcon {...rest} />;
    case 'mobile':
      return <MobileIcon {...rest} />;
    case 'tablet':
      return <TabletIcon {...rest} />;
    default:
      return <UnknownDeviceIcon {...rest} />;
  }
}
