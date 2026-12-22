import { useEffect, useState } from 'react';
import type { SyncStatusSnapshot } from '../../core/sync-types';
import { getDefaultWorkerPort } from '../worker-boot';
import { EMPTY_SYNC_STATUS, sendSyncRequest, subscribeSyncStatus } from './client';

/**
 * Lightweight Dashboard sync-status hook. Subscribes to `{ type: 'sync-status' }`
 * pushes from the worker and forwards visibility / online changes so live sync
 * reacts immediately. Safe on `file://` and when no worker is running.
 */
export function useSyncStatus() {
  const [status, setStatus] = useState<SyncStatusSnapshot>(EMPTY_SYNC_STATUS);
  const call = (m: Parameters<typeof sendSyncRequest>[1], ms?: number) => {
    const p = getDefaultWorkerPort();
    return p ? sendSyncRequest(p, m, ms) : Promise.resolve(null);
  };

  useEffect(() => {
    const p = getDefaultWorkerPort();
    if (!p) return;
    let on = true;
    const off = subscribeSyncStatus(p, (n) => on && setStatus(n));
    void call({ type: 'sync-status' }).then((s) => on && s && setStatus(s as SyncStatusSnapshot)).catch(() => undefined);
    const fire = (m: Parameters<typeof sendSyncRequest>[1]) => () =>
      void call(m).catch(() => undefined);
    const evs: [EventTarget, string, EventListener][] = [
      [document, 'visibilitychange', () => fire({ type: 'sync-visibility', visible: document.visibilityState === 'visible' })()],
      [window, 'online', fire({ type: 'sync-online', online: true })],
      [window, 'offline', fire({ type: 'sync-online', online: false })],
    ];
    evs.forEach(([t, e, fn]) => t.addEventListener(e, fn));
    return () => {
      on = false;
      off();
      evs.forEach(([t, e, fn]) => t.removeEventListener(e, fn));
    };
  }, []);

  return {
    status,
    syncWipe: {
      paired: status.paired,
      onUnlink: async () => {
        const next = (await call({ type: 'sync-unlink' })) as SyncStatusSnapshot | null;
        if (next) setStatus(next);
      },
      onDeleteRemoteAndUnlink: async () => {
        const res = (await call(
          { type: 'sync-delete-remote-and-unlink' },
          20_000,
        )) as { status: SyncStatusSnapshot } | null;
        if (res) setStatus(res.status);
      },
    },
  };
}
