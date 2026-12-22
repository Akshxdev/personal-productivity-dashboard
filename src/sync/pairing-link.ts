/**
 * Fragment capture & URL stripping helpers for the standalone `/sync` route.
 * Keeps `#sync=<base64url>` secrets strictly out of browser history, Referer
 * headers, and screenshots by stripping via `history.replaceState` immediately
 * on capture.
 */

export interface CapturedPairingInput {
  readonly secret: string | null;
  readonly error: string | null;
}

export function captureAndStripPairingFromLocation(win?: {
  location: { pathname: string; search: string; hash: string };
  history: { replaceState: (data: unknown, unused: string, url: string) => void };
}): CapturedPairingInput {
  const target = win ?? (typeof window !== 'undefined' ? window : undefined);
  if (!target) return { secret: null, error: null };

  const { pathname, search, hash } = target.location;
  const params = new URLSearchParams(search);
  const hasQuerySync = params.has('sync');
  const hasHashSync = hash.startsWith('#sync=') || hash === '#sync';

  if (!hasQuerySync && !hasHashSync) {
    return { secret: null, error: null };
  }

  // Strip secrets from both fragment and accidental query strings immediately.
  if (hasQuerySync) params.delete('sync');
  const nextSearch = params.toString();
  const cleanUrl = `${pathname}${nextSearch ? `?${nextSearch}` : ''}`;
  try {
    target.history.replaceState(null, '', cleanUrl);
  } catch {
    // Non-standard history implementations still return the captured value.
  }

  if (hasQuerySync) {
    return {
      secret: null,
      error:
        'Sync Keys must be passed in the URL fragment (#sync=...), never in the query string (?sync=...). The parameter was removed from the address bar.',
    };
  }

  const raw = hash.slice('#sync='.length).trim();
  if (!raw || hash === '#sync') {
    return {
      secret: null,
      error: 'This pairing link is empty or incomplete.',
    };
  }

  return { secret: hash, error: null };
}

export function buildSyncShareUrl(origin: string, masterSecretB64Url: string): string {
  const base = origin.replace(/\/+$/, '');
  return `${base}/sync#sync=${masterSecretB64Url}`;
}
