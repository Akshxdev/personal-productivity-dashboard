import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Tabs, TabsList, TabsPanel, TabsTab } from '@ui-sdk/react/tabs';
import type {
  SyncDeviceRecord,
  SyncSecretsExport,
  SyncStatusSnapshot,
} from '../../core/sync-types';
import type { EngineWorkerPort } from '../api';
import { wipeAll } from '../api';
import { clearSnapshots } from '../cache';
import { dashboardHref, homeHref, isFileProtocol, manualHref } from '../routes';
import { WipeConfirmDialog, formatWhen } from '../storage/StoragePanel';
import { BrandMark } from '../ui/BrandMark';
import { Icon } from '../ui/Icon';
import { getDefaultWorkerPort } from '../worker-boot';
import {
  deleteRemoteAndUnlinkSync,
  disableSync,
  EMPTY_SYNC_STATUS,
  enableSyncNew,
  exportSyncSecrets,
  getSyncStatus,
  pairSync,
  renameSyncDevice,
  resumeSync,
  setSyncOnline,
  setSyncVisibility,
  subscribeSyncStatus,
  syncNow,
  unlinkSync,
} from './client';
import { CopyButton } from './CopyButton';
import { InfoTip } from './InfoTip';
import { revealRecoveryWords } from './motion';
import { buildSyncShareUrl, captureAndStripPairingFromLocation } from './pairing-link';
import { encodeQr, qrSvgPath } from './qr';
import { removeSyncDevice, rotateSyncKey } from './sync-actions';
import { SyncConfirmDialog } from './SyncConfirmDialog';
import { SyncGraph, connectedDevices } from './SyncGraph';
import { AlertIcon, CloseIcon, DeviceIcon, KeyIcon, LinkIcon } from './SyncIcons';
import './SyncPage.css';

const useIsoLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export type SyncTabId = 'network' | 'pair' | 'manage';

export const MAX_SYNC_DEVICES = 3;

export interface SyncPageProps {
  /** Override worker port for tests. */
  readonly port?: EngineWorkerPort | null;
  /** Override protocol detection for tests (e.g. `'file:'`). */
  readonly protocol?: string;
  /** Override origin used when constructing pairing links. */
  readonly origin?: string;
  /** Initial status snapshot for tests / SSR. */
  readonly initialStatus?: SyncStatusSnapshot;
  /** Initial secrets export for tests / SSR. */
  readonly initialSecrets?: SyncSecretsExport | null;
  /** Initial loading flag for tests / SSR. */
  readonly initialLoading?: boolean;
  /** Initial active tab for paired view (tests / SSR). */
  readonly initialTab?: SyncTabId;
  /** Initial reveal flag for the 24-word recovery phrase (tests / SSR). */
  readonly initialPhraseVisible?: boolean;
  /** Render clock in epoch ms for deterministic relative times (tests / SSR). */
  readonly now?: number;
}

function defaultOrigin(): string {
  if (typeof window === 'undefined') return 'https://ppboard.pages.dev';
  const origin = window.location?.origin;
  if (!origin || origin === 'null') return 'https://ppboard.pages.dev';
  return origin;
}

function truncateId(value: string | null): string {
  if (!value) return '—';
  if (value.length <= 16) return value;
  return `${value.slice(0, 8)}…${value.slice(-6)}`;
}

function statusMeta(
  status: SyncStatusSnapshot,
  loading: boolean,
  fileMode: boolean,
): { readonly key: string; readonly label: string } {
  if (fileMode) return { key: 'file-disabled', label: 'Unavailable on file://' };
  if (loading) return { key: 'syncing', label: 'Checking sync…' };
  switch (status.state) {
    case 'synced':
      return { key: 'synced', label: 'Synced' };
    case 'syncing':
      return { key: 'syncing', label: 'Syncing…' };
    case 'offline':
      return { key: 'offline', label: 'Offline' };
    case 'error':
      return { key: 'error', label: 'Sync error' };
    case 'rollback-warning':
      return { key: 'rollback-warning', label: 'Rollback warning' };
    case 'deleted':
      return { key: 'deleted', label: 'Deleted on another device' };
    case 'idle':
      return {
        key: status.enabled ? 'synced' : 'off',
        label: status.enabled ? 'Ready' : 'Paused',
      };
    default:
      return { key: 'off', label: 'Off' };
  }
}

function formatRollbackReason(reason: SyncStatusSnapshot['rollbackReasons'][number]): string {
  if (reason.kind === 'cursor_regression') {
    return `Server cursor regressed from ${reason.expected} to ${reason.observed}.`;
  }
  return `Peer ${truncateId(reason.deviceId)} sequence regressed from ${reason.expected} to ${reason.observed}.`;
}

/** Relative "last synced / last active" time; deterministic when `now` is given. */
export function formatRelativeTime(
  iso: string | null | undefined,
  now: number = Date.now(),
): string {
  if (!iso) return 'Never';
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return 'Never';
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  if (seconds < 60) return 'Just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86_400) {
    const hours = Math.floor(seconds / 3600);
    return `${hours} hr${hours === 1 ? '' : 's'} ago`;
  }
  if (seconds < 7 * 86_400) {
    const days = Math.floor(seconds / 86_400);
    return `${days} day${days === 1 ? '' : 's'} ago`;
  }
  return formatWhen(iso) ?? 'Never';
}

/** Plain-English queue summary used in the status strip. */
export function queueSummaryText(status: SyncStatusSnapshot): string {
  if (status.pendingCount <= 0) return 'All caught up';
  if (status.pendingCount === 1) return '1 waiting';
  return `${status.pendingCount} waiting`;
}

const PEER_ACTIVE_WINDOW_MS = 5 * 60 * 1000;

export interface PeerPresence {
  readonly key: 'active' | 'paired';
  readonly word: 'Active' | 'Paired';
}

/** Honest remote-peer label: never echo this browser's live sync presence. */
export function peerPresence(
  lastActiveAt: string | null | undefined,
  now: number = Date.now(),
): PeerPresence {
  const at = lastActiveAt ? Date.parse(lastActiveAt) : Number.NaN;
  if (Number.isFinite(at) && now >= at && now - at <= PEER_ACTIVE_WINDOW_MS) {
    return { key: 'active', word: 'Active' };
  }
  return { key: 'paired', word: 'Paired' };
}

/** Plain-English topology summary mirrored beside the decorative SVG. */
export function graphSummaryText(status: SyncStatusSnapshot): string {
  const peerCount = connectedDevices(status).filter((device) => !device.isCurrent).length;
  const topology =
    peerCount === 0
      ? 'This device and 1 encrypted relay. No other devices paired yet.'
      : peerCount === 1
        ? 'This device and 1 paired device via 1 encrypted relay.'
        : `This device and ${peerCount} paired devices via 1 encrypted relay.`;
  if (status.state === 'offline') return `${topology} Offline — queued locally.`;
  if (status.state === 'idle' && !status.enabled) return `${topology} Paused.`;
  return topology;
}

function presenceFor(status: SyncStatusSnapshot): { readonly key: string; readonly word: string } {
  if (!status.enabled && status.state === 'idle') return { key: 'paused', word: 'Paused' };
  switch (status.state) {
    case 'synced':
      return { key: 'synced', word: 'In sync' };
    case 'syncing':
      return { key: 'syncing', word: 'Syncing' };
    case 'offline':
      return { key: 'offline', word: 'Offline' };
    case 'error':
    case 'rollback-warning':
    case 'deleted':
      return { key: 'warn', word: 'Needs attention' };
    case 'off':
      return { key: 'off', word: 'Off' };
    default:
      return { key: 'active', word: status.enabled ? 'Active' : 'Paused' };
  }
}

/** Inline device-name validation shared by the rename form and tests. */
export function validateDeviceName(raw: string): string | null {
  const name = raw.trim();
  if (!name) return 'Enter a device name.';
  if (name.length > 64) return 'Keep the device name to 64 characters or fewer.';
  if (/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/.test(name)) {
    return 'Device name cannot contain control characters.';
  }
  return null;
}

/** True while an IME composition owns the Enter key (keyCode 229 is legacy IME). */
export function isImeComposing(event: {
  readonly keyCode?: number;
  readonly isComposing?: boolean;
  readonly nativeEvent?: { readonly isComposing?: boolean };
}): boolean {
  return Boolean(event.nativeEvent?.isComposing ?? event.isComposing) || event.keyCode === 229;
}

export type RenameDeviceResult =
  | { readonly ok: true; readonly status: SyncStatusSnapshot; readonly name: string }
  | { readonly ok: false; readonly error: string };

/** Validate + persist a device rename through the worker port. */
export async function submitDeviceRename(
  port: EngineWorkerPort | null,
  raw: string,
): Promise<RenameDeviceResult> {
  const problem = validateDeviceName(raw);
  if (problem) return { ok: false, error: problem };
  if (!port) return { ok: false, error: 'The data worker is unavailable in this browser.' };
  const name = raw.trim();
  try {
    const status = await renameSyncDevice(port, name);
    return { ok: true, status, name };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function SyncQrCode({ value }: { readonly value: string }) {
  const rendered = useMemo(() => {
    try {
      const matrix = encodeQr(value);
      const quiet = 4;
      const viewSize = matrix.size + quiet * 2;
      return { ok: true as const, path: qrSvgPath(matrix, quiet), viewSize };
    } catch (error) {
      return {
        ok: false as const,
        error: error instanceof Error ? error.message : 'Unable to generate QR code.',
      };
    }
  }, [value]);

  if (!rendered.ok) {
    return (
      <p className="sync-error-line" role="alert">
        QR code unavailable: {rendered.error} Copy the pairing link instead.
      </p>
    );
  }

  return (
    <div className="sync-qr-frame">
      <svg
        className="sync-qr-svg"
        viewBox={`0 0 ${rendered.viewSize} ${rendered.viewSize}`}
        role="img"
        aria-label="QR code pairing link for another device"
        shapeRendering="crispEdges"
      >
        <rect
          x="0"
          y="0"
          width={rendered.viewSize}
          height={rendered.viewSize}
          fill="var(--ui-ink)"
        />
        <path d={rendered.path} fill="var(--ui-ground)" />
      </svg>
    </div>
  );
}

function IosStorageNote() {
  return (
    <p className="sync-ios-note">
      <DeviceIcon platform="mobile" className="sync-ios-icon" />{' '}
      <span>
        On iOS Safari, use <strong>Share → Add to Home Screen</strong> to avoid 7-day tab
        eviction.
      </span>{' '}
      <InfoTip topic="iOS Safari storage">
        Safari may clear regular browser tab storage after 7 days without a visit. Installing to
        your Home Screen keeps local data durable, and your 24-word recovery phrase restores
        from encrypted backup anytime.
      </InfoTip>
    </p>
  );
}

export function SyncPage({
  port: portOverride,
  protocol,
  origin: originOverride,
  initialStatus,
  initialSecrets = null,
  initialLoading,
  initialTab = 'network',
  initialPhraseVisible = false,
  now,
}: SyncPageProps = {}) {
  const fileMode = isFileProtocol(protocol);
  const homeLink = homeHref(protocol);
  const manualLink = manualHref(protocol);
  const dashboardLink = dashboardHref(protocol);
  const pageOrigin = originOverride ?? defaultOrigin();

  const [status, setStatus] = useState<SyncStatusSnapshot>(initialStatus ?? EMPTY_SYNC_STATUS);
  const [loading, setLoading] = useState<boolean>(() => {
    if (fileMode) return false;
    if (initialLoading !== undefined) return initialLoading;
    return initialStatus === undefined;
  });
  const [activeTab, setActiveTab] = useState<SyncTabId>(initialTab);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [pairInput, setPairInput] = useState('');
  const [secrets, setSecrets] = useState<SyncSecretsExport | null>(initialSecrets);
  const [secretsLoading, setSecretsLoading] = useState(false);
  const [secretsError, setSecretsError] = useState<string | null>(null);
  const [phraseVisible, setPhraseVisible] = useState<boolean>(initialPhraseVisible);
  const phraseBoxRef = useRef<HTMLDivElement | null>(null);
  const prevPhraseVisibleRef = useRef<boolean>(initialPhraseVisible);
  const timestampRef = useRef<HTMLSpanElement | null>(null);

  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState('');
  const [renameError, setRenameError] = useState<string | null>(null);
  const renameButtonRef = useRef<HTMLButtonElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const renameComposingRef = useRef(false);
  const focusRenameAfterCloseRef = useRef(false);

  const [removeTarget, setRemoveTarget] = useState<SyncDeviceRecord | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [rotateOpen, setRotateOpen] = useState(false);
  const [rotateError, setRotateError] = useState<string | null>(null);
  const [unlinkOpen, setUnlinkOpen] = useState(false);
  const [unlinkError, setUnlinkError] = useState<string | null>(null);
  const [pairError, setPairError] = useState<string | null>(null);

  const [wipeOpen, setWipeOpen] = useState(false);
  const [wipeBusy, setWipeBusy] = useState(false);
  const [wipeError, setWipeError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  const resolvePort = (): EngineWorkerPort | null =>
    portOverride !== undefined ? portOverride : getDefaultWorkerPort();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useIsoLayoutEffect(() => {
    const wasVisible = prevPhraseVisibleRef.current;
    prevPhraseVisibleRef.current = phraseVisible;
    if (!phraseVisible || wasVisible) return undefined;
    return revealRecoveryWords(phraseBoxRef.current);
  }, [phraseVisible, activeTab]);

  useEffect(() => {
    if (renaming) {
      const input = renameInputRef.current;
      input?.focus();
      input?.select();
    } else if (focusRenameAfterCloseRef.current) {
      focusRenameAfterCloseRef.current = false;
      renameButtonRef.current?.focus();
    }
  }, [renaming]);

  const secretsRequestIdRef = useRef(0);

  const loadSecrets = async (): Promise<void> => {
    if (fileMode || secrets || secretsLoading) return;
    const activePort = resolvePort();
    if (!activePort) {
      setSecretsError('The data worker is unavailable in this browser.');
      return;
    }
    const requestId = secretsRequestIdRef.current + 1;
    secretsRequestIdRef.current = requestId;
    setSecretsLoading(true);
    setSecretsError(null);
    try {
      const exported = await exportSyncSecrets(activePort);
      if (mountedRef.current && secretsRequestIdRef.current === requestId) {
        setSecrets(exported);
      }
    } catch (err) {
      if (mountedRef.current && secretsRequestIdRef.current === requestId) {
        setSecretsError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current && secretsRequestIdRef.current === requestId) {
        setSecretsLoading(false);
      }
    }
  };

  useEffect(() => {
    if (!fileMode && !loading && status.paired && activeTab === 'pair' && !secrets && !secretsError) {
      void loadSecrets();
    }
  }, [activeTab, fileMode, loading, secrets, secretsError, status.paired]);

  useEffect(() => {
    // Capture & strip `#sync=` (or accidental `?sync=`) immediately on load.
    const captured = captureAndStripPairingFromLocation();
    if (fileMode) {
      if (captured.secret || captured.error) {
        setError(
          'This pairing link was removed from the address bar because sync cannot run on file://. Open PPBoard over https:// and use the link there.',
        );
      }
      setLoading(false);
      return;
    }

    const activePort = resolvePort();
    if (!activePort) {
      setLoading(false);
      setError(
        'The data worker is unavailable in this browser. Sync is paused while local mode remains accessible.',
      );
      return;
    }

    const unsubscribe = subscribeSyncStatus(activePort, (next) => {
      if (!mountedRef.current) return;
      setStatus(next);
      if (!next.paired) {
        secretsRequestIdRef.current += 1;
        setSecretsLoading(false);
        setSecrets(null);
        setSecretsError(null);
        setPhraseVisible(false);
        setRemoveTarget(null);
        setRotateOpen(false);
        setUnlinkOpen(false);
      }
    });

    const onVisibility = (): void => {
      void setSyncVisibility(activePort, document.visibilityState === 'visible').catch(
        () => undefined,
      );
    };
    const onOnline = (): void => {
      void setSyncOnline(activePort, true).catch(() => undefined);
    };
    const onOffline = (): void => {
      void setSyncOnline(activePort, false).catch(() => undefined);
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);

    const applyCapturedPairing = async (capturedValue: {
      secret: string | null;
      error: string | null;
    }): Promise<void> => {
      if (capturedValue.error) {
        setError(capturedValue.error);
      }
      if (!capturedValue.secret) return;
      setBusyAction('pairing');
      setError(capturedValue.error);
      setNotice('Pairing with link. Secret stripped from the address bar.');
      try {
        const result = await pairSync(activePort, capturedValue.secret);
        if (!mountedRef.current) return;
        secretsRequestIdRef.current += 1;
        setSecretsLoading(false);
        setStatus(result.status);
        setSecrets(null);
        setSecretsError(null);
        setPhraseVisible(false);
        setActiveTab('network');
        setNotice(
          result.merged > 0
            ? `Paired and merged ${result.merged} ${result.merged === 1 ? 'event' : 'events'}.`
            : 'Device paired. Encrypted sync is active.',
        );
        if (result.readOnly) {
          setError(
            'A newer event schema was received. This tab switched to read-only mode to keep your data safe.',
          );
        }
      } catch (err) {
        if (mountedRef.current) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mountedRef.current) {
          setLoading(false);
          setBusyAction(null);
        }
      }
    };

    const onHashChange = (): void => {
      const next = captureAndStripPairingFromLocation();
      if (next.secret || next.error) {
        void applyCapturedPairing(next);
      }
    };
    window.addEventListener('hashchange', onHashChange);

    void (async () => {
      try {
        if (captured.secret || captured.error) {
          await applyCapturedPairing(captured);
          if (captured.secret) return;
        }
        if (initialStatus === undefined) {
          const initial = await getSyncStatus(activePort);
          if (mountedRef.current && initial) setStatus(initial);
        }
      } catch (err) {
        if (mountedRef.current) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (mountedRef.current) {
          setLoading(false);
          setBusyAction(null);
        }
      }
    })();

    return () => {
      unsubscribe();
      window.removeEventListener('hashchange', onHashChange);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
    // Intentionally runs once on mount for the active port.
  }, [fileMode]);

  const handleEnableNew = async (): Promise<void> => {
    const activePort = resolvePort();
    if (!activePort || busyAction) return;
    setBusyAction('enable');
    setPairError(null);
    setError(null);
    setNotice(null);
    try {
      const result = await enableSyncNew(activePort);
      if (!mountedRef.current) return;
      secretsRequestIdRef.current += 1;
      setSecretsLoading(false);
      setStatus(result.status);
      setSecrets({
        masterSecretB64Url: result.masterSecretB64Url,
        recoveryPhrase: result.recoveryPhrase,
        mailboxId: result.mailboxId,
      });
      setSecretsError(null);
      setPhraseVisible(false);
      setActiveTab('pair');
      setNotice('Sync enabled. Save your 24-word recovery phrase before closing this page.');
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handlePairSubmit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    const activePort = resolvePort();
    const value = pairInput.trim();
    if (!activePort || busyAction) return;
    if (!value) {
      setPairError(
        'Paste a #sync= pairing link, 24-word recovery phrase, or 43-character Sync Key.',
      );
      return;
    }
    setBusyAction('pair');
    setPairError(null);
    setError(null);
    setNotice(null);
    try {
      const result = await pairSync(activePort, value);
      if (!mountedRef.current) return;
      secretsRequestIdRef.current += 1;
      setSecretsLoading(false);
      setStatus(result.status);
      setPairInput('');
      setPairError(null);
      setSecrets(null);
      setSecretsError(null);
      setPhraseVisible(false);
      setActiveTab('network');
      setNotice(
        result.merged > 0
          ? `Paired and merged ${result.merged} ${result.merged === 1 ? 'event' : 'events'}.`
          : 'Device paired. Encrypted sync is active.',
      );
      if (result.readOnly) {
        setError(
          'A newer event schema was received. This tab switched to read-only mode to keep your data safe.',
        );
      }
    } catch (err) {
      if (mountedRef.current) {
        setPairError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleSyncNow = async (): Promise<void> => {
    const activePort = resolvePort();
    if (!activePort || busyAction) return;
    setBusyAction('sync');
    setError(null);
    try {
      const next = await syncNow(activePort);
      if (!mountedRef.current) return;
      setStatus(next);
      setNotice(next.state === 'synced' ? 'Sync complete.' : null);
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleDisable = async (): Promise<void> => {
    const activePort = resolvePort();
    if (!activePort || busyAction) return;
    setBusyAction('disable');
    setError(null);
    try {
      const next = await disableSync(activePort);
      if (!mountedRef.current) return;
      setStatus(next);
      setNotice('Sync paused. Local data and pairing keys stay untouched.');
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleResume = async (): Promise<void> => {
    const activePort = resolvePort();
    if (!activePort || busyAction) return;
    setBusyAction('resume');
    setError(null);
    try {
      const next = await resumeSync(activePort);
      if (!mountedRef.current) return;
      setStatus(next);
      setNotice('Sync resumed.');
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleUnlinkOnly = async (): Promise<void> => {
    const activePort = resolvePort();
    if (!activePort || busyAction) return;
    setBusyAction('unlink');
    setError(null);
    setUnlinkError(null);
    try {
      const next = await unlinkSync(activePort);
      if (!mountedRef.current) return;
      secretsRequestIdRef.current += 1;
      setSecretsLoading(false);
      setStatus(next);
      setSecrets(null);
      setSecretsError(null);
      setPhraseVisible(false);
      setUnlinkOpen(false);
      setPairError(null);
      setActiveTab('network');
      setNotice('This device was unlinked. Local events remain intact in this browser.');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (mountedRef.current) {
        if (unlinkOpen) {
          setUnlinkError(message);
        } else {
          setError(message);
        }
      }
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleConfirmRemove = async (): Promise<void> => {
    const target = removeTarget;
    if (!target || busyAction) return;
    const activePort = resolvePort();
    if (!activePort) {
      setRemoveError('The data worker is unavailable in this browser.');
      return;
    }
    setBusyAction('remove');
    setRemoveError(null);
    try {
      const next = await removeSyncDevice(activePort, target.deviceId);
      if (!mountedRef.current) return;
      const targetLabel = target.name || 'Paired device';
      setStatus(next);
      setRemoveTarget(null);
      setNotice(
        `Removed "${targetLabel}". It will disconnect the next time it comes online.`,
      );
    } catch (err) {
      if (mountedRef.current) {
        setRemoveError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleConfirmRotate = async (): Promise<void> => {
    if (busyAction) return;
    const activePort = resolvePort();
    if (!activePort) {
      setRotateError('The data worker is unavailable in this browser.');
      return;
    }
    setBusyAction('rotate');
    setRotateError(null);
    setError(null);
    try {
      const result = await rotateSyncKey(activePort);
      if (!mountedRef.current) return;
      secretsRequestIdRef.current += 1;
      setSecretsLoading(false);
      setStatus(result.status);
      setSecrets({
        masterSecretB64Url: result.masterSecretB64Url,
        recoveryPhrase: result.recoveryPhrase,
        mailboxId: result.mailboxId,
      });
      setSecretsError(null);
      setPhraseVisible(false);
      setRotateOpen(false);
      setActiveTab('pair');
      setNotice(
        result.oldMailboxDeleted
          ? 'Sync Key rotated. Save your new 24-word phrase and re-pair your other devices.'
          : 'Sync Key rotated. Your new mailbox is active, but deleting the old mailbox could not be confirmed.',
      );
    } catch (err) {
      if (mountedRef.current) {
        setRotateError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleLocalWipe = (): void => {
    setWipeBusy(true);
    setWipeError(null);
    void wipeAll()
      .then(() => {
        clearSnapshots();
        secretsRequestIdRef.current += 1;
        setSecretsLoading(false);
        setSecrets(null);
        setSecretsError(null);
        setPhraseVisible(false);
        setWipeOpen(false);
        setNotice('Local data wiped.');
        globalThis.location?.reload();
      })
      .catch((err: unknown) => {
        if (mountedRef.current) {
          setWipeError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (mountedRef.current) setWipeBusy(false);
      });
  };

  const devices = useMemo(() => connectedDevices(status), [status]);
  const currentDevice = devices.find((device) => device.isCurrent) ?? null;
  const currentDeviceName = currentDevice?.name ?? status.deviceName ?? '';

  const openRename = (): void => {
    renameComposingRef.current = false;
    setRenameValue(currentDeviceName);
    setRenameError(null);
    setRenaming(true);
  };

  const closeRename = (returnFocus: boolean = true): void => {
    renameComposingRef.current = false;
    focusRenameAfterCloseRef.current = returnFocus;
    setRenameError(null);
    setRenaming(false);
  };

  const submitRename = async (): Promise<void> => {
    if (busyAction) return;
    setBusyAction('rename');
    setRenameError(null);
    const result = await submitDeviceRename(resolvePort(), renameValue);
    if (!mountedRef.current) return;
    setBusyAction(null);
    if (!result.ok) {
      setRenameError(result.error);
      renameInputRef.current?.focus();
      return;
    }
    setStatus(result.status);
    setNotice('Device renamed.');
    renameComposingRef.current = false;
    focusRenameAfterCloseRef.current = true;
    setRenaming(false);
  };

  const handleRenameSubmit = (event: React.FormEvent): void => {
    event.preventDefault();
    if (renameComposingRef.current) return;
    void submitRename();
  };

  const handleRenameKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      if (busyAction !== 'rename') closeRename();
      return;
    }
    if (event.key !== 'Enter') return;
    if (renameComposingRef.current || isImeComposing(event)) {
      event.preventDefault();
      return;
    }
    event.preventDefault();
    void submitRename();
  };

  const badge = statusMeta(status, loading, fileMode);
  const presence = presenceFor(status);
  const shareUrl = secrets ? buildSyncShareUrl(pageOrigin, secrets.masterSecretB64Url) : '';
  const renderNow = now ?? Date.now();
  const lastSyncedRelative = formatRelativeTime(status.lastSyncedAt, renderNow);
  const queueText = queueSummaryText(status);
  const graphSummary = graphSummaryText(status);

  return (
    <div className="sync-page" data-state={badge.key}>
      <header className="sync-bar">
        <a className="sync-brand" href={homeLink} aria-label="PPBoard Home">
          <BrandMark size={20} />
          <span className="sync-wordmark">PPBoard</span>
        </a>
        <nav className="sync-nav" aria-label="Sync navigation">
          <a className="sync-nav-link motion-press" href={manualLink}>
            Guide
          </a>
          <a className="sync-nav-link sync-nav-primary motion-press" href={dashboardLink}>
            Open Dashboard
          </a>
        </nav>
      </header>

      <main className="sync-main">
        {fileMode ? (
          <>
            <header className="sync-status-strip">
              <div className="sync-strip-main">
                <div className="sync-title-line">
                  <Icon name="sync" size={20} />
                  <h1 className="sync-title">Sync</h1>
                  <span
                    className="sync-badge"
                    data-state={badge.key}
                    role="status"
                    aria-live="polite"
                  >
                    <span className="sync-badge-dot" aria-hidden="true" />
                    {badge.label}
                  </span>
                </div>
              </div>
            </header>

            <section className="sync-panel sync-panel-warn" aria-labelledby="sync-file-title">
              <h2 className="sync-panel-title" id="sync-file-title">
                <AlertIcon className="sync-warn-icon" /> Sync is unavailable from a local file
                (file://)
              </h2>
              <p className="sync-body">
                Browsers treat <code>file://</code> pages as an opaque origin, blocking WebCrypto
                keys, ES-module worker networking, and same-origin relay connections.
              </p>
              <p className="sync-hint">
                Open PPBoard over <code>https://</code> (or <code>localhost</code>) to enable
                cross-device sync.
              </p>
              <div className="sync-actions">
                <a className="sync-btn sync-btn-primary motion-press" href={dashboardLink}>
                  Open Dashboard
                </a>
                <a className="sync-btn motion-press" href={manualLink}>
                  Read the Guide
                </a>
              </div>
            </section>

            <IosStorageNote />
          </>
        ) : (
          <>
            {loading ? (
              <>
                <header className="sync-status-strip" aria-busy="true" aria-label="Loading sync status">
                  <div className="sync-strip-main">
                    <div className="sync-title-line">
                      <Icon name="sync" size={20} />
                      <h1 className="sync-title">Sync</h1>
                      <span
                        className="sync-badge"
                        data-state={badge.key}
                        role="status"
                        aria-live="polite"
                      >
                        <span className="sync-badge-dot" aria-hidden="true" />
                        {badge.label}
                      </span>
                    </div>
                    <p className="sync-strip-meta" role="status">
                      Checking local sync state…
                    </p>
                  </div>
                </header>
              </>
            ) : null}

            {!loading && !status.paired ? (
              <>
                <header className="sync-status-strip">
                  <div className="sync-strip-main">
                    <div className="sync-title-line">
                      <Icon name="sync" size={20} />
                      <h1 className="sync-title">Sync</h1>
                      <span
                        className="sync-badge"
                        data-state={badge.key}
                        role="status"
                        aria-live="polite"
                      >
                        <span className="sync-badge-dot" aria-hidden="true" />
                        {badge.label}
                      </span>
                    </div>
                    <p className="sync-strip-meta">
                      Local-only by default. Opt in for accountless, end-to-end encrypted sync.
                    </p>
                  </div>
                </header>

                {status.removedByPeer ? (
                  <p className="sync-alert-banner" role="status">
                    <AlertIcon className="sync-warn-icon" />
                    <span>
                      This device was removed from sync by another device. Your local schedule and
                      notes are still here. Pair again or start a new sync mailbox below.
                    </span>
                  </p>
                ) : null}

                {error ? (
                  <div className="sync-error-line" role="alert">
                    <span>{error}</span>
                    <button
                      type="button"
                      className="sync-banner-dismiss"
                      aria-label="Dismiss error"
                      onClick={() => setError(null)}
                    >
                      <CloseIcon className="sync-dismiss-icon" />
                    </button>
                  </div>
                ) : null}

                {notice ? (
                  <div className="sync-success-line" role="status">
                    <span>{notice}</span>
                    <button
                      type="button"
                      className="sync-banner-dismiss"
                      aria-label="Dismiss notice"
                      onClick={() => setNotice(null)}
                    >
                      <CloseIcon className="sync-dismiss-icon" />
                    </button>
                  </div>
                ) : null}

                {status.lastError ? (
                  <p className="sync-error-line" role="alert">
                    Last error: {status.lastError}
                  </p>
                ) : null}

                <div className="sync-setup-grid">
                  <section
                    className="sync-panel sync-panel-optin"
                    aria-labelledby="sync-disclosure-title"
                  >
                    <div className="sync-panel-head">
                      <h2 className="sync-panel-title" id="sync-disclosure-title">
                        Start encrypted sync
                      </h2>
                      <p className="sync-hint">
                        Generates a random 256-bit key in this browser.
                      </p>
                    </div>
                    <ul className="sync-list">
                      <li>No account, email, password, or telemetry.</li>
                      <li className="sync-list-tip">
                        <span>
                          End-to-end encrypted on Cloudflare Durable Objects (or self-hosted
                          relay).
                        </span>
                        <InfoTip topic="encrypted relay">
                          The relay stores ciphertext only and cannot read your data. It can still
                          see your IP address, chunk sizes, and sync timing.
                        </InfoTip>
                      </li>
                      <li>Zero network traffic until you turn it on.</li>
                    </ul>
                    <div className="sync-actions">
                      <button
                        type="button"
                        className="sync-btn sync-btn-primary motion-press"
                        onClick={() => void handleEnableNew()}
                        disabled={busyAction !== null}
                      >
                        {busyAction === 'enable' ? 'Enabling…' : 'Enable Sync'}
                      </button>
                    </div>
                  </section>

                  <section className="sync-panel" aria-labelledby="sync-pair-existing-title">
                    <div className="sync-panel-head">
                      <h2 className="sync-panel-title" id="sync-pair-existing-title">
                        Pair existing device
                      </h2>
                      <p className="sync-hint">
                        Paste a <code>#sync=</code> link, 24-word phrase, or 43-character key.
                      </p>
                    </div>
                    <form className="sync-field" onSubmit={(e) => void handlePairSubmit(e)}>
                      <label className="sync-label" htmlFor="sync-pair-input">
                        Pairing link or 24-word recovery phrase
                      </label>
                      <textarea
                        id="sync-pair-input"
                        className="sync-textarea"
                        value={pairInput}
                        onChange={(e) => {
                          setPairInput(e.target.value);
                          if (pairError) setPairError(null);
                        }}
                        placeholder="https://…/sync#sync=… or word1 word2 … word24"
                        autoComplete="off"
                        spellCheck={false}
                        aria-invalid={pairError ? 'true' : undefined}
                        aria-describedby={pairError ? 'sync-pair-error' : undefined}
                        disabled={busyAction !== null}
                      />
                      {pairError ? (
                        <p id="sync-pair-error" className="sync-inline-error" role="alert">
                          {pairError}
                        </p>
                      ) : null}
                      <div className="sync-actions">
                        <button
                          type="submit"
                          className="sync-btn motion-press"
                          disabled={busyAction !== null}
                        >
                          {busyAction === 'pair' ? 'Pairing…' : 'Pair & restore'}
                        </button>
                      </div>
                    </form>
                  </section>
                </div>

                <IosStorageNote />
              </>
            ) : null}

            {!loading && status.paired ? (
              <>
                <header className="sync-status-strip" aria-label="Sync status">
                  <div className="sync-strip-main">
                    <div className="sync-title-line">
                      <Icon name="sync" size={20} />
                      <h1 className="sync-title">Sync</h1>
                      <span
                        className="sync-badge"
                        data-state={badge.key}
                        role="status"
                        aria-live="polite"
                      >
                        <span className="sync-badge-dot" aria-hidden="true" />
                        {badge.label}
                      </span>
                    </div>
                    <div className="sync-strip-meta">
                      <span className="sync-meta-item">{queueText}</span>
                      <span className="sync-meta-sep" aria-hidden="true">
                        ·
                      </span>
                      <span className="sync-meta-item" ref={timestampRef}>
                        Last synced <strong>{lastSyncedRelative}</strong>
                      </span>
                    </div>
                  </div>
                  <div className="sync-strip-action">
                    {!status.enabled &&
                    status.state !== 'rollback-warning' &&
                    status.state !== 'deleted' ? (
                      <button
                        type="button"
                        className="sync-btn sync-btn-primary motion-press"
                        onClick={() => void handleResume()}
                        disabled={busyAction !== null}
                      >
                        {busyAction === 'resume' ? 'Resuming…' : 'Resume sync'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="sync-btn sync-btn-primary motion-press"
                        onClick={() => void handleSyncNow()}
                        disabled={
                          busyAction !== null ||
                          !status.enabled ||
                          status.state === 'syncing' ||
                          status.state === 'rollback-warning' ||
                          status.state === 'deleted'
                        }
                      >
                        {busyAction === 'sync' || status.state === 'syncing'
                          ? 'Syncing…'
                          : 'Sync now'}
                      </button>
                    )}
                  </div>
                </header>

                {error ? (
                  <div className="sync-error-line" role="alert">
                    <span>{error}</span>
                    <button
                      type="button"
                      className="sync-banner-dismiss"
                      aria-label="Dismiss error"
                      onClick={() => setError(null)}
                    >
                      <CloseIcon className="sync-dismiss-icon" />
                    </button>
                  </div>
                ) : null}

                {notice ? (
                  <div className="sync-success-line" role="status">
                    <span>{notice}</span>
                    <button
                      type="button"
                      className="sync-banner-dismiss"
                      aria-label="Dismiss notice"
                      onClick={() => setNotice(null)}
                    >
                      <CloseIcon className="sync-dismiss-icon" />
                    </button>
                  </div>
                ) : null}

                {status.lastError && status.state !== 'rollback-warning' ? (
                  <p className="sync-error-line" role="alert">
                    Last error: {status.lastError}
                  </p>
                ) : null}

                {status.state === 'rollback-warning' ? (
                  <section
                    className="sync-alert-banner sync-alert-block"
                    aria-labelledby="sync-rollback-title"
                  >
                    <div className="sync-alert-copy">
                      <h2 className="sync-alert-title" id="sync-rollback-title">
                        <AlertIcon className="sync-warn-icon" /> Relay rollback detected — sync
                        paused
                      </h2>
                      <p className="sync-alert-text">
                        The relay reported an older cursor or sequence than previously observed.
                      </p>
                      {status.rollbackReasons.length > 0 ? (
                        <ul className="sync-list">
                          {status.rollbackReasons.map((reason, idx) => (
                            <li key={`${reason.kind}-${idx}`}>{formatRollbackReason(reason)}</li>
                          ))}
                        </ul>
                      ) : null}
                    </div>
                    <div className="sync-actions">
                      <button
                        type="button"
                        className="sync-btn sync-btn-sm motion-press"
                        onClick={() => void handleUnlinkOnly()}
                        disabled={busyAction !== null}
                      >
                        Unlink this device
                      </button>
                      <button
                        type="button"
                        className="sync-btn sync-btn-danger sync-btn-sm motion-press"
                        onClick={() => setWipeOpen(true)}
                        disabled={busyAction !== null}
                      >
                        Wipe / Unlink…
                      </button>
                    </div>
                  </section>
                ) : null}

                {status.state === 'deleted' ? (
                  <section
                    className="sync-alert-banner sync-alert-block"
                    aria-labelledby="sync-deleted-title"
                  >
                    <div className="sync-alert-copy">
                      <h2 className="sync-alert-title" id="sync-deleted-title">
                        <AlertIcon className="sync-warn-icon" /> Encrypted mailbox deleted on
                        another device
                      </h2>
                      <p className="sync-alert-text">
                        Sync is stopped so cleared records cannot resurrect.
                      </p>
                    </div>
                    <div className="sync-actions">
                      <button
                        type="button"
                        className="sync-btn sync-btn-primary sync-btn-sm motion-press"
                        onClick={() => void handleUnlinkOnly()}
                        disabled={busyAction !== null}
                      >
                        Unlink this device
                      </button>
                      <button
                        type="button"
                        className="sync-btn sync-btn-danger sync-btn-sm motion-press"
                        onClick={() => setWipeOpen(true)}
                        disabled={busyAction !== null}
                      >
                        Wipe local data…
                      </button>
                    </div>
                  </section>
                ) : null}

                <Tabs<SyncTabId>
                  className="sync-tabs-root"
                  value={activeTab}
                  onValueChange={(next) => {
                    if (next === 'network' || next === 'pair' || next === 'manage') {
                      setActiveTab(next);
                    }
                  }}
                >
                  <TabsList className="sync-tabs" aria-label="Sync sections">
                    <TabsTab className="sync-tab" value="network">
                      <span>Network</span>
                      <span className="sync-tab-count">{devices.length}</span>
                    </TabsTab>
                    <TabsTab className="sync-tab" value="pair">
                      Pair &amp; Backup
                    </TabsTab>
                    <TabsTab className="sync-tab" value="manage">
                      Manage
                    </TabsTab>
                  </TabsList>

                  <TabsPanel className="sync-tabpanel" value="network">
                    <div className="sync-network-grid">
                      <section className="sync-graph-pane" aria-labelledby="sync-graph-title">
                        <div className="sync-pane-head">
                          <div className="sync-pane-head-row">
                            <h2 className="sync-pane-title" id="sync-graph-title">
                              Topology
                            </h2>
                            <InfoTip topic="encrypted relay">
                              A zero-knowledge Cloudflare Durable Object stores ciphertext only.
                              It still sees your network IP address, chunk sizes, and sync timing.
                            </InfoTip>
                          </div>
                          <p className="sync-pane-caption">{graphSummary}</p>
                        </div>
                        <div className="sync-graph-plate">
                          <SyncGraph status={status} timestampRef={timestampRef} />
                        </div>
                      </section>

                      <section className="sync-devices-pane" aria-labelledby="sync-devices-title">
                        <div className="sync-pane-head sync-pane-head-split">
                          <div className="sync-pane-head-row">
                            <h2 className="sync-pane-title" id="sync-devices-title">
                              Connected devices
                            </h2>
                            <InfoTip topic="connected devices">
                              Up to {MAX_SYNC_DEVICES} devices can sync to one mailbox as equal
                              peers. Remove disconnects a device next time it connects and frees
                              its slot while keeping its local data — use Rotate Sync Key if a
                              device was lost or stolen.
                            </InfoTip>
                          </div>
                          <span className="sync-device-quota">
                            {devices.length} / {MAX_SYNC_DEVICES} devices
                          </span>
                        </div>

                        {devices.length > 0 ? (
                          <ul className="sync-devices" aria-label="Connected devices">
                            {devices.map((device) => {
                              const isCurrent = Boolean(device.isCurrent);
                              const lastActive = formatRelativeTime(
                                device.lastActiveAt || (isCurrent ? status.lastSyncedAt : null),
                                renderNow,
                              );
                              const name = device.name || 'This device';
                              const rowPresence = isCurrent
                                ? presence
                                : peerPresence(device.lastActiveAt, renderNow);
                              return (
                                <li
                                  key={device.deviceId}
                                  className="sync-device-row"
                                  data-current={isCurrent ? 'true' : 'false'}
                                >
                                  <span className="sync-device-icon" aria-hidden="true">
                                    <DeviceIcon platform={device.platform} />
                                  </span>
                                  <div className="sync-device-main">
                                    <div className="sync-device-title-line">
                                      <span className="sync-device-name">{name}</span>
                                      {isCurrent ? (
                                        <span className="sync-device-tag">(This device)</span>
                                      ) : null}
                                      <span
                                        className="sync-device-presence"
                                        data-state={rowPresence.key}
                                      >
                                        <span className="sync-presence-dot" aria-hidden="true" />
                                        {rowPresence.word}
                                      </span>
                                    </div>
                                    <p className="sync-device-meta">Last active: {lastActive}</p>
                                    {isCurrent && renaming ? (
                                      <form className="sync-rename-form" onSubmit={handleRenameSubmit}>
                                        <label className="sync-label" htmlFor="sync-device-rename">
                                          Device name
                                        </label>
                                        <div className="sync-rename-row">
                                          <input
                                            id="sync-device-rename"
                                            ref={renameInputRef}
                                            className="sync-input"
                                            type="text"
                                            value={renameValue}
                                            maxLength={64}
                                            autoComplete="off"
                                            spellCheck={false}
                                            onChange={(event) => {
                                              setRenameValue(event.target.value);
                                              if (renameError) setRenameError(null);
                                            }}
                                            onCompositionStart={() => {
                                              renameComposingRef.current = true;
                                            }}
                                            onCompositionEnd={() => {
                                              renameComposingRef.current = false;
                                            }}
                                            onKeyDown={handleRenameKeyDown}
                                            aria-invalid={renameError ? 'true' : undefined}
                                            aria-describedby={
                                              renameError ? 'sync-rename-error' : undefined
                                            }
                                            disabled={busyAction === 'rename'}
                                          />
                                          <button
                                            type="submit"
                                            className="sync-btn sync-btn-primary sync-btn-sm motion-press"
                                            disabled={busyAction !== null}
                                          >
                                            {busyAction === 'rename' ? 'Saving…' : 'Save'}
                                          </button>
                                          <button
                                            type="button"
                                            className="sync-btn sync-btn-sm motion-press"
                                            onClick={() => closeRename()}
                                            disabled={busyAction === 'rename'}
                                          >
                                            Cancel
                                          </button>
                                        </div>
                                        {renameError ? (
                                          <p
                                            className="sync-inline-error"
                                            id="sync-rename-error"
                                            role="alert"
                                          >
                                            {renameError}
                                          </p>
                                        ) : null}
                                      </form>
                                    ) : null}
                                  </div>
                                  {isCurrent && !renaming ? (
                                    <button
                                      ref={renameButtonRef}
                                      type="button"
                                      className="sync-btn sync-btn-sm sync-row-action motion-press"
                                      onClick={openRename}
                                      disabled={busyAction !== null}
                                    >
                                      Rename
                                    </button>
                                  ) : null}
                                  {!isCurrent ? (
                                    <button
                                      type="button"
                                      className="sync-btn sync-btn-sm sync-row-action motion-press"
                                      aria-label={`Remove ${name}`}
                                      onClick={() => {
                                        setRemoveError(null);
                                        setRemoveTarget(device);
                                      }}
                                      disabled={busyAction !== null}
                                    >
                                      Remove
                                    </button>
                                  ) : null}
                                </li>
                              );
                            })}
                          </ul>
                        ) : (
                          <p className="sync-hint">No paired devices reported yet.</p>
                        )}
                      </section>
                    </div>
                  </TabsPanel>

                  <TabsPanel className="sync-tabpanel" value="pair">
                    {secretsLoading ? (
                      <p className="sync-hint" role="status">
                        Loading pairing details…
                      </p>
                    ) : null}

                    {secretsError ? (
                      <div className="sync-error-row" role="alert">
                        <span>Could not load pairing details: {secretsError}</span>
                        <button
                          type="button"
                          className="sync-btn sync-btn-sm motion-press"
                          onClick={() => {
                            setSecretsError(null);
                            void loadSecrets();
                          }}
                        >
                          Retry
                        </button>
                      </div>
                    ) : null}

                    {secrets ? (
                      <div className="sync-pair-grid">
                        <section className="sync-pair-pane" aria-labelledby="sync-pair-pane-title">
                          <div className="sync-pane-head sync-pane-head-row">
                            <h2 className="sync-pane-title" id="sync-pair-pane-title">
                              <LinkIcon className="sync-title-icon" /> Pair another device
                            </h2>
                          </div>
                          <div className="sync-qr-block">
                            <SyncQrCode value={shareUrl} />
                            <div className="sync-field sync-link-field">
                              <div className="sync-label-row">
                                <label className="sync-label" htmlFor="sync-share-link">
                                  Pairing link
                                </label>
                                <InfoTip topic="pairing links">
                                  The secret stays in the #sync= URL fragment (never sent over
                                  HTTP) and is stripped immediately on load. For manual entry, open
                                  Sync → Pair existing device → Pair &amp; restore.
                                </InfoTip>
                              </div>
                              <div className="sync-copy-row">
                                <input
                                  id="sync-share-link"
                                  type="text"
                                  className="sync-input"
                                  readOnly
                                  value={shareUrl}
                                />
                                <CopyButton
                                  text={shareUrl}
                                  label="Copy link"
                                  ariaLabel="Copy pairing link"
                                />
                              </div>
                              <p className="sync-hint">
                                {devices.length >= MAX_SYNC_DEVICES
                                  ? `All ${MAX_SYNC_DEVICES} device slots are in use. Remove a device on the Network tab before pairing another browser.`
                                  : "Scan with phone or paste straight into another browser's address bar."}
                              </p>
                            </div>
                          </div>
                        </section>

                        <section
                          className="sync-pair-pane"
                          aria-labelledby="sync-recovery-pane-title"
                        >
                          <div className="sync-pane-head sync-pane-head-row">
                            <h2 className="sync-pane-title" id="sync-recovery-pane-title">
                              <KeyIcon className="sync-title-icon" /> 24-word recovery phrase
                            </h2>
                            <InfoTip topic="24-word recovery phrase">
                              Encodes your random 256-bit Sync Key (2^256 possibilities). The
                              BIP-39 word list is public, but your sequence of 24 words is unique
                              and secret.
                            </InfoTip>
                          </div>

                          <div className="sync-actions">
                            <button
                              type="button"
                              className="sync-btn motion-press"
                              aria-expanded={phraseVisible}
                              onClick={() => setPhraseVisible((prev) => !prev)}
                            >
                              {phraseVisible
                                ? 'Hide recovery phrase'
                                : 'Reveal 24-word recovery phrase'}
                            </button>
                            <CopyButton
                              text={secrets.recoveryPhrase}
                              label="Copy phrase"
                              ariaLabel="Copy 24-word recovery phrase"
                            />
                          </div>

                          {phraseVisible ? (
                            <div
                              className="sync-phrase-box"
                              data-testid="recovery-phrase"
                              ref={phraseBoxRef}
                            >
                              {secrets.recoveryPhrase
                                .trim()
                                .split(/\s+/)
                                .map((word, index, words) => (
                                  <Fragment key={`${index}-${word}`}>
                                    <span className="sync-phrase-word">{word}</span>
                                    {index < words.length - 1 ? ' ' : ''}
                                  </Fragment>
                                ))}
                            </div>
                          ) : (
                            <p className="sync-hint">
                              Store this phrase offline. Anyone with it can read and write your
                              synced data.
                            </p>
                          )}

                          <div className="sync-warning-box" role="note">
                            <AlertIcon className="sync-warning-icon" />
                            <p>
                              If you lose every paired device and this phrase, your backup cannot
                              be recovered.
                            </p>
                          </div>
                        </section>
                      </div>
                    ) : !secretsLoading && !secretsError ? (
                      <p className="sync-hint">Pairing details are unavailable right now.</p>
                    ) : null}

                    <footer className="sync-tab-footer">
                      <IosStorageNote />
                    </footer>
                  </TabsPanel>

                  <TabsPanel className="sync-tabpanel" value="manage">
                    <div className="sync-manage-grid">
                      <section className="sync-manage-pane" aria-labelledby="sync-controls-title">
                        <h2 className="sync-pane-title" id="sync-controls-title">
                          Sync controls
                        </h2>
                        <div className="sync-control-list">
                          <div className="sync-control-row">
                            <div className="sync-control-copy">
                              <span className="sync-control-name">
                                {status.enabled ? 'Pause sync' : 'Resume sync'}
                              </span>
                              <span className="sync-hint">
                                {status.enabled
                                  ? 'Stops network syncing while keeping local data and keys.'
                                  : 'Reconnects and resumes syncing queued changes.'}
                              </span>
                            </div>
                            {status.enabled ? (
                              <button
                                type="button"
                                className="sync-btn sync-btn-sm motion-press"
                                onClick={() => void handleDisable()}
                                disabled={busyAction !== null}
                              >
                                Disable without wiping
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="sync-btn sync-btn-sm motion-press"
                                onClick={() => void handleResume()}
                                disabled={busyAction !== null}
                              >
                                Resume sync
                              </button>
                            )}
                          </div>

                          <div className="sync-control-row">
                            <div className="sync-control-copy">
                              <span className="sync-control-name sync-label-row">
                                <span>Rotate Sync Key</span>
                                <InfoTip topic="rotating your Sync Key">
                                  Generates a brand-new 256-bit Sync Key, 24-word recovery phrase,
                                  and encrypted mailbox. Uploads this browser&apos;s local data
                                  first, then deletes the old mailbox — disconnecting every other
                                  device until you re-pair them with the new phrase or QR.
                                </InfoTip>
                              </span>
                              <span className="sync-hint">
                                Replaces your 24-word phrase and disconnects all other devices.
                              </span>
                            </div>
                            <button
                              type="button"
                              className="sync-btn sync-btn-danger sync-btn-sm motion-press"
                              onClick={() => {
                                setRotateError(null);
                                setRotateOpen(true);
                              }}
                              disabled={busyAction !== null}
                            >
                              Rotate Sync Key…
                            </button>
                          </div>

                          <div className="sync-control-row">
                            <div className="sync-control-copy">
                              <span className="sync-control-name">Unlink or wipe</span>
                              <span className="sync-hint">
                                Disconnect this browser without losing local data, or wipe data.
                              </span>
                            </div>
                            <div className="sync-control-actions">
                              <button
                                type="button"
                                className="sync-btn sync-btn-sm motion-press"
                                onClick={() => {
                                  setUnlinkError(null);
                                  setUnlinkOpen(true);
                                }}
                                disabled={busyAction !== null}
                              >
                                Unlink this device
                              </button>
                              <button
                                type="button"
                                className="sync-btn sync-btn-danger sync-btn-sm motion-press"
                                onClick={() => setWipeOpen(true)}
                                disabled={busyAction !== null}
                              >
                                Wipe / Unlink…
                              </button>
                            </div>
                          </div>
                        </div>
                      </section>

                      <section className="sync-manage-pane" aria-labelledby="sync-tech-title">
                        <h2 className="sync-pane-title" id="sync-tech-title">
                          Technical details
                        </h2>
                        <dl className="sync-facts">
                          <div className="sync-fact-row">
                            <dt>Device ID</dt>
                            <dd>
                              <span title={status.deviceId ?? undefined}>
                                {truncateId(status.deviceId)}
                              </span>
                            </dd>
                          </div>
                          <div className="sync-fact-row">
                            <dt className="sync-label-row">
                              <span>Encrypted mailbox ID</span>
                              <InfoTip topic="encrypted mailbox ID">
                                Opaque server-side Durable Object slot ID for self-hosted
                                debugging. Never needed for pairing.
                              </InfoTip>
                            </dt>
                            <dd className="sync-fact-mailbox">
                              <span title={status.mailboxId ?? undefined}>
                                {truncateId(status.mailboxId)}
                              </span>
                              {status.mailboxId ? (
                                <CopyButton
                                  text={status.mailboxId}
                                  label="Copy"
                                  ariaLabel="Copy mailbox ID"
                                />
                              ) : null}
                            </dd>
                          </div>
                        </dl>
                        <details className="sync-dev-details">
                          <summary className="sync-dev-summary">Developer details</summary>
                          <dl className="sync-facts sync-facts-nested">
                            <div className="sync-fact-row">
                              <dt className="sync-label-row">
                                <span>Observed cursor</span>
                                <InfoTip topic="observed cursor">
                                  The last batch number this browser has read from the relay (like
                                  a bookmark page number). Used to fetch only new updates and spot
                                  if server history ever rolls back.
                                </InfoTip>
                              </dt>
                              <dd>{status.cursor}</dd>
                            </div>
                            <div className="sync-fact-row">
                              <dt className="sync-label-row">
                                <span>Pending queue</span>
                                <InfoTip topic="pending queue">
                                  Local edits waiting in this browser to be encrypted and
                                  uploaded. Zero means everything is backed up.
                                </InfoTip>
                              </dt>
                              <dd>{status.pendingCount}</dd>
                            </div>
                          </dl>
                        </details>
                      </section>
                    </div>
                  </TabsPanel>
                </Tabs>
              </>
            ) : null}
          </>
        )}
      </main>

      <SyncConfirmDialog
        open={removeTarget !== null}
        onOpenChange={(next) => {
          if (!next) {
            setRemoveTarget(null);
            setRemoveError(null);
          }
        }}
        title={`Remove "${removeTarget?.name || 'Paired device'}"?`}
        description="This removes the device from your paired device list."
        consequences={[
          'Disconnects that browser next time it comes online.',
          'Keeps its existing local schedule and notes untouched.',
          'If the device was lost or stolen, use Rotate Sync Key instead.',
        ]}
        confirmLabel="Remove device"
        busyLabel="Removing…"
        busy={busyAction === 'remove'}
        error={removeError}
        onConfirm={() => void handleConfirmRemove()}
      />

      <SyncConfirmDialog
        open={rotateOpen}
        onOpenChange={(next) => {
          setRotateOpen(next);
          if (!next) setRotateError(null);
        }}
        title="Rotate Sync Key?"
        description="This replaces your 256-bit Sync Key, 24-word recovery phrase, and encrypted mailbox."
        consequences={[
          'Generates a brand-new 256-bit Sync Key and 24-word recovery phrase (your old phrase stops working).',
          'Uploads this browser’s local data to a new encrypted mailbox first.',
          'Deletes the old mailbox and disconnects every other paired device — you will need to save the new phrase and re-pair each device.',
        ]}
        confirmLabel="Rotate Sync Key"
        busyLabel="Rotating…"
        busy={busyAction === 'rotate'}
        error={rotateError}
        onConfirm={() => void handleConfirmRotate()}
      />

      <SyncConfirmDialog
        open={unlinkOpen}
        onOpenChange={(next) => {
          setUnlinkOpen(next);
          if (!next) setUnlinkError(null);
        }}
        title="Unlink this device?"
        description="This disconnects this browser from your encrypted sync mailbox."
        consequences={[
          'Keeps your local schedule, backlog, and notes untouched in this browser.',
          'Stops syncing future changes until you pair or enable sync again.',
          'Other paired devices stay connected to the existing mailbox.',
        ]}
        confirmLabel="Unlink this device"
        busyLabel="Unlinking…"
        busy={busyAction === 'unlink'}
        error={unlinkError}
        onConfirm={() => void handleUnlinkOnly()}
      />

      <WipeConfirmDialog
        open={wipeOpen}
        onOpenChange={(next) => {
          if (!wipeBusy) setWipeOpen(next);
        }}
        storage={{
          facts: null,
          wipeBusy,
          wipeError,
          wipe: handleLocalWipe,
        }}
        syncWipe={{
          paired: status.paired,
          onUnlink: async () => {
            const activePort = resolvePort();
            if (!activePort) throw new Error('Data worker is unavailable.');
            const next = await unlinkSync(activePort);
            setStatus(next);
          },
          onDeleteRemoteAndUnlink: async () => {
            const activePort = resolvePort();
            if (!activePort) throw new Error('Data worker is unavailable.');
            const res = await deleteRemoteAndUnlinkSync(activePort);
            setStatus(res.status);
          },
        }}
      />
    </div>
  );
}
