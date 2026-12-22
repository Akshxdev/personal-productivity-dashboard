/**
 * Route targets for the three standalone pages. HTTP(S) uses Cloudflare-style
 * clean paths; `file://` has no server, so the explicit `.html` file beside
 * the current one is the only link that works there.
 */

export const RETURNING_KEY = 'ppd.returning';

function currentProtocol(): string {
  if (typeof window === 'undefined') return 'http:';
  const location = (window as { location?: { protocol?: string } }).location;
  return location?.protocol ?? 'http:';
}

export function isFileProtocol(protocol: string = currentProtocol()): boolean {
  return protocol === 'file:';
}

export function dashboardHref(protocol: string = currentProtocol()): string {
  return isFileProtocol(protocol) ? './dashboard.html' : '/dashboard';
}

export function manualHref(protocol: string = currentProtocol()): string {
  return isFileProtocol(protocol) ? './manual.html' : '/manual';
}

export function syncHref(protocol: string = currentProtocol()): string {
  return isFileProtocol(protocol) ? './sync.html' : '/sync';
}

export function homeHref(protocol: string = currentProtocol()): string {
  return isFileProtocol(protocol) ? './index.html?landing=1' : '/?landing=1';
}
