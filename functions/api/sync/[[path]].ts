/**
 * Cloudflare Pages Function same-origin proxy for `/api/sync/*`.
 *
 * Routes HTTP and WebSocket upgrade requests directly to the bound
 * `SYNC_RELAY` Worker via a Service Binding:
 * - Zero CORS headers needed (same-origin with PPBoard).
 * - Preserves `connect-src 'self'` (which covers `https:` and `wss:` under CSP3).
 * - Never exposes relay URLs, secrets, or tokens in client config or logs.
 */

export interface SyncRelayServiceBinding {
  fetch(request: Request): Promise<Response>
}

export interface SyncProxyEnv {
  readonly SYNC_RELAY?: SyncRelayServiceBinding
}

export interface SyncProxyContext {
  readonly request: Request
  readonly env: SyncProxyEnv
}

export async function onRequest(context: SyncProxyContext): Promise<Response> {
  const { request, env } = context
  if (!env.SYNC_RELAY) {
    return new Response(JSON.stringify({ error: 'sync_relay_unconfigured' }), {
      status: 503,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    })
  }
  return env.SYNC_RELAY.fetch(request)
}
