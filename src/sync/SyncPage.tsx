import { useEffect, useMemo, useRef, useState } from 'react';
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
  setSyncOnline,
  setSyncVisibility,
  subscribeSyncStatus,
  syncNow,
  unlinkSync,
} from './client';
import { buildSyncShareUrl, captureAndStripPairingFromLocation } from './pairing-link';
import { encodeQr, qrSvgPath } from './qr';
import './SyncPage.css';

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

  const [copyMessage, setCopyMessage] = useState<string | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);
  const [copyFallbackText, setCopyFallbackText] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastCopyMsgRef = useRef('');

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
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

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

    const applyCapturedPairing = async (captured: {
      secret: string | null;
      error: string | null;
    }): Promise<void> => {
      if (captured.error) {
        setError(captured.error);
      }
      if (!captured.secret) return;
      setBusyAction('pairing');
      setError(captured.error);
      setNotice('Pairing with the link provided. Your secret has been stripped from the address bar.');
      try {
        const result = await pairSync(activePort, captured.secret);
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

  const reportCopy = (ok: boolean, label: string, fallbackText?: string): void => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    let msg = ok ? label : 'Copy failed — select and copy manually below.';
    if (msg === lastCopyMsgRef.current) msg += '\u00A0';
    lastCopyMsgRef.current = msg;
    setCopyFailed(!ok);
    setCopyFallbackText(ok ? null : (fallbackText ?? null));
    setCopyMessage(msg);
    copyTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setCopyMessage(null);
    }, 2500);
  };

  const copyText = async (text: string, label: string): Promise<void> => {
    try {
      if (
        typeof navigator === 'undefined' ||
        !navigator.clipboard ||
        typeof navigator.clipboard.writeText !== 'function'
      ) {
        throw new Error('Clipboard unavailable');
      }
      await navigator.clipboard.writeText(text);
      reportCopy(true, label);
    } catch {
      reportCopy(false, label, text);
    }
  };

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
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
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
      const exported = secrets ?? (await exportSyncSecrets(activePort));
      const result = await pairSync(activePort, exported.masterSecretB64Url);
      if (!mountedRef.current) return;
      setStatus(result.status);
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

  const badge = statusMeta(status, loading, fileMode);
  const shareUrl = secrets ? buildSyncShareUrl(pageOrigin, secrets.masterSecretB64Url) : '';
  const lastSyncedLabel = formatWhen(status.lastSyncedAt) ?? 'Never';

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
        <section className="sync-head">
          <div className="sync-head-row">
            <div className="sync-title-wrap">
              <Icon name="sync" size={20} />
              <h1 className="sync-title">Sync &amp; encrypted backup</h1>
            </div>
            <span className="sync-badge" data-state={badge.key} role="status" aria-live="polite">
              <span className="sync-badge-dot" aria-hidden="true" />
              {badge.label}
            </span>
          </div>
          <p className="sync-subtitle">
            Keep your schedule, backlog, habits, notes, and activity log in sync across devices
            without an account, email, or password.
          </p>
        </section>

        {fileMode ? (
          <section className="sync-card sync-card-warn" aria-labelledby="sync-file-title">
            <h2 className="sync-card-title" id="sync-file-title">
              Sync is unavailable from a local file (file://)
            </h2>
            <p className="sync-body">
              Browsers treat <code>file://</code> pages as an opaque origin, which blocks WebCrypto
              sync keys, ES-module worker networking, and same-origin relay connections.
            </p>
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
              <section className="sync-card" aria-busy="true" aria-label="Loading sync status">
                <p className="sync-status-line" role="status">
                  Checking local sync state…
                </p>
              </section>
            ) : null}

            {!loading && status.state === 'rollback-warning' ? (
              <section className="sync-card sync-card-warn" aria-labelledby="sync-rollback-title">
                <h2 className="sync-card-title" id="sync-rollback-title">
                  Sync paused: relay rollback detected
                </h2>
                <p className="sync-body">
                  The relay reported an older cursor or device sequence than this browser previously
                  observed. Automatic syncing is paused to protect your data from truncation or
                  replay attacks.
                </p>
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

            {!loading && status.state === 'deleted' ? (
              <section className="sync-card sync-card-warn" aria-labelledby="sync-deleted-title">
                <h2 className="sync-card-title" id="sync-deleted-title">
                  Encrypted mailbox deleted on another device
                </h2>
                <p className="sync-body">
                  Another paired device permanently deleted the synced copy. Sync is stopped so
                  cleared records cannot resurrect automatically.
                </p>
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

            {!loading && !status.paired ? (
              <>
                <section className="sync-card sync-card-accent" aria-labelledby="sync-disclosure-title">
                  <h2 className="sync-card-title" id="sync-disclosure-title">
                    Optional encrypted cloud backup (zero accounts)
                  </h2>
                  <p className="sync-body">
                    When you turn on Sync, this browser generates a 256-bit Sync Key and stores
                    only end-to-end encrypted chunks in an opaque mailbox on Cloudflare Durable
                    Objects (or your self-hosted relay).
                  </p>
                  <ul className="sync-list">
                    <li>No accounts, emails, passwords, cookies, or telemetry.</li>
                    <li>
                      Your encryption key never leaves your devices except inside a pairing link or
                      your 24-word recovery phrase.
                    </li>
                    <li>
                      What the relay still sees: network IP address, ciphertext chunk sizes, and
                      sync timing.
                    </li>
                    <li>
                      Default local-only usage stays 100% network-free until you opt in below.
                    </li>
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

                <section className="sync-card" aria-labelledby="sync-pair-existing-title">
                  <h2 className="sync-card-title" id="sync-pair-existing-title">
                    Pair an existing device or restore from backup
                  </h2>
                  <p className="sync-hint">
                    Paste a <code>#sync=</code> pairing link, your 24-word recovery phrase, or a
                    raw 43-character Sync Key.
                  </p>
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
                        className="sync-btn motion-press"
                        disabled={busyAction !== null}
                      >
                        {busyAction === 'pair' ? 'Pairing…' : 'Pair & restore'}
                      </button>
                    </div>
                  </form>
                </section>
              </>
            ) : null}

            {!loading && status.paired ? (
              <>
                <section className="sync-card" aria-labelledby="sync-status-title">
                  <h2 className="sync-card-title" id="sync-status-title">
                    Sync status &amp; diagnostics
                  </h2>
                  {status.state === 'syncing' ? (
                    <p className="sync-status-line" role="status">
                      Syncing encrypted changes with the relay…
                    </p>
                  ) : null}
                  {status.state === 'offline' ? (
                    <p className="sync-status-line" role="status">
                      Offline — local changes stay queued ({status.pendingCount} pending) and sync
                      automatically when you reconnect.
                    </p>
                  ) : null}
                  {status.lastError && status.state !== 'rollback-warning' ? (
                    <p className="sync-error-line" role="alert">
                      Last error: {status.lastError}
                    </p>
                  ) : null}
                  <dl className="sync-facts">
                    <div className="sync-fact-row">
                      <dt>Last synced</dt>
                      <dd>{lastSyncedLabel}</dd>
                    </div>
                    <div className="sync-fact-row">
                      <dt>Pending queue</dt>
                      <dd>{status.pendingCount}</dd>
                    </div>
                    <div className="sync-fact-row">
                      <dt>Observed cursor</dt>
                      <dd>{status.cursor}</dd>
                    </div>
                    <div className="sync-fact-row">
                      <dt>Known devices</dt>
                      <dd>{Math.max(1, status.peerCount)}</dd>
                    </div>
                    <div className="sync-fact-row">
                      <dt>Device ID</dt>
                      <dd title={status.deviceId ?? undefined}>{truncateId(status.deviceId)}</dd>
                    </div>
                    <div className="sync-fact-row">
                      <dt>Encrypted mailbox ID</dt>
                      <dd className="sync-fact-id">
                        <span title={status.mailboxId ?? undefined}>
                          {truncateId(status.mailboxId)}
                        </span>
                        {status.mailboxId ? (
                          <button
                            type="button"
                            className="sync-btn motion-press"
                            aria-label="Copy mailbox ID"
                            onClick={() => void copyText(status.mailboxId!, 'Mailbox ID copied')}
                          >
                            Copy
                          </button>
                        ) : null}
                      </dd>
                    </div>
                  </dl>
                  <div className="sync-actions">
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

                <section className="sync-card" aria-labelledby="sync-pair-device-title">
                  <h2 className="sync-card-title" id="sync-pair-device-title">
                    Pair another device &amp; recovery phrase
                  </h2>
                  <p className="sync-hint">
                    Anyone with this link, QR code, or 24-word phrase can read and write your
                    encrypted mailbox. Keep it private and avoid screenshots.
                  </p>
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
                    <>
                      <hr className="sync-divider" />
                      <div className="sync-pair-grid">
                        <div>
                          <SyncQrCode value={shareUrl} />
                          <p className="sync-qr-caption">
                            Scan with your phone to pair 3+ devices
                          </p>
                        </div>
                        <div className="sync-field">
                          <label className="sync-label" htmlFor="sync-share-link">
                            One-time pairing link
                          </label>
                          <div className="sync-copy-row">
                            <input
                              id="sync-share-link"
                              type="text"
                              className="sync-input"
                              readOnly
                              value={shareUrl}
                            />
                            <button
                              type="button"
                              className="sync-btn motion-press"
                              aria-label="Copy pairing link"
                              onClick={() => void copyText(shareUrl, 'Pairing link copied')}
                            >
                              Copy link
                            </button>
                          </div>
                          <p className="sync-hint">
                            The secret stays in the <code>#sync=</code> fragment (never sent over
                            HTTP) and is stripped from the address bar immediately when opened.
                          </p>
                        </div>
                      </div>

                      <hr className="sync-divider" />

                      <div className="sync-field">
                        <div className="sync-actions">
                          <button
                            type="button"
                            className="sync-btn motion-press"
                            aria-expanded={phraseVisible}
                            onClick={() => setPhraseVisible((prev) => !prev)}
                          >
                            {phraseVisible ? 'Hide recovery phrase' : 'Reveal 24-word recovery phrase'}
                          </button>
                          <button
                            type="button"
                            className="sync-btn motion-press"
                            aria-label="Copy 24-word recovery phrase"
                            onClick={() =>
                              void copyText(secrets.recoveryPhrase, 'Recovery phrase copied')
                            }
                          >
                            Copy phrase
                          </button>
                        </div>
                        {phraseVisible ? (
                          <div className="sync-phrase-box" data-testid="recovery-phrase">
                            {secrets.recoveryPhrase}
                          </div>
                        ) : null}
                      </div>

                      <div className="sync-warning-box" role="note">
                        <strong>Permanent loss warning:</strong> If you lose every paired device
                        and lose this 24-word recovery phrase, your encrypted backup cannot be
                        recovered by anyone. There is no password reset or support recovery.
                      </div>
                    </>
                  ) : null}

                  <p
                    className="sync-copy-status"
                    role="status"
                    aria-live="polite"
                    data-error={copyFailed ? 'true' : undefined}
                  >
                    {copyMessage ?? ''}
                  </p>
                  {copyFallbackText ? (
                    <textarea
                      className="sync-textarea"
                      readOnly
                      value={copyFallbackText}
                      aria-label="Manual copy value"
                    />
                  ) : null}
                </section>
              </>
            ) : null}
          </>
        )}

        <section className="sync-card sync-card-accent" aria-labelledby="sync-ios-title">
          <h2 className="sync-card-title" id="sync-ios-title">
            iOS Safari storage tip
          </h2>
          <p className="sync-body">
            On iPhone and iPad, Safari may evict regular browser tab storage after 7 days without
            a visit. Use <strong>Share → Add to Home Screen</strong> to keep local storage more
            durable, and keep your 24-word recovery phrase offline so you can always restore from
            your encrypted backup.
          </p>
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
