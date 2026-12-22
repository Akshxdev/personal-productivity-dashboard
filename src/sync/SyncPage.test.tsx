import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { SyncSecretsExport, SyncStatusSnapshot } from '../../core/sync-types';
import { SyncPage } from './SyncPage';
import { buildSyncShareUrl, captureAndStripPairingFromLocation } from './pairing-link';
import { EMPTY_SYNC_STATUS, resumeSync, syncBadgeCopy } from './client';
import type { EngineWorkerPort } from '../api';

const PAIRED_STATUS: SyncStatusSnapshot = {
  state: 'synced',
  enabled: true,
  paired: true,
  deviceId: 'device_0123456789abcdef',
  deviceName: 'Chrome on Linux',
  devices: [],
  mailboxId: 'mailbox_abcdefghijklmnopqrstuvwxyz0123456789',
  pendingCount: 2,
  lastSyncedAt: '2026-12-22T10:15:00.000Z',
  cursor: 42,
  peerCount: 3,
  lastError: null,
  rollbackReasons: [],
  deleted: false,
};

const SECRETS: SyncSecretsExport = {
  masterSecretB64Url: 'A'.repeat(43),
  recoveryPhrase:
    'abandon ability able about above absent absorb abstract absurd abuse access accident account accuse achieve acid acoustic acquire across act action actor actress actual',
  mailboxId: 'mailbox_abcdefghijklmnopqrstuvwxyz0123456789',
};

describe('SyncPage standalone route', () => {
  it('renders the honest file:// disabled view with no spinner or fake error', () => {
    const html = renderToStaticMarkup(<SyncPage protocol="file:" />);
    expect(html).toContain('Unavailable on file://');
    expect(html).toContain('Sync is unavailable from a local file (file://)');
    expect(html).toContain('opaque origin');
    expect(html).toContain('href="./dashboard.html"');
    expect(html).toContain('href="./manual.html"');
    expect(html).not.toContain('Checking local sync state');
    expect(html).not.toContain('Enable Sync');
    // iOS tip stays visible on every view.
    expect(html).toContain('iOS Safari storage tip');
    expect(html).toContain('Add to Home Screen');
  });

  it('renders the loading state cleanly', () => {
    const html = renderToStaticMarkup(<SyncPage protocol="https:" initialLoading />);
    expect(html).toContain('Checking sync…');
    expect(html).toContain('Checking local sync state…');
    expect(html).toContain('aria-busy="true"');
  });

  it('renders the empty/off state with Cloudflare DO disclosure, Enable Sync, pair form, and iOS warning', () => {
    const html = renderToStaticMarkup(
      <SyncPage protocol="https:" initialStatus={EMPTY_SYNC_STATUS} initialLoading={false} />,
    );
    expect(html).toContain('data-state="off"');
    expect(html).toContain('Cloudflare Durable Objects');
    expect(html).toContain('No accounts, emails, passwords');
    expect(html).toContain('IP address, ciphertext chunk sizes');
    expect(html).toContain('Enable Sync');
    expect(html).toContain('Pair &amp; restore');
    expect(html).toContain('24-word recovery phrase');
    expect(html).toContain('7 days');
    expect(html).toContain('Add to Home Screen');
  });

  it('renders the paired/full state with diagnostics, inline QR SVG, pairing link, and recovery phrase warning', () => {
    const html = renderToStaticMarkup(
      <SyncPage
        protocol="https:"
        origin="https://ppboard.pages.dev"
        initialStatus={PAIRED_STATUS}
        initialSecrets={SECRETS}
        initialLoading={false}
        initialPhraseVisible
      />,
    );
    expect(html).toContain('Synced');
    expect(html).toContain('Last synced');
    expect(html).toContain('Pending queue');
    expect(html).toContain('>2<');
    expect(html).toContain('Observed cursor');
    expect(html).toContain('>42<');
    expect(html).toContain('Known devices');
    expect(html).toContain('>3<');
    expect(html).toContain('device_0…abcdef');
    expect(html).toContain('mailbox_…456789');
    expect(html).toContain('Sync now');
    expect(html).toContain('Disable without wiping');
    expect(html).toContain('Wipe / Unlink…');
    // Inline SVG QR code rendered with CSS tokens only (no hex literals).
    expect(html).toContain('class="sync-qr-svg"');
    expect(html).toContain('fill="var(--ui-ink)"');
    expect(html).toContain('fill="var(--ui-ground)"');
    // Pairing link and revealed 24-word recovery phrase + permanent-loss warning.
    expect(html).toContain(`https://ppboard.pages.dev/sync#sync=${'A'.repeat(43)}`);
    expect(html).toContain('Pairing link');
    expect(html).not.toContain('One-time pairing link');
    expect(html).toContain('data-testid="recovery-phrase"');
    expect(html).toContain(SECRETS.recoveryPhrase);
    expect(html).toContain('Permanent loss warning');
    expect(html).toContain('cannot be recovered by anyone');
  });

  it('renders offline, error, rollback-warning, and deleted states honestly', () => {
    const offline = renderToStaticMarkup(
      <SyncPage
        protocol="https:"
        initialStatus={{ ...PAIRED_STATUS, state: 'offline', pendingCount: 4 }}
        initialLoading={false}
      />,
    );
    expect(offline).toContain('Offline');
    expect(offline).toContain('4 pending');

    const errored = renderToStaticMarkup(
      <SyncPage
        protocol="https:"
        initialStatus={{ ...PAIRED_STATUS, state: 'error', lastError: 'HTTP 503' }}
        initialLoading={false}
      />,
    );
    expect(errored).toContain('Sync error');
    expect(errored).toContain('HTTP 503');

    const rollback = renderToStaticMarkup(
      <SyncPage
        protocol="https:"
        initialStatus={{
          ...PAIRED_STATUS,
          state: 'rollback-warning',
          rollbackReasons: [
            { kind: 'cursor_regression', expected: 42, observed: 10 },
            { kind: 'peer_seq_regression', deviceId: 'peer_1234567890abcdef', expected: 5, observed: 2 },
          ],
        }}
        initialLoading={false}
      />,
    );
    expect(rollback).toContain('Sync paused: relay rollback detected');
    expect(rollback).toContain('Server cursor regressed from 42 to 10.');
    expect(rollback).toContain('sequence regressed from 5 to 2.');

    const deleted = renderToStaticMarkup(
      <SyncPage
        protocol="https:"
        initialStatus={{ ...PAIRED_STATUS, state: 'deleted', deleted: true }}
        initialLoading={false}
      />,
    );
    expect(deleted).toContain('Encrypted mailbox deleted on another device');
    expect(deleted).toContain('cleared records cannot resurrect');
  });

  it('hides Sync status badge labels honestly for the Dashboard header', () => {
    expect(syncBadgeCopy(EMPTY_SYNC_STATUS)).toEqual({ state: 'off', ariaLabel: 'Sync, off' });
    expect(syncBadgeCopy(PAIRED_STATUS)).toEqual({ state: 'synced', ariaLabel: 'Sync, synced' });
    expect(syncBadgeCopy({ ...PAIRED_STATUS, state: 'syncing' })).toEqual({
      state: 'syncing',
      ariaLabel: 'Sync, syncing',
    });
    expect(syncBadgeCopy({ ...PAIRED_STATUS, state: 'offline' })).toEqual({
      state: 'offline',
      ariaLabel: 'Sync, offline',
    });
    expect(syncBadgeCopy({ ...PAIRED_STATUS, state: 'rollback-warning' })).toEqual({
      state: 'rollback-warning',
      ariaLabel: 'Sync, rollback warning',
    });
    expect(syncBadgeCopy({ ...PAIRED_STATUS, state: 'deleted' })).toEqual({
      state: 'deleted',
      ariaLabel: 'Sync, deleted remotely',
    });
  });

  it('resumeSync sends sync-resume (not sync-pair) over the worker port', async () => {
    const sent: unknown[] = [];
    const listeners: Array<(event: MessageEvent) => void> = [];
    const fakePort: EngineWorkerPort = {
      postMessage(message: unknown) {
        sent.push(message);
        const req = message as { requestId: string; type: string };
        queueMicrotask(() => {
          for (const listener of listeners) {
            listener({
              data: { type: 'result', requestId: req.requestId, value: PAIRED_STATUS },
            } as MessageEvent);
          }
        });
      },
      addEventListener(_type, listener) {
        listeners.push(listener as (event: MessageEvent) => void);
      },
    };
    const next = await resumeSync(fakePort);
    expect(next).toEqual(PAIRED_STATUS);
    expect(sent).toHaveLength(1);
    expect((sent[0] as { type: string }).type).toBe('sync-resume');
  });
});

describe('pairing link capture and immediate URL stripping', () => {
  it('captures #sync= and strips the fragment via history.replaceState', () => {
    const replaceState = vi.fn();
    const secret = 'B'.repeat(43);
    const result = captureAndStripPairingFromLocation({
      location: { pathname: '/sync', search: '', hash: `#sync=${secret}` },
      history: { replaceState },
    });
    expect(result).toEqual({ secret: `#sync=${secret}`, error: null });
    expect(replaceState).toHaveBeenCalledWith(null, '', '/sync');
  });

  it('rejects and strips accidental ?sync= query strings', () => {
    const replaceState = vi.fn();
    const result = captureAndStripPairingFromLocation({
      location: { pathname: '/sync', search: '?sync=secret&keep=1', hash: '' },
      history: { replaceState },
    });
    expect(result.secret).toBeNull();
    expect(result.error).toContain('#sync=');
    expect(replaceState).toHaveBeenCalledWith(null, '', '/sync?keep=1');
  });

  it('builds share URLs strictly with #sync= fragments', () => {
    expect(buildSyncShareUrl('https://ppboard.pages.dev/', 'C'.repeat(43))).toBe(
      `https://ppboard.pages.dev/sync#sync=${'C'.repeat(43)}`,
    );
  });
});
