import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { SyncSecretsExport, SyncStatusSnapshot } from '../../core/sync-types';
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
import { SyncGraph, connectedDevices } from './SyncGraph';
import {
  AlertIcon,
  DeviceIcon,
  KeyIcon,
  LinkIcon,
  LockIcon,
  ShieldIcon,
} from './SyncIcons';
import { buildSyncShareUrl, captureAndStripPairingFromLocation } from './pairing-link';
import { revealRecoveryWords } from './motion';
import { encodeQr, qrSvgPath } from './qr';
import './SyncPage.css';

const useIsoLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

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

/** Plain-English queue summary used in the status bar. */
export function queueSummaryText(status: SyncStatusSnapshot): string {
  if (status.pendingCount <= 0) return 'All caught up';
  if (status.pendingCount === 1) return '1 change waiting to sync';
  return `${status.pendingCount} changes waiting to sync`;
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
      ? 'Your device connected through 1 blind encrypted relay; no other devices paired yet.'
      : peerCount === 1
        ? 'Your device and 1 paired device connected through 1 blind encrypted relay.'
        : `Your device and ${peerCount} paired devices connected through 1 blind encrypted relay.`;
  if (status.state === 'offline') return `${topology} Offline — changes stay queued locally.`;
  if (status.state === 'idle' && !status.enabled) return `${topology} Sync is paused.`;
  return topology;
}

function statusSummaryText(status: SyncStatusSnapshot): string {
  switch (status.state) {
    case 'synced':
      return 'Encrypted data is up to date with the relay.';
    case 'syncing':
      return 'Syncing encrypted changes with the relay…';
    case 'offline':
      return 'Offline — changes stay queued and sync automatically when you reconnect.';
    case 'error':
      return 'The last sync attempt failed. Local data stays safe; check your connection and try Sync now.';
    case 'rollback-warning':
      return 'Automatic sync is paused to protect your data.';
    case 'deleted':
      return 'Sync is stopped because the mailbox was deleted on another device.';
    case 'idle':
      return status.enabled
        ? 'Sync is ready.'
        : 'Sync is paused. Local data and pairing keys stay untouched.';
    case 'off':
    default:
      return 'Sync is off. This browser stays local-only and makes no network requests.';
  }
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

export function SyncPage({
  port: portOverride,
  protocol,
  origin: originOverride,
  initialStatus,
  initialSecrets = null,
  initialLoading,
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
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [pairInput, setPairInput] = useState('');
  const [secrets, setSecrets] = useState<SyncSecretsExport | null>(initialSecrets);
  const [pairingVisible, setPairingVisible] = useState<boolean>(initialSecrets !== null);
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
  }, [phraseVisible]);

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
      setError('The data worker is unavailable in this browser. Sync is paused while local mode remains accessible.');
      return;
    }

    const unsubscribe = subscribeSyncStatus(activePort, (next) => {
      if (mountedRef.current) setStatus(next);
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
      setNotice('Pairing with the link provided. Your secret has been stripped from the address bar.');
      try {
        const result = await pairSync(activePort, capturedValue.secret);
        if (!mountedRef.current) return;
        setStatus(result.status);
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
    setError(null);
    setNotice(null);
    try {
      const result = await enableSyncNew(activePort);
      if (!mountedRef.current) return;
      setStatus(result.status);
      setSecrets({
        masterSecretB64Url: result.masterSecretB64Url,
        recoveryPhrase: result.recoveryPhrase,
        mailboxId: result.mailboxId,
      });
      setPairingVisible(true);
      setPhraseVisible(false);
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
      setError('Paste a #sync= pairing link, 24-word recovery phrase, or 43-character Sync Key.');
      return;
    }
    setBusyAction('pair');
    setError(null);
    setNotice(null);
    try {
      const result = await pairSync(activePort, value);
      if (!mountedRef.current) return;
      setStatus(result.status);
      setPairInput('');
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
      if (mountedRef.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const handleTogglePairing = async (): Promise<void> => {
    if (pairingVisible) {
      setPairingVisible(false);
      setPhraseVisible(false);
      return;
    }
    if (secrets) {
      setPairingVisible(true);
      return;
    }
    const activePort = resolvePort();
    if (!activePort || busyAction) return;
    setBusyAction('export');
    setError(null);
    try {
      const exported = await exportSyncSecrets(activePort);
      if (!mountedRef.current) return;
      setSecrets(exported);
      setPairingVisible(true);
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : String(err));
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
    try {
      const next = await unlinkSync(activePort);
      if (!mountedRef.current) return;
      setStatus(next);
      setSecrets(null);
      setPairingVisible(false);
      setPhraseVisible(false);
      setNotice('This device was unlinked. Local events remain intact in this browser.');
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : String(err));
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
        setSecrets(null);
        setPairingVisible(false);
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
  const summaryText = statusSummaryText(status);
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
        <header className="sync-head">
          <div className="sync-title-wrap">
            <Icon name="sync" size={20} />
            <h1 className="sync-title">Sync &amp; encrypted backup</h1>
          </div>
          <p className="sync-subtitle">
            Keep your schedule, backlog, habits, notes, and activity log in sync across devices
            without an account, email, or password.
          </p>
        </header>

        {fileMode ? (
          <section className="sync-panel sync-panel-warn" aria-labelledby="sync-file-title">
            <div className="sync-status-top">
              <span className="sync-badge" data-state={badge.key} role="status" aria-live="polite">
                <span className="sync-badge-dot" aria-hidden="true" />
                {badge.label}
              </span>
            </div>
            <div className="sync-panel-head">
              <h2 className="sync-panel-title" id="sync-file-title">
                <AlertIcon className="sync-warn-icon" /> Sync is unavailable from a local file
                (file://)
              </h2>
              <p className="sync-body">
                Browsers treat <code>file://</code> pages as an opaque origin, which blocks
                WebCrypto sync keys, ES-module worker networking, and same-origin relay
                connections.
              </p>
            </div>
            <p className="sync-hint">
              Your local dashboard still opens normally. To enable cross-device sync or encrypted
              cloud backup, open PPBoard over <code>https://</code> (or <code>localhost</code> for
              local testing).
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
        ) : (
          <>
            {error ? (
              <p className="sync-error-line" role="alert">
                {error}
              </p>
            ) : null}

            {notice ? (
              <p className="sync-success-line" role="status">
                {notice}
              </p>
            ) : null}

            {loading ? (
              <section
                className="sync-status-panel"
                aria-busy="true"
                aria-label="Loading sync status"
              >
                <div className="sync-status-top">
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
                <p className="sync-status-summary" role="status">
                  Checking local sync state…
                </p>
              </section>
            ) : null}

            {!loading && !status.paired ? (
              <>
                <section className="sync-status-panel" aria-labelledby="sync-status-title">
                  <div className="sync-status-top">
                    <h2 className="sync-status-heading" id="sync-status-title">
                      Sync status
                    </h2>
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
                  <p className="sync-status-summary">{summaryText}</p>
                  {status.lastError ? (
                    <p className="sync-error-line" role="alert">
                      Last error: {status.lastError}
                    </p>
                  ) : null}
                </section>

                <div className="sync-setup-grid">
                  <section
                    className="sync-panel sync-panel-optin"
                    aria-labelledby="sync-disclosure-title"
                  >
                    <div className="sync-panel-head">
                      <h2 className="sync-panel-title" id="sync-disclosure-title">
                        <ShieldIcon className="sync-title-icon" /> Optional encrypted cloud backup
                        (zero accounts)
                      </h2>
                      <p className="sync-body">
                        When you turn on Sync, this browser generates a 256-bit Sync Key and stores
                        only end-to-end encrypted chunks in an opaque mailbox on Cloudflare Durable
                        Objects (or your self-hosted relay).
                      </p>
                    </div>
                    <ul className="sync-list">
                      <li>No accounts, emails, passwords, cookies, or telemetry.</li>
                      <li>
                        Your encryption key never leaves your devices except inside a pairing link
                        or your 24-word recovery phrase.
                      </li>
                      <li>
                        What the relay still sees: network IP address, ciphertext chunk sizes, and
                        sync timing.
                      </li>
                      <li>Default local-only usage stays 100% network-free until you opt in below.</li>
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
                        <KeyIcon className="sync-title-icon" /> Pair an existing device or restore
                        from backup
                      </h2>
                      <p className="sync-hint">
                        Paste a <code>#sync=</code> pairing link, your 24-word recovery phrase, or
                        a raw 43-character Sync Key.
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
                        onChange={(e) => setPairInput(e.target.value)}
                        placeholder="https://…/sync#sync=… or word1 word2 … word24"
                        autoComplete="off"
                        spellCheck={false}
                        disabled={busyAction !== null}
                      />
                      <div className="sync-actions">
                        <button
                          type="submit"
                          className="sync-btn sync-btn-primary motion-press"
                          disabled={busyAction !== null}
                        >
                          {busyAction === 'pair' ? 'Pairing…' : 'Pair & restore'}
                        </button>
                      </div>
                    </form>
                  </section>
                </div>
              </>
            ) : null}

            {!loading && status.paired ? (
              <>
                <section className="sync-graph-section" aria-labelledby="sync-graph-title">
                  <div className="sync-graph-head">
                    <h2 className="sync-panel-title" id="sync-graph-title">
                      <LockIcon className="sync-title-icon" /> Live sync network
                    </h2>
                    <p className="sync-graph-note">{graphSummary}</p>
                  </div>
                  <div className="sync-graph-plate">
                    <SyncGraph status={status} timestampRef={timestampRef} />
                  </div>
                </section>

                <section className="sync-status-panel" aria-labelledby="sync-status-title">
                  <div className="sync-status-top">
                    <h2 className="sync-status-heading" id="sync-status-title">
                      Sync status
                    </h2>
                    <span
                      className="sync-badge"
                      data-state={badge.key}
                      role="status"
                      aria-live="polite"
                    >
                      <span className="sync-badge-dot" aria-hidden="true" />
                      {badge.label}
                    </span>
                    <span className="sync-queue">{queueText}</span>
                  </div>
                  <p className="sync-status-summary">{summaryText}</p>
                  {status.lastError && status.state !== 'rollback-warning' ? (
                    <p className="sync-error-line" role="alert">
                      Last error: {status.lastError}
                    </p>
                  ) : null}
                  <div className="sync-status-meta">
                    <span className="sync-meta-item" ref={timestampRef}>
                      Last synced <strong>{lastSyncedRelative}</strong>
                    </span>
                    <span className="sync-presence" data-state={presence.key}>
                      <span className="sync-presence-dot" aria-hidden="true" />
                      {presence.word}
                    </span>
                  </div>
                  <div className="sync-actions sync-status-actions">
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
                    {status.enabled ? (
                      <button
                        type="button"
                        className="sync-btn motion-press"
                        onClick={() => void handleDisable()}
                        disabled={busyAction !== null}
                      >
                        Disable without wiping
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="sync-btn motion-press"
                        onClick={() => void handleResume()}
                        disabled={busyAction !== null}
                      >
                        Resume sync
                      </button>
                    )}
                    <button
                      type="button"
                      className="sync-btn sync-btn-danger motion-press"
                      onClick={() => setWipeOpen(true)}
                      disabled={busyAction !== null}
                    >
                      Wipe / Unlink…
                    </button>
                  </div>
                </section>

                {status.state === 'rollback-warning' ? (
                  <section
                    className="sync-panel sync-panel-warn"
                    aria-labelledby="sync-rollback-title"
                  >
                    <div className="sync-panel-head">
                      <h2 className="sync-panel-title" id="sync-rollback-title">
                        <AlertIcon className="sync-warn-icon" /> Sync paused: relay rollback
                        detected
                      </h2>
                      <p className="sync-body">
                        The relay reported an older cursor or device sequence than this browser
                        previously observed. Automatic syncing is paused to protect your data from
                        truncation or replay attacks.
                      </p>
                    </div>
                    {status.rollbackReasons.length > 0 ? (
                      <ul className="sync-list">
                        {status.rollbackReasons.map((reason, idx) => (
                          <li key={`${reason.kind}-${idx}`}>{formatRollbackReason(reason)}</li>
                        ))}
                      </ul>
                    ) : null}
                    <div className="sync-actions">
                      <button
                        type="button"
                        className="sync-btn motion-press"
                        onClick={() => void handleUnlinkOnly()}
                        disabled={busyAction !== null}
                      >
                        Unlink this device
                      </button>
                      <button
                        type="button"
                        className="sync-btn sync-btn-danger motion-press"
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
                    className="sync-panel sync-panel-warn"
                    aria-labelledby="sync-deleted-title"
                  >
                    <div className="sync-panel-head">
                      <h2 className="sync-panel-title" id="sync-deleted-title">
                        <AlertIcon className="sync-warn-icon" /> Encrypted mailbox deleted on
                        another device
                      </h2>
                      <p className="sync-body">
                        Another paired device permanently deleted the synced copy. Sync is stopped
                        so cleared records cannot resurrect automatically.
                      </p>
                    </div>
                    <div className="sync-actions">
                      <button
                        type="button"
                        className="sync-btn sync-btn-primary motion-press"
                        onClick={() => void handleUnlinkOnly()}
                        disabled={busyAction !== null}
                      >
                        Unlink this device
                      </button>
                      <button
                        type="button"
                        className="sync-btn sync-btn-danger motion-press"
                        onClick={() => setWipeOpen(true)}
                        disabled={busyAction !== null}
                      >
                        Wipe local data…
                      </button>
                    </div>
                  </section>
                ) : null}

                <section className="sync-panel" aria-labelledby="sync-devices-title">
                  <div className="sync-panel-head">
                    <h2 className="sync-panel-title" id="sync-devices-title">
                      Connected devices
                    </h2>
                    <p className="sync-hint">
                      Devices paired to this encrypted mailbox. Names are only visible to paired
                      devices.
                    </p>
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
                                <span className="sync-device-presence" data-state={rowPresence.key}>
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
                                className="sync-btn sync-btn-sm sync-rename-open motion-press"
                                onClick={openRename}
                                disabled={busyAction !== null}
                              >
                                Rename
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

                <section className="sync-panel" aria-labelledby="sync-pair-device-title">
                  <div className="sync-panel-head">
                    <h2 className="sync-panel-title" id="sync-pair-device-title">
                      <LinkIcon className="sync-title-icon" /> Pair another device &amp; recovery
                      phrase
                    </h2>
                    <p className="sync-hint">
                      Anyone with this link, QR code, or 24-word phrase can read and write your
                      encrypted mailbox. Keep it private and avoid screenshots.
                    </p>
                  </div>
                  <div className="sync-actions">
                    <button
                      type="button"
                      className="sync-btn motion-press"
                      onClick={() => void handleTogglePairing()}
                      disabled={busyAction !== null}
                      aria-expanded={pairingVisible}
                    >
                      {pairingVisible ? 'Hide pairing details' : 'Pair another device'}
                    </button>
                  </div>

                  {pairingVisible && secrets ? (
                    <div className="sync-pair-body">
                      <ol className="sync-paths">
                        <li className="sync-path">
                          <div className="sync-path-head">
                            <span className="sync-path-num" aria-hidden="true">
                              1
                            </span>
                            <h3 className="sync-path-title">
                              Fastest: paste the link or scan the QR code
                            </h3>
                          </div>
                          <p className="sync-path-text">
                            On your other device, copy the pairing link below and paste it straight
                            into the browser address bar — or scan the QR code with your phone
                            camera. PPBoard opens <code>/sync</code>, captures the key, strips it
                            from the URL, and pairs automatically.
                          </p>
                          <div className="sync-pair-grid">
                            <div className="sync-qr-col">
                              <SyncQrCode value={shareUrl} />
                              <p className="sync-qr-caption">
                                Scan with your phone to pair
                              </p>
                            </div>
                            <div className="sync-field">
                              <label className="sync-label" htmlFor="sync-share-link">
                                Pairing link
                              </label>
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
                                The secret stays in the <code>#sync=</code> fragment (never sent
                                over HTTP) and is stripped from the address bar immediately when
                                opened.
                              </p>
                            </div>
                          </div>
                        </li>
                        <li className="sync-path">
                          <div className="sync-path-head">
                            <span className="sync-path-num" aria-hidden="true">
                              2
                            </span>
                            <h3 className="sync-path-title">
                              Manual: paste the link or restore from your phrase
                            </h3>
                          </div>
                          <p className="sync-path-text">
                            On your other device, open{' '}
                            <strong>Sync → Pair an existing device</strong>, paste the link or your
                            24-word recovery phrase, and click <strong>Pair &amp; restore</strong>.
                          </p>
                        </li>
                      </ol>

                      <hr className="sync-divider" />

                      <div className="sync-recovery">
                        <div className="sync-recovery-head">
                          <h3 className="sync-subhead">
                            <KeyIcon className="sync-title-icon" /> 24-word recovery phrase
                          </h3>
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
                        ) : null}
                        <p className="sync-hint sync-bip39-note">
                          <strong>
                            Every mailbox generates its own random 256-bit Sync Key
                          </strong>{' '}
                          (one of 2^256 possibilities). The 24 words only encode your key with the
                          public BIP-39 dictionary — the word list is public, but your sequence of
                          24 words is unique and secret to you.
                        </p>
                      </div>

                      <div className="sync-warning-box" role="note">
                        <AlertIcon className="sync-warning-icon" />
                        <p>
                          <strong>Permanent loss warning:</strong> If you lose every paired device
                          and lose this 24-word recovery phrase, your encrypted backup cannot be
                          recovered by anyone. There is no password reset or support recovery.
                        </p>
                      </div>
                    </div>
                  ) : null}
                </section>

                <details className="sync-details">
                  <summary className="sync-details-summary">
                    <span className="sync-details-title">Technical details</span>
                    <span className="sync-details-hint">IDs, cursor, and queue</span>
                  </summary>
                  <div className="sync-details-body">
                    <p className="sync-hint">
                      For debugging and self-hosted relay inspection — none of these are needed to
                      pair a device.
                    </p>
                    <dl className="sync-facts">
                      <div className="sync-fact-row">
                        <dt>Device ID</dt>
                        <dd>
                          <span title={status.deviceId ?? undefined}>
                            {truncateId(status.deviceId)}
                          </span>
                        </dd>
                      </div>
                      <div className="sync-fact-row sync-fact-row-note">
                        <dt className="sync-fact-term">
                          <span>Encrypted mailbox ID</span>
                          <span className="sync-fact-note">
                            Opaque server-side ID for your Cloudflare Durable Object storage slot —
                            never needed for pairing, only for inspecting self-hosted storage.
                          </span>
                        </dt>
                        <dd className="sync-fact-mailbox">
                          <span className="sync-fact-id">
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
                          </span>
                        </dd>
                      </div>
                      <div className="sync-fact-row">
                        <dt>Observed cursor</dt>
                        <dd>{status.cursor}</dd>
                      </div>
                      <div className="sync-fact-row">
                        <dt>Pending queue</dt>
                        <dd>{status.pendingCount}</dd>
                      </div>
                    </dl>
                  </div>
                </details>
              </>
            ) : null}
          </>
        )}

        <section className="sync-panel sync-panel-tip" aria-labelledby="sync-ios-title">
          <div className="sync-panel-head">
            <h2 className="sync-panel-title" id="sync-ios-title">
              <DeviceIcon platform="mobile" className="sync-title-icon" /> iOS Safari storage tip
            </h2>
            <p className="sync-body">
              On iPhone and iPad, Safari may evict regular browser tab storage after 7 days
              without a visit. Use <strong>Share → Add to Home Screen</strong> to keep local
              storage more durable, and keep your 24-word recovery phrase offline so you can
              always restore from your encrypted backup.
            </p>
          </div>
        </section>
      </main>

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
