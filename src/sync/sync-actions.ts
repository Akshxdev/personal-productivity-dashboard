/**
 * `/sync`-only worker RPC helpers for cooperative device removal and Sync Key
 * rotation. Kept out of `src/sync/client.ts` so the Dashboard entry bundle
 * (`dashboard-*.js`) gains zero bytes from these actions.
 */

import type { SyncRotateKeyResult, SyncStatusSnapshot } from '../../core/sync-types';
import { askWorkerMessage, type EngineWorkerPort } from '../api';

export function removeSyncDevice(
  port: EngineWorkerPort,
  targetDeviceId: string,
): Promise<SyncStatusSnapshot> {
  return askWorkerMessage<SyncStatusSnapshot>(
    port,
    { type: 'sync-remove-device', targetDeviceId },
    20_000,
  );
}

export function rotateSyncKey(port: EngineWorkerPort): Promise<SyncRotateKeyResult> {
  return askWorkerMessage<SyncRotateKeyResult>(port, { type: 'sync-rotate-key' }, 30_000);
}
