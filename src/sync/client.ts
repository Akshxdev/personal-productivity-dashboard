/**
 * Thin typed worker RPC client for Sync (ADR 0010, issue 115).
 *
 * Imports ONLY types from `core/sync-types.ts` and `src/api.ts` so the classic
 * Dashboard IIFE entry bundle (`dashboard-*.js`) stays free of sync runtime,
 * crypto, compression, BIP-39, and QR code.
 */

import type {
  SyncDeleteRemoteResult,
  SyncEnableResult,
  SyncPairResult,
  SyncSecretsExport,
  SyncStatusSnapshot,
} from '../../core/sync-types';
import { askWorkerMessage, type EngineWorkerPort } from '../api';

export const EMPTY_SYNC_STATUS: SyncStatusSnapshot = {
  state: 'off',
  enabled: false,
  paired: false,
  deviceId: null,
  deviceName: null,
  devices: [],
  mailboxId: null,
  pendingCount: 0,
  lastSyncedAt: null,
  cursor: 0,
  peerCount: 0,
  lastError: null,
  rollbackReasons: [],
  deleted: false,
};

type SyncRpcPayload =
  | { readonly type: 'sync-status' }
  | { readonly type: 'sync-enable-new' }
  | { readonly type: 'sync-pair'; readonly secret: string }
  | { readonly type: 'sync-export-secrets' }
  | { readonly type: 'sync-now' }
  | { readonly type: 'sync-disable' }
  | { readonly type: 'sync-resume' }
  | { readonly type: 'sync-unlink' }
  | { readonly type: 'sync-rename-device'; readonly name: string }
  | { readonly type: 'sync-delete-remote-and-unlink' }
  | { readonly type: 'sync-visibility'; readonly visible: boolean }
  | { readonly type: 'sync-online'; readonly online: boolean };

export function sendSyncRequest<T>(
  port: EngineWorkerPort,
  payload: SyncRpcPayload,
  timeoutMs: number = 15_000,
): Promise<T> {
  return askWorkerMessage<T>(port, payload, timeoutMs);
}

export function subscribeSyncStatus(
  port: EngineWorkerPort,
  onStatus: (status: SyncStatusSnapshot) => void,
): () => void {
  const onMessage = (event: MessageEvent): void => {
    const msg = event.data as { type?: unknown; status?: SyncStatusSnapshot };
    if (msg && msg.type === 'sync-status' && msg.status) {
      onStatus(msg.status);
    }
  };
  port.addEventListener('message', onMessage);
  return () => {
    if (typeof (port as { removeEventListener?: unknown }).removeEventListener === 'function') {
      (port as Worker).removeEventListener('message', onMessage);
    }
  };
}

export function getSyncStatus(port: EngineWorkerPort): Promise<SyncStatusSnapshot> {
  return sendSyncRequest<SyncStatusSnapshot>(port, { type: 'sync-status' });
}

export function enableSyncNew(port: EngineWorkerPort): Promise<SyncEnableResult> {
  return sendSyncRequest<SyncEnableResult>(port, { type: 'sync-enable-new' });
}

export function pairSync(port: EngineWorkerPort, secret: string): Promise<SyncPairResult> {
  return sendSyncRequest<SyncPairResult>(port, { type: 'sync-pair', secret }, 30_000);
}

export function exportSyncSecrets(port: EngineWorkerPort): Promise<SyncSecretsExport> {
  return sendSyncRequest<SyncSecretsExport>(port, { type: 'sync-export-secrets' });
}

export function syncNow(port: EngineWorkerPort): Promise<SyncStatusSnapshot> {
  return sendSyncRequest<SyncStatusSnapshot>(port, { type: 'sync-now' }, 30_000);
}

export function disableSync(port: EngineWorkerPort): Promise<SyncStatusSnapshot> {
  return sendSyncRequest<SyncStatusSnapshot>(port, { type: 'sync-disable' });
}

export function resumeSync(port: EngineWorkerPort): Promise<SyncStatusSnapshot> {
  return sendSyncRequest<SyncStatusSnapshot>(port, { type: 'sync-resume' }, 30_000);
}

export function unlinkSync(port: EngineWorkerPort): Promise<SyncStatusSnapshot> {
  return sendSyncRequest<SyncStatusSnapshot>(port, { type: 'sync-unlink' });
}

export function renameSyncDevice(
  port: EngineWorkerPort,
  name: string,
): Promise<SyncStatusSnapshot> {
  return sendSyncRequest<SyncStatusSnapshot>(port, { type: 'sync-rename-device', name });
}

export function deleteRemoteAndUnlinkSync(
  port: EngineWorkerPort,
): Promise<SyncDeleteRemoteResult> {
  return sendSyncRequest<SyncDeleteRemoteResult>(
    port,
    { type: 'sync-delete-remote-and-unlink' },
    20_000,
  );
}

export function setSyncVisibility(
  port: EngineWorkerPort,
  visible: boolean,
): Promise<SyncStatusSnapshot> {
  return sendSyncRequest<SyncStatusSnapshot>(port, { type: 'sync-visibility', visible });
}

export function setSyncOnline(
  port: EngineWorkerPort,
  online: boolean,
): Promise<SyncStatusSnapshot> {
  return sendSyncRequest<SyncStatusSnapshot>(port, { type: 'sync-online', online });
}

export function syncBadgeCopy(status: SyncStatusSnapshot): {
  readonly state: SyncStatusSnapshot['state'];
  readonly ariaLabel: string;
} {
  const s = status.state;
  const label =
    s === 'rollback-warning'
      ? 'rollback warning'
      : s === 'deleted'
        ? 'deleted remotely'
        : s === 'idle' && !status.enabled
          ? 'paused'
          : s;
  return { state: s, ariaLabel: `Sync, ${label}` };
}
