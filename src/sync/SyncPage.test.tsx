import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  SyncDeviceRecord,
  SyncSecretsExport,
  SyncState,
  SyncStatusSnapshot,
} from '../../core/sync-types';
import {
  SyncPage,
  formatRelativeTime,
  graphSummaryText,
  isImeComposing,
  peerPresence,
  queueSummaryText,
  submitDeviceRename,
  validateDeviceName,
} from './SyncPage';
import { buildSyncShareUrl, captureAndStripPairingFromLocation } from './pairing-link';
import { EMPTY_SYNC_STATUS, resumeSync, syncBadgeCopy } from './client';
import {
  CopyButton,
  copyValue,
  legacyCopyText,
  nextCopyMessage,
  resetCopyAnnouncer,
} from './CopyButton';
import { SyncConfirmDialog } from './SyncConfirmDialog';
import { InfoTip } from './InfoTip';
import { SyncGraph, buildGraphModel, connectedDevices } from './SyncGraph';
import {
  animatePairHandshake,
  playSyncedSettle,
  prefersReducedMotion,
  revealRecoveryWords,
  startSyncPulse,
} from './motion';
import type { EngineWorkerPort } from '../api';

function recoveryPhraseText(html: string): string {
  const match = /data-testid="recovery-phrase"[^>]*>([\s\S]*?)<\/div>/.exec(html);
  return (match?.[1] ?? '').replace(/<[^>]+>/g, '');
}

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
    expect(html).toContain('iOS Safari');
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
    expect(html).toContain('No account, email, password');
    expect(html).toContain('aria-label="About encrypted relay"');
    expect(html).toContain('Enable Sync');
    expect(html).toContain('Pair &amp; merge');
    expect(html).toContain('24-word recovery phrase');
    expect(html).toContain('7-day tab eviction');
    expect(html).toContain('Add to Home Screen');
  });

  it('renders the removedByPeer notice on the Off view when disconnected by a peer', () => {
    const html = renderToStaticMarkup(
      <SyncPage
        protocol="https:"
        initialStatus={{ ...EMPTY_SYNC_STATUS, removedByPeer: true }}
        initialLoading={false}
      />,
    );
    expect(html).toContain('This device was removed from sync by another device.');
    expect(html).toContain('Your local schedule and notes are still here.');
    expect(html).toContain('Enable Sync');
    expect(html).toContain('Pair &amp; merge');
  });

  it('renders the paired Network, Pair & Backup, and Manage tabs cleanly', () => {
    const networkHtml = renderToStaticMarkup(
      <SyncPage
        protocol="https:"
        origin="https://ppboard.pages.dev"
        initialStatus={PAIRED_STATUS}
        initialSecrets={SECRETS}
        initialLoading={false}
      />,
    );
    expect(networkHtml).toContain('role="tablist"');
    expect(networkHtml).toContain('aria-label="Sync sections"');
    expect(networkHtml).toContain('Network');
    expect(networkHtml).toContain('Pair &amp; Backup');
    expect(networkHtml).toContain('Manage');
    expect(networkHtml).toContain('Synced');
    expect(networkHtml).toContain('Last synced');
    expect(networkHtml).toContain('Sync now');
    expect(networkHtml).toContain('data-sync-graph="true"');
    expect(networkHtml).toContain('aria-label="Connected devices"');

    const pairHtml = renderToStaticMarkup(
      <SyncPage
        protocol="https:"
        origin="https://ppboard.pages.dev"
        initialStatus={PAIRED_STATUS}
        initialSecrets={SECRETS}
        initialLoading={false}
        initialTab="pair"
        initialPhraseVisible
      />,
    );
    // Inline SVG QR code rendered with CSS tokens only (no hex literals).
    expect(pairHtml).toContain('class="sync-qr-svg"');
    expect(pairHtml).toContain('fill="var(--ui-ink)"');
    expect(pairHtml).toContain('fill="var(--ui-ground)"');
    // Pairing link and revealed 24-word recovery phrase + loss warning.
    expect(pairHtml).toContain(`https://ppboard.pages.dev/sync#sync=${'A'.repeat(43)}`);
    expect(pairHtml).toContain('Pairing link');
    expect(pairHtml).toContain('aria-label="About pairing links"');
    expect(pairHtml).toContain('aria-label="About 24-word recovery phrase"');
    expect(pairHtml).toContain('aria-label="About iOS Safari storage"');
    expect(pairHtml).toContain('data-testid="recovery-phrase"');
    expect(pairHtml.match(/class="sync-phrase-word"/g)).toHaveLength(24);
    expect(recoveryPhraseText(pairHtml)).toBe(SECRETS.recoveryPhrase);
    expect(pairHtml).toContain('cannot be recovered');

    const manageHtml = renderToStaticMarkup(
      <SyncPage
        protocol="https:"
        origin="https://ppboard.pages.dev"
        initialStatus={PAIRED_STATUS}
        initialSecrets={SECRETS}
        initialLoading={false}
        initialTab="manage"
      />,
    );
    expect(manageHtml).toContain('Disable without wiping');
    expect(manageHtml).toContain('Rotate Sync Key…');
    expect(manageHtml).toContain('Wipe / Unlink…');
    expect(manageHtml).toContain('Pending queue');
    expect(manageHtml).toContain('>2<');
    expect(manageHtml).toContain('Observed cursor');
    expect(manageHtml).toContain('>42<');
    expect(manageHtml).not.toContain('Known devices');
    expect(manageHtml).toContain('device_0…abcdef');
    expect(manageHtml).toContain('mailbox_…456789');
    expect(manageHtml).toContain('aria-label="Copy mailbox ID"');
    expect(manageHtml).toContain('aria-label="About encrypted mailbox ID"');
    expect(manageHtml).toContain('aria-label="About rotating your Sync Key"');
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
    expect(offline).toContain('4 waiting');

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
    expect(rollback).toContain('Relay rollback detected — sync paused');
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

const PEER_NAMES = [
  'Phone',
  'Tablet',
  'Work Laptop',
  'Home Desktop',
  'Study iPad',
  'Travel Phone',
  'Spare Laptop',
] as const;

function makeDevice(
  deviceId: string,
  name: string,
  index: number,
  overrides: Partial<SyncDeviceRecord> = {},
): SyncDeviceRecord {
  return {
    deviceId,
    name,
    platform: index % 2 === 0 ? 'desktop' : 'mobile',
    firstSeenAt: '2026-12-20T10:00:00.000Z',
    lastActiveAt: '2026-12-22T10:14:00.000Z',
    leftAt: null,
    ...overrides,
  };
}

const MULTI_DEVICE_STATUS: SyncStatusSnapshot = {
  ...PAIRED_STATUS,
  devices: [
    makeDevice('device_0123456789abcdef', 'Chrome on Linux', 0, { isCurrent: true }),
    ...PEER_NAMES.map((name, index) =>
      makeDevice(`peer_${index + 1}_0123456789abcdef`, name, index + 1),
    ),
    makeDevice('peer_left_0123456789abcdef', 'Old Phone', 1, {
      leftAt: '2026-12-21T10:00:00.000Z',
    }),
  ],
  peerCount: 8,
};

function fakeResultPort(
  sent: unknown[],
  respond: (request: { requestId: string; type?: string; name?: string }) => unknown,
  options: { readonly error?: string } = {},
): EngineWorkerPort {
  const listeners: Array<(event: MessageEvent) => void> = [];
  return {
    postMessage(message: unknown) {
      sent.push(message);
      const request = message as { requestId: string; type?: string; name?: string };
      queueMicrotask(() => {
        const data = options.error
          ? { type: 'error', requestId: request.requestId, error: options.error }
          : { type: 'result', requestId: request.requestId, value: respond(request) };
        for (const listener of listeners) {
          listener({ data } as MessageEvent);
        }
      });
    },
    addEventListener(_type, listener) {
      listeners.push(listener as (event: MessageEvent) => void);
    },
  };
}

describe('SyncGraph topology and semantic hooks', () => {
  it('derives active devices, synthesizes this device, and prefers the status name', () => {
    expect(connectedDevices(EMPTY_SYNC_STATUS)).toEqual([]);

    const synthetic = connectedDevices(PAIRED_STATUS);
    expect(synthetic).toHaveLength(1);
    expect(synthetic[0]).toMatchObject({
      deviceId: PAIRED_STATUS.deviceId,
      name: 'Chrome on Linux',
      isCurrent: true,
    });

    const active = connectedDevices(MULTI_DEVICE_STATUS);
    expect(active).toHaveLength(1 + PEER_NAMES.length);
    expect(active.map((device) => device.deviceId)).not.toContain('peer_left_0123456789abcdef');
    expect(active.filter((device) => device.isCurrent)).toHaveLength(1);

    const renamed = connectedDevices({
      ...PAIRED_STATUS,
      deviceName: 'Renamed Laptop',
      devices: [
        makeDevice(PAIRED_STATUS.deviceId!, 'Stale Name', 0, { isCurrent: true }),
        ...PAIRED_STATUS.devices,
      ],
    });
    expect(renamed[0]?.name).toBe('Renamed Laptop');

    const unnamed = connectedDevices({
      ...PAIRED_STATUS,
      deviceName: '   ',
      devices: [],
    });
    expect(unnamed[0]?.name).toBe('This device');
  });

  it('caps visible peer nodes at six and reports overflow counts', () => {
    const model = buildGraphModel(MULTI_DEVICE_STATUS);
    expect(model.current?.deviceId).toBe(PAIRED_STATUS.deviceId);
    expect(model.peers).toHaveLength(6);
    expect(model.totalPeers).toBe(7);
    expect(model.overflow).toBe(1);
    expect(model.peers.map((peer) => peer.name)).toEqual(PEER_NAMES.slice(0, 6));
  });

  it('renders an aria-hidden desktop hub-and-spoke SVG with cubic edges and stable data attributes', () => {
    const html = renderToStaticMarkup(<SyncGraph status={MULTI_DEVICE_STATUS} />);
    expect(html).toContain('data-sync-layout="desktop"');
    expect(html).toContain('data-sync-graph="true"');
    expect(html).toContain('data-sync-state="synced"');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('data-sync-relay="true"');
    expect(html).toContain('data-sync-edge="device_0123456789abcdef"');
    expect(html.match(/data-sync-edge="/g)).toHaveLength(7);
    expect(html.match(/data-sync-edge="[^"]+" data-current="true"/g)).toHaveLength(1);
    expect(html.match(/data-sync-edge="[^"]+" data-current="false"/g)).toHaveLength(6);
    expect(html.match(/data-sync-node="/g)).toHaveLength(7);
    expect(html.match(/data-sync-node="[^"]+" data-current="true"/g)).toHaveLength(1);
    expect(html.match(/data-sync-node="[^"]+" data-current="false"/g)).toHaveLength(6);
    expect(html.match(/d="M [^"]+ C /g)).toHaveLength(7);
    expect(html).toContain('Encrypted relay');
    expect(html).toContain('+1 more');
    // The seventh peer stays in the list below, not on the graph stage.
    expect(html).not.toContain('Spare Laptop');
    expect(html).not.toContain('Old Phone');
  });

  it('renders the compact mobile geometry directly through forceCompact', () => {
    const html = renderToStaticMarkup(<SyncGraph status={MULTI_DEVICE_STATUS} forceCompact />);
    expect(html).toContain('data-sync-layout="compact"');
    expect(html).toContain('data-layout="compact"');
    expect(html).toMatch(/viewBox="0 0 360 \d+"/);
    expect(html.match(/data-sync-edge="/g)).toHaveLength(7);
    expect(html).toContain('data-sync-edge="device_0123456789abcdef" data-current="true"');
    expect(html).toContain('data-sync-edge="peer_1_0123456789abcdef" data-current="false"');
    expect(html.match(/data-sync-node="/g)).toHaveLength(7);
    expect(html).toContain('+1 more');
    expect(html.match(/\(This device\)/g)).toHaveLength(1);

    const empty = renderToStaticMarkup(
      <SyncGraph status={PAIRED_STATUS} forceCompact />,
    );
    expect(empty).toContain('No other devices paired yet');
    expect(empty).toContain('data-layout="compact"');
  });

  it('shows the empty graph and carries each sync state onto the SVG', () => {
    const empty = renderToStaticMarkup(<SyncGraph status={PAIRED_STATUS} />);
    expect(empty).toContain('No other devices paired yet');
    expect(empty.match(/data-sync-node="/g)).toHaveLength(1);

    for (const state of [
      'off',
      'syncing',
      'synced',
      'offline',
      'error',
      'rollback-warning',
      'deleted',
    ] satisfies SyncState[]) {
      const html = renderToStaticMarkup(
        <SyncGraph status={{ ...PAIRED_STATUS, state }} />,
      );
      expect(html).toContain(`data-sync-state="${state}"`);
    }
  });
});

type StubStyle = Record<string, string> & {
  removeProperty(name: string): void;
  setProperty(name: string, value: string): void;
  getPropertyValue(name: string): string;
};

function makeStubStyle(): StubStyle {
  const store: Record<string, string> = {};
  return new Proxy(store, {
    get(target, prop) {
      if (prop === 'removeProperty') {
        return (name: string) => {
          delete target[name];
        };
      }
      if (prop === 'setProperty') {
        return (name: string, value: string) => {
          target[name] = value;
        };
      }
      if (prop === 'getPropertyValue') {
        return (name: string) => target[name] ?? '';
      }
      return typeof prop === 'string' ? (target[prop] ?? '') : undefined;
    },
    set(target, prop, value) {
      if (typeof prop === 'string') target[prop] = String(value);
      return true;
    },
    has() {
      return true;
    },
  }) as unknown as StubStyle;
}

interface StubElement {
  readonly nodeType: number;
  readonly style: StubStyle;
  readonly textContent: string;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  querySelector(selector: string): StubElement | null;
  querySelectorAll(selector: string): readonly StubElement[];
  getTotalLength(): number;
  getPointAtLength(distance: number): { x: number; y: number };
}

function makeStubElement(
  attributes: Record<string, string> = {},
  textContent: string = '',
): StubElement {
  const attrs = new Map(Object.entries(attributes));
  const element: StubElement = {
    nodeType: 1,
    style: makeStubStyle(),
    textContent,
    getAttribute: (name) => attrs.get(name) ?? null,
    setAttribute: (name, value) => {
      attrs.set(name, String(value));
    },
    removeAttribute: (name) => {
      attrs.delete(name);
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    getTotalLength: () => 100,
    getPointAtLength: (distance) => ({ x: distance, y: distance / 2 }),
  };
  return element;
}

function makeStubSvg(
  queries: Record<string, readonly StubElement[]>,
  attributes: Record<string, string> = {},
): StubElement {
  const base = makeStubElement(attributes);
  return {
    ...base,
    querySelector: (selector: string) => queries[selector]?.[0] ?? null,
    querySelectorAll: (selector: string) => queries[selector] ?? [],
  };
}

describe('sync motion helpers and animejs-only boundary', () => {
  it('keeps the 24-word recovery phrase exactly space-separated with data-testid', () => {
    const html = renderToStaticMarkup(
      <SyncPage
        protocol="https:"
        origin="https://ppboard.pages.dev"
        initialStatus={PAIRED_STATUS}
        initialSecrets={SECRETS}
        initialLoading={false}
        initialTab="pair"
        initialPhraseVisible
      />,
    );
    expect(html).toContain('data-testid="recovery-phrase"');
    expect(html.match(/class="sync-phrase-word"/g)).toHaveLength(24);
    expect(recoveryPhraseText(html)).toBe(SECRETS.recoveryPhrase);
    expect(SECRETS.recoveryPhrase.split(' ')).toHaveLength(24);
  });

  it('renders packet markers fixed at cx=0 cy=0 and hidden by CSS while idle', () => {
    const html = renderToStaticMarkup(<SyncGraph status={MULTI_DEVICE_STATUS} />);
    expect(html.match(/class="sync-graph-packet"/g)).toHaveLength(7);
    expect(
      html.match(/class="sync-graph-packet"[^>]*cx="0" cy="0"/g),
    ).toHaveLength(7);
    expect(html).toContain(
      'class="sync-graph-packet" data-sync-packet="device_0123456789abcdef"',
    );
    // Markers carry their own aria-hidden and the CSS hidden contract.
    expect(html.match(/class="sync-graph-packet"[^>]*aria-hidden="true"/g)).toHaveLength(7);
    const dir = fileURLToPath(new URL('.', import.meta.url));
    const css = readFileSync(join(dir, 'SyncPage.css'), 'utf8');
    const packetRule = /\.sync-graph-packet\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(packetRule).toContain('opacity: 0');
    expect(packetRule).toContain('pointer-events: none');
  });

  it('returns idempotent no-op cleanups without a browser DOM', () => {
    const cleanups = [
      animatePairHandshake(null, ['peer_1_0123456789abcdef']),
      animatePairHandshake(undefined, []),
      startSyncPulse(null, 'device_0123456789abcdef'),
      startSyncPulse(undefined, null),
      playSyncedSettle(null, null),
      playSyncedSettle(undefined, undefined),
      revealRecoveryWords(null),
      revealRecoveryWords(undefined),
    ];
    for (const cleanup of cleanups) {
      expect(typeof cleanup).toBe('function');
      expect(() => cleanup()).not.toThrow();
      expect(() => cleanup()).not.toThrow();
    }
  });

  it('reads prefers-reduced-motion and tolerates missing matchMedia', () => {
    try {
      expect(prefersReducedMotion()).toBe(false);

      vi.stubGlobal('window', { matchMedia: () => ({ matches: true }) });
      expect(prefersReducedMotion()).toBe(true);

      vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
      expect(prefersReducedMotion()).toBe(false);

      vi.stubGlobal('window', {});
      expect(prefersReducedMotion()).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('never imports gsap or @gsap/react anywhere under src/sync', () => {
    const root = fileURLToPath(new URL('.', import.meta.url));
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.(ts|tsx|js|jsx|mjs)$/.test(name)) files.push(full);
      }
    };
    walk(root);
    const esmImport = /\b(?:from|import)\s*\(?\s*['"]@?gsap(?:\/[^'"]*)?['"]/;
    const cjsRequire = /\brequire\s*\(\s*['"]@?gsap(?:\/[^'"]*)?['"]/;
    const offenders = files.filter((file) => {
      const source = readFileSync(file, 'utf8');
      return esmImport.test(source) || cjsRequire.test(source);
    });
    expect(offenders).toEqual([]);
  });

  it('returns a no-op cleanup and starts no loop under reduced motion', () => {
    const addEventListener = vi.fn();
    const removeEventListener = vi.fn();
    const getTotalLength = vi.fn(() => 120);
    const packet = makeStubElement({ 'data-sync-packet': 'device_1' });
    const edge = makeStubElement({ 'data-sync-edge': 'device_1' });
    edge.getTotalLength = getTotalLength;
    const svg = makeStubSvg({
      'circle.sync-graph-packet': [packet],
      'path.sync-graph-edge[data-sync-edge]': [edge],
    });
    try {
      vi.stubGlobal('window', { matchMedia: () => ({ matches: true }) });
      vi.stubGlobal('document', {
        hidden: false,
        addEventListener,
        removeEventListener,
      });
      const cleanup = startSyncPulse(svg as unknown as SVGSVGElement, 'device_1');
      expect(typeof cleanup).toBe('function');
      expect(addEventListener).not.toHaveBeenCalled();
      expect(getTotalLength).not.toHaveBeenCalled();
      expect(() => cleanup()).not.toThrow();
      expect(() => cleanup()).not.toThrow();
      expect(packet.style.transform).toBe('');
      expect(packet.style.opacity).toBe('');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('runs revealRecoveryWords and animatePairHandshake cleanly on a DOM stub and restores styles', () => {
    vi.useFakeTimers();
    vi.stubGlobal('getComputedStyle', () => ({
      strokeLinecap: 'butt',
      vectorEffect: 'none',
      getPropertyValue: () => '',
    }));
    try {
      vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
      vi.stubGlobal('document', {
        hidden: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      });

      const wordA = makeStubElement({}, 'abandon');
      const wordB = makeStubElement({}, 'ability');
      const container = makeStubSvg({
        '.sync-phrase-word': [wordA, wordB],
      });
      const revealCleanup = revealRecoveryWords(container as unknown as HTMLElement);
      expect(wordA.style.opacity).toBe('0');
      expect(wordA.style.transform).toContain('translateY');
      expect(() => revealCleanup()).not.toThrow();
      expect(() => revealCleanup()).not.toThrow();
      expect(wordA.style.opacity).toBe('');
      expect(wordA.style.transform).toBe('');
      expect(wordB.style.opacity).toBe('');
      expect(wordB.style.transform).toBe('');

      const body = makeStubElement();
      const node = makeStubSvg(
        { '.sync-graph-node-body': [body] },
        { 'data-sync-node': 'peer_1' },
      );
      const edge = makeStubElement({ 'data-sync-edge': 'peer_1' });
      const hubRing = makeStubElement();
      const graph = makeStubSvg({
        '[data-sync-node]': [node],
        'path[data-sync-edge]': [edge],
        '.sync-graph-hub-ring': [hubRing],
      });
      const handshakeCleanup = animatePairHandshake(
        graph as unknown as SVGSVGElement,
        ['peer_1'],
      );
      expect(edge.getAttribute('draw')).toBe('0 0');
      expect(() => handshakeCleanup()).not.toThrow();
      expect(() => handshakeCleanup()).not.toThrow();
      expect(edge.getAttribute('draw')).toBeNull();
      expect(edge.getAttribute('pathLength')).toBeNull();
      expect(edge.getAttribute('stroke-dasharray')).toBeNull();
      expect(edge.getAttribute('stroke-dashoffset')).toBeNull();
      expect(node.style.opacity).toBe('');
      expect(body.style.transform).toBe('');
      expect(hubRing.style.transform).toBe('');
      expect(hubRing.style.opacity).toBe('');
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

describe('plain-English status helpers', () => {
  const now = Date.parse('2026-12-23T12:00:00.000Z');

  it('formats relative last-synced and last-active times deterministically', () => {
    expect(formatRelativeTime(null, now)).toBe('Never');
    expect(formatRelativeTime('not-a-date', now)).toBe('Never');
    expect(formatRelativeTime('2026-12-23T11:59:35.000Z', now)).toBe('Just now');
    expect(formatRelativeTime('2026-12-23T11:58:30.000Z', now)).toBe('1 min ago');
    expect(formatRelativeTime('2026-12-23T11:45:00.000Z', now)).toBe('15 min ago');
    expect(formatRelativeTime('2026-12-23T11:00:00.000Z', now)).toBe('1 hr ago');
    expect(formatRelativeTime('2026-12-23T09:30:00.000Z', now)).toBe('2 hrs ago');
    expect(formatRelativeTime('2026-12-22T12:00:00.000Z', now)).toBe('1 day ago');
    expect(formatRelativeTime('2026-12-20T12:00:00.000Z', now)).toBe('3 days ago');
    const older = formatRelativeTime('2026-12-10T12:00:00.000Z', now);
    expect(older).toMatch(/2026/);
    expect(older).toMatch(/(Dec|12)/);
    expect(older).toMatch(/\d{1,2}:\d{2}/);
    expect(older).not.toMatch(/days? ago/);
    expect(formatRelativeTime('garbage', now)).toBe('Never');
  });

  it('labels remote peers honestly without echoing this browser live sync presence', () => {
    expect(peerPresence('2026-12-23T11:58:00.000Z', now)).toEqual({
      key: 'active',
      word: 'Active',
    });
    expect(peerPresence('2026-12-23T11:55:00.000Z', now)).toEqual({
      key: 'active',
      word: 'Active',
    });
    expect(peerPresence('2026-12-23T11:54:59.000Z', now)).toEqual({
      key: 'paired',
      word: 'Paired',
    });
    expect(peerPresence('2026-12-20T12:00:00.000Z', now)).toEqual({
      key: 'paired',
      word: 'Paired',
    });
    expect(peerPresence(null, now)).toEqual({ key: 'paired', word: 'Paired' });
    expect(peerPresence('not-a-date', now)).toEqual({ key: 'paired', word: 'Paired' });
  });

  it('writes exact topology summaries for zero, one, and many peers plus offline/paused states', () => {
    const peer = makeDevice('peer_1_0123456789abcdef', 'Phone', 1);
    expect(graphSummaryText(PAIRED_STATUS)).toBe(
      'This device and 1 encrypted relay. No other devices paired yet.',
    );
    expect(graphSummaryText({ ...PAIRED_STATUS, devices: [peer] })).toBe(
      'This device and 1 paired device via 1 encrypted relay.',
    );
    expect(graphSummaryText(MULTI_DEVICE_STATUS)).toBe(
      'This device and 7 paired devices via 1 encrypted relay.',
    );
    expect(graphSummaryText({ ...PAIRED_STATUS, state: 'offline' })).toContain(
      'Offline — queued locally.',
    );
    expect(
      graphSummaryText({ ...PAIRED_STATUS, state: 'idle', enabled: false }),
    ).toContain('Paused.');
  });

  it('summarizes the pending queue concisely even when offline', () => {
    expect(queueSummaryText({ ...PAIRED_STATUS, pendingCount: 0 })).toBe('All caught up');
    expect(queueSummaryText({ ...PAIRED_STATUS, pendingCount: 1 })).toBe('1 waiting');
    expect(queueSummaryText({ ...PAIRED_STATUS, pendingCount: 2 })).toBe('2 waiting');
    expect(queueSummaryText({ ...PAIRED_STATUS, state: 'offline', pendingCount: 4 })).toBe(
      '4 waiting',
    );
    expect(queueSummaryText({ ...PAIRED_STATUS, state: 'offline', pendingCount: 0 })).toBe(
      'All caught up',
    );
  });
});

describe('SyncPage 3-tab hub layout, InfoTip, and SyncConfirmDialog', () => {
  const now = Date.parse('2026-12-22T11:15:00.000Z');

  it('places compact status strip above 3 tabs and defaults to Network with graph + devices', () => {
    const html = renderToStaticMarkup(
      <SyncPage
        protocol="https:"
        initialStatus={PAIRED_STATUS}
        initialSecrets={SECRETS}
        initialLoading={false}
        now={now}
      />,
    );
    const stripAt = html.indexOf('class="sync-status-strip"');
    const tabsAt = html.indexOf('role="tablist"');
    const graphAt = html.indexOf('data-sync-graph="true"');
    const devicesAt = html.indexOf('aria-label="Connected devices"');
    expect(stripAt).toBeGreaterThan(0);
    expect(tabsAt).toBeGreaterThan(stripAt);
    expect(graphAt).toBeGreaterThan(tabsAt);
    expect(devicesAt).toBeGreaterThan(graphAt);

    expect(html).toContain('Last synced <strong>1 hr ago</strong>');
    expect(html).toContain('2 waiting');
    expect(html).toContain('This device and 1 encrypted relay. No other devices paired yet.');
    expect(html).toContain('aria-label="About encrypted relay"');
    expect(html).toContain('aria-label="About connected devices"');
    // Manage and Pair & Backup panels are hidden while Network is selected.
    expect(html).not.toContain('id="sync-share-link"');
    expect(html).not.toContain('Rotate Sync Key…');
  });

  it('renders connected devices with Rename on current device and Remove only on remote peers', () => {
    const html = renderToStaticMarkup(
      <SyncPage
        protocol="https:"
        initialStatus={MULTI_DEVICE_STATUS}
        initialSecrets={SECRETS}
        initialLoading={false}
        now={Date.parse('2026-12-22T10:16:00.000Z')}
      />,
    );
    expect(html).toContain('aria-label="Connected devices"');
    expect(html).toContain('<span class="sync-tab-count">8</span>');
    for (const name of PEER_NAMES) {
      expect(html).toContain(name);
      expect(html).toContain(`aria-label="Remove ${name}"`);
    }
    expect(html).toContain('Chrome on Linux');
    expect(html).not.toContain('aria-label="Remove Chrome on Linux"');
    expect(html).not.toContain('Old Phone');
    expect(html).toContain('(This device)');
    expect(html).toContain('Last active: 2 min ago');
    expect(html).toContain('This device and 7 paired devices via 1 encrypted relay.');
    expect(html).toContain('>Rename</button>');
    expect(html).not.toContain('id="sync-device-rename"');
  });

  it('shows live sync presence only on this device and honest Active/Paired labels on remote peers', () => {
    const presenceStatus: SyncStatusSnapshot = {
      ...PAIRED_STATUS,
      devices: [
        makeDevice('device_0123456789abcdef', 'Chrome on Linux', 0, {
          isCurrent: true,
          lastActiveAt: '2026-12-23T11:59:00.000Z',
        }),
        makeDevice('peer_stale_0123456789abcdef', 'Stale Phone', 1, {
          lastActiveAt: '2026-12-20T11:59:00.000Z',
        }),
        makeDevice('peer_fresh_0123456789abcdef', 'Fresh Tablet', 1, {
          lastActiveAt: '2026-12-23T11:59:00.000Z',
        }),
      ],
    };
    const html = renderToStaticMarkup(
      <SyncPage
        protocol="https:"
        initialStatus={presenceStatus}
        initialLoading={false}
        now={Date.parse('2026-12-23T12:00:00.000Z')}
      />,
    );
    expect(html).toContain('Synced');
    const rowParts = html.split('<li class="sync-device-row"').slice(1);
    const rowFor = (name: string): string =>
      rowParts.find((part) => part.split('</li>')[0]?.includes(name))?.split('</li>')[0] ?? '';

    const currentRow = rowFor('Chrome on Linux');
    expect(currentRow).toContain('(This device)');
    expect(currentRow).toContain('In sync');
    expect(currentRow).toContain('data-state="synced"');
    expect(currentRow).toContain('>Rename</button>');
    expect(currentRow).not.toContain('>Remove</button>');

    const staleRow = rowFor('Stale Phone');
    expect(staleRow).toContain('Last active: 3 days ago');
    expect(staleRow).toContain('Paired');
    expect(staleRow).not.toContain('In sync');
    expect(staleRow).toContain('data-state="paired"');
    expect(staleRow).toContain('aria-label="Remove Stale Phone"');

    const freshRow = rowFor('Fresh Tablet');
    expect(freshRow).toContain('Active');
    expect(freshRow).not.toContain('In sync');
    expect(freshRow).toContain('data-state="active"');
    expect(freshRow).toContain('aria-label="Remove Fresh Tablet"');
  });

  it('renders Pair & Backup tab with QR, copyable link, hidden/revealed phrase, and iOS note', () => {
    const hiddenPhrase = renderToStaticMarkup(
      <SyncPage
        protocol="https:"
        origin="https://ppboard.pages.dev"
        initialStatus={PAIRED_STATUS}
        initialSecrets={SECRETS}
        initialLoading={false}
        initialTab="pair"
      />,
    );
    expect(hiddenPhrase).toContain('Pair another device');
    expect(hiddenPhrase).toContain('class="sync-qr-svg"');
    expect(hiddenPhrase).toContain('aria-label="Copy link — pairing URL"');
    expect(hiddenPhrase).toContain('aria-label="Copy phrase — 24-word recovery phrase"');
    expect(hiddenPhrase).toContain('Reveal 24-word recovery phrase');
    expect(hiddenPhrase).not.toContain('data-testid="recovery-phrase"');
    expect(hiddenPhrase).toContain('Share → Add to Home Screen');
    expect(hiddenPhrase).toContain('cannot be recovered');
    // Live regions live outside buttons: link + phrase.
    expect(hiddenPhrase.match(/class="sync-copy-tip"/g)).toHaveLength(2);

    const revealed = renderToStaticMarkup(
      <SyncPage
        protocol="https:"
        origin="https://ppboard.pages.dev"
        initialStatus={PAIRED_STATUS}
        initialSecrets={SECRETS}
        initialLoading={false}
        initialTab="pair"
        initialPhraseVisible
      />,
    );
    expect(revealed).toContain('Hide recovery phrase');
    expect(revealed).toContain('data-testid="recovery-phrase"');
    expect(revealed.match(/class="sync-phrase-word"/g)).toHaveLength(24);
    expect(recoveryPhraseText(revealed)).toBe(SECRETS.recoveryPhrase);
  });

  it('renders accessible InfoTip trigger markup and Cancel-first SyncConfirmDialog', () => {
    const tipHtml = renderToStaticMarkup(
      <InfoTip topic="encrypted relay">Stores ciphertext only.</InfoTip>,
    );
    expect(tipHtml).toContain('type="button"');
    expect(tipHtml).toContain('aria-label="About encrypted relay"');
    expect(tipHtml).toContain('aria-expanded="false"');
    expect(tipHtml).not.toContain('aria-describedby=');
    expect(tipHtml).not.toContain('role="tooltip"');

    const busyDialogHtml = renderToStaticMarkup(
      <SyncConfirmDialog
        open
        onOpenChange={() => undefined}
        title='Rotate Sync Key?'
        description="Replaces your key."
        consequences={['Cuts off old devices.']}
        confirmLabel="Rotate Sync Key"
        busyLabel="Rotating…"
        busy
        error={null}
        onConfirm={() => undefined}
      />,
    );
    expect(busyDialogHtml).toContain('aria-busy="true"');
    expect(busyDialogHtml).toContain('aria-disabled="true"');
    expect(busyDialogHtml).not.toContain('disabled=""');
    expect(busyDialogHtml).toContain('Rotating…');

    const dialogHtml = renderToStaticMarkup(
      <SyncConfirmDialog
        open
        onOpenChange={() => undefined}
        title='Remove "Phone"?'
        description="This removes the device."
        consequences={['Disconnects next time online.', 'Keeps local data untouched.']}
        confirmLabel="Remove device"
        busyLabel="Removing…"
        busy={false}
        error={null}
        onConfirm={() => undefined}
      />,
    );
    expect(dialogHtml).toContain('Remove &quot;Phone&quot;?');
    expect(dialogHtml).toContain('Disconnects next time online.');
    expect(dialogHtml).toContain('data-sync-confirm-cancel="true"');
    expect(dialogHtml).toContain('>Cancel</button>');
    expect(dialogHtml).toContain('>Remove device</button>');
    expect(dialogHtml.indexOf('Cancel')).toBeLessThan(dialogHtml.indexOf('Remove device'));
  });

  it('covers syncing, idle paused/ready, and error status states truthfully', () => {
    const syncing = renderToStaticMarkup(
      <SyncPage
        protocol="https:"
        initialStatus={{ ...PAIRED_STATUS, state: 'syncing', pendingCount: 1 }}
        initialLoading={false}
      />,
    );
    expect(syncing).toContain('data-sync-state="syncing"');
    expect(syncing).toContain('Syncing…');
    expect(syncing).toContain('1 waiting');
    expect(syncing).toMatch(/disabled=""[^>]*>Syncing…<\/button>/);

    const paused = renderToStaticMarkup(
      <SyncPage
        protocol="https:"
        initialStatus={{ ...PAIRED_STATUS, state: 'idle', enabled: false }}
        initialLoading={false}
        initialTab="manage"
      />,
    );
    expect(paused).toContain('Paused');
    expect(paused).toContain('>Resume sync</button>');
    expect(paused).not.toContain('Disable without wiping');
    expect(paused).not.toContain('>Sync now</button>');

    const pausedNetwork = renderToStaticMarkup(
      <SyncPage
        protocol="https:"
        initialStatus={{ ...PAIRED_STATUS, state: 'idle', enabled: false }}
        initialLoading={false}
        initialTab="network"
      />,
    );
    expect(pausedNetwork).toContain('>Resume sync</button>');
    expect(pausedNetwork).not.toContain('>Sync now</button>');

    const ready = renderToStaticMarkup(
      <SyncPage
        protocol="https:"
        initialStatus={{ ...PAIRED_STATUS, state: 'idle', enabled: true }}
        initialLoading={false}
        initialTab="manage"
      />,
    );
    expect(ready).toContain('Ready');
    expect(ready).toContain('Disable without wiping');
    expect(ready).toContain('Rotate Sync Key…');
    expect(ready).toContain('>Unlink this device</button>');
    expect(ready).toContain('Wipe / Unlink…');
    expect(ready).toContain('Developer details');
    expect(ready).toContain('About observed cursor');
    expect(ready).toContain('About pending queue');

    const fullNetwork = renderToStaticMarkup(
      <SyncPage
        protocol="https:"
        initialStatus={{
          ...PAIRED_STATUS,
          peerCount: 3,
          devices: [
            {
              deviceId: 'aaaaaaaaaaaaaaaa',
              name: 'Laptop',
              platform: 'desktop',
              firstSeenAt: '2026-12-22T10:00:00.000Z',
              lastActiveAt: '2026-12-22T11:58:00.000Z',
              leftAt: null,
              isCurrent: true,
            },
            {
              deviceId: 'bbbbbbbbbbbbbbbb',
              name: 'Phone',
              platform: 'mobile',
              firstSeenAt: '2026-12-22T10:05:00.000Z',
              lastActiveAt: '2026-12-22T11:56:00.000Z',
              leftAt: null,
            },
            {
              deviceId: 'cccccccccccccccc',
              name: 'Tablet',
              platform: 'tablet',
              firstSeenAt: '2026-12-22T10:10:00.000Z',
              lastActiveAt: '2026-12-22T11:55:00.000Z',
              leftAt: null,
            },
          ],
        }}
        initialLoading={false}
        initialTab="network"
      />,
    );
    expect(fullNetwork).toContain('3 / 3');

    const errored = renderToStaticMarkup(
      <SyncPage
        protocol="https:"
        initialStatus={{ ...PAIRED_STATUS, state: 'error', lastError: 'HTTP 503' }}
        initialLoading={false}
      />,
    );
    expect(errored).toContain('data-sync-state="error"');
    expect(errored).toContain('Sync error');
    expect(errored).toContain('Last error: HTTP 503');
  });

  it('keeps rollback and deleted safety actions available', () => {
    const rollback = renderToStaticMarkup(
      <SyncPage
        protocol="https:"
        initialStatus={{
          ...PAIRED_STATUS,
          state: 'rollback-warning',
          rollbackReasons: [
            { kind: 'cursor_regression', expected: 42, observed: 10 },
          ],
        }}
        initialLoading={false}
      />,
    );
    expect(rollback).toContain('data-sync-state="rollback-warning"');
    expect(rollback).toContain('Relay rollback detected — sync paused');
    expect(rollback).toContain('>Unlink this device</button>');
    expect(rollback).toContain('Wipe / Unlink…');

    const deleted = renderToStaticMarkup(
      <SyncPage
        protocol="https:"
        initialStatus={{ ...PAIRED_STATUS, state: 'deleted', deleted: true }}
        initialLoading={false}
      />,
    );
    expect(deleted).toContain('data-sync-state="deleted"');
    expect(deleted).toContain('Sync is stopped so cleared records cannot resurrect.');
    expect(deleted).toContain('>Unlink this device</button>');
  });
});

describe('CopyButton behavior and accessible markup', () => {
  beforeEach(() => {
    resetCopyAnnouncer();
  });

  it('renders a polite live region outside an enabled button and swaps feedback text', () => {
    const html = renderToStaticMarkup(
      <CopyButton text="secret" label="Copy link" ariaLabel="Copy pairing link" />,
    );
    expect(html).toContain('type="button"');
    expect(html).toContain('aria-label="Copy pairing link"');
    expect(html).toContain('Copy link');
    expect(html).toContain('data-copied="false"');
    expect(html).toContain('class="sync-copy-tip"');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('data-visible="false"');
    expect(html).toContain('data-error="false"');
    expect(html).not.toContain('disabled');
    expect(html.indexOf('</button>')).toBeLessThan(html.indexOf('role="status"'));
  });

  it('appends U+00A0 when the same announcement repeats back-to-back', () => {
    expect(nextCopyMessage('Copied')).toBe('Copied');
    expect(nextCopyMessage('Copied')).toBe('Copied\u00A0');
    expect(nextCopyMessage('Copied')).toBe('Copied');
    expect(nextCopyMessage('Copy failed')).toBe('Copy failed');
    resetCopyAnnouncer();
    expect(nextCopyMessage('Copied')).toBe('Copied');
  });

  it('uses the async clipboard first and does not touch the legacy path', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const legacyCopy = vi.fn().mockReturnValue(true);
    const outcome = await copyValue('payload', { clipboard: { writeText }, legacyCopy });
    expect(writeText).toHaveBeenCalledWith('payload');
    expect(legacyCopy).not.toHaveBeenCalled();
    expect(outcome).toEqual({ ok: true, message: 'Copied', fallbackText: null });
  });

  it('falls back synchronously when the Clipboard API rejects or is absent', async () => {
    const legacyCopy = vi.fn().mockReturnValue(true);
    const rejected = await copyValue('payload', {
      clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
      legacyCopy,
    });
    expect(legacyCopy).toHaveBeenCalledWith('payload');
    expect(rejected).toEqual({ ok: true, message: 'Copied', fallbackText: null });

    const absent = vi.fn().mockReturnValue(true);
    const missing = await copyValue('payload', { clipboard: undefined, legacyCopy: absent });
    expect(absent).toHaveBeenCalledWith('payload');
    expect(missing.ok).toBe(true);
  });

  it('reveals the selectable textarea fallback when both copy paths fail', async () => {
    const outcome = await copyValue('recovery words', {
      clipboard: undefined,
      legacyCopy: () => false,
    });
    expect(outcome).toEqual({
      ok: false,
      message: 'Copy failed',
      fallbackText: 'recovery words',
    });
  });

  it('treats a missing document in legacyCopyText as an honest failure', () => {
    expect(legacyCopyText('payload')).toBe(false);
  });
});

describe('device rename validation and worker submission', () => {
  it('validates empty, long, control-character, and valid names', () => {
    expect(validateDeviceName('')).toBe('Enter a device name.');
    expect(validateDeviceName('   ')).toBe('Enter a device name.');
    expect(validateDeviceName('a'.repeat(65))).toBe(
      'Keep the device name to 64 characters or fewer.',
    );
    expect(validateDeviceName('Laptop\u0000')).toBe(
      'Device name cannot contain control characters.',
    );
    expect(validateDeviceName('a'.repeat(64))).toBeNull();
    expect(validateDeviceName('  Study Laptop  ')).toBeNull();
  });

  it('detects IME composition on Enter and legacy keyCode 229', () => {
    expect(isImeComposing({ isComposing: true })).toBe(true);
    expect(isImeComposing({ nativeEvent: { isComposing: true } })).toBe(true);
    expect(isImeComposing({ keyCode: 229 })).toBe(true);
    expect(isImeComposing({ isComposing: false, keyCode: 13 })).toBe(false);
    expect(isImeComposing({})).toBe(false);
  });

  it('sends sync-rename-device with a trimmed name through the worker port', async () => {
    const sent: unknown[] = [];
    const port = fakeResultPort(sent, (request) => ({
      ...PAIRED_STATUS,
      deviceName: request.name,
    }));
    const result = await submitDeviceRename(port, '  Study Laptop  ');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'sync-rename-device', name: 'Study Laptop' });
    expect(result).toEqual({
      ok: true,
      status: expect.objectContaining({ deviceName: 'Study Laptop' }),
      name: 'Study Laptop',
    });
  });

  it('short-circuits invalid names before posting and reports a missing worker', async () => {
    const sent: unknown[] = [];
    const port = fakeResultPort(sent, () => PAIRED_STATUS);

    const empty = await submitDeviceRename(port, '   ');
    expect(empty).toEqual({ ok: false, error: 'Enter a device name.' });
    expect(sent).toHaveLength(0);

    const missing = await submitDeviceRename(null, 'Study Laptop');
    expect(missing).toEqual({
      ok: false,
      error: 'The data worker is unavailable in this browser.',
    });
  });

  it('surfaces worker rename failures as an inline error string', async () => {
    const sent: unknown[] = [];
    const port = fakeResultPort(sent, () => PAIRED_STATUS, {
      error: 'rename rejected by worker',
    });
    const result = await submitDeviceRename(port, 'Study Laptop');
    expect(sent).toHaveLength(1);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('rename rejected by worker');
    }
  });
});
