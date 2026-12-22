import { useEffect, useRef, useState } from 'react';
import type { SyncDeviceRecord, SyncStatusSnapshot } from '../../core/sync-types';
import { DeviceIcon, LockIcon } from './SyncIcons';
import { animatePairHandshake, playSyncedSettle, startSyncPulse } from './motion';

/**
 * Lightweight hub-and-spoke SVG sync topology. Zero graph libraries: just
 * cubic Bezier channels from each active paired device to the blind relay.
 *
 * The whole SVG is decorative (`aria-hidden`); the Connected devices list
 * below the status bar is the single semantic source of truth. Stable data
 * attributes (`data-sync-graph`, `data-sync-state`, `data-sync-edge`,
 * `data-sync-node`, `data-sync-relay`, `data-current`) let issue 122 attach
 * `animejs` drawable paths and packet pulses without changing this geometry.
 */

export const GRAPH_MAX_PEERS = 6;

const ROW_HEIGHT = 44;
const ROW_GAP = 8;

function isCurrentRecord(record: SyncDeviceRecord, status: SyncStatusSnapshot): boolean {
  return Boolean(
    record.isCurrent || (status.deviceId && record.deviceId === status.deviceId),
  );
}

/** All active devices, always including a synthetic current-device row. */
export function connectedDevices(status: SyncStatusSnapshot): readonly SyncDeviceRecord[] {
  const active: SyncDeviceRecord[] = status.devices
    .filter((device) => !device.leftAt)
    .map((device) => {
      const current = isCurrentRecord(device, status);
      const preferred = current && status.deviceName?.trim() ? status.deviceName.trim() : device.name;
      return {
        ...device,
        name: preferred?.trim() || 'This device',
        isCurrent: current,
      };
    });

  if (!status.paired || !status.deviceId) return active;
  if (!active.some((device) => device.isCurrent)) {
    active.unshift({
      deviceId: status.deviceId,
      name: status.deviceName?.trim() || 'This device',
      platform: 'unknown',
      firstSeenAt: '',
      lastActiveAt: status.lastSyncedAt ?? '',
      leftAt: null,
      isCurrent: true,
    });
  }
  return active;
}

export interface GraphModel {
  readonly current: SyncDeviceRecord | null;
  /** At most GRAPH_MAX_PEERS active peers, in list order. */
  readonly peers: readonly SyncDeviceRecord[];
  readonly totalPeers: number;
  readonly overflow: number;
}

export function buildGraphModel(status: SyncStatusSnapshot): GraphModel {
  const all = connectedDevices(status);
  const current = all.find((device) => device.isCurrent) ?? null;
  const allPeers = all.filter((device) => !device.isCurrent);
  return {
    current,
    peers: allPeers.slice(0, GRAPH_MAX_PEERS),
    totalPeers: allPeers.length,
    overflow: Math.max(0, allPeers.length - GRAPH_MAX_PEERS),
  };
}

function useCompactLayout(): boolean {
  const [compact, setCompact] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 640px)').matches
      : false,
  );

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia('(max-width: 640px)');
    const onChange = (): void => setCompact(query.matches);
    onChange();
    query.addEventListener?.('change', onChange);
    return () => query.removeEventListener?.('change', onChange);
  }, []);

  return compact;
}

function truncateLabel(value: string, maxChars: number): string {
  const trimmed = value.trim() || 'This device';
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(1, maxChars - 1))}…`;
}

interface DeviceNodeProps {
  readonly device: SyncDeviceRecord;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly showTag: boolean;
}

function DeviceNode({ device, x, y, width, height, showTag }: DeviceNodeProps) {
  const maxChars = Math.max(10, Math.floor((width - 58) / 6.6));
  return (
    <g
      className={`sync-graph-node${device.isCurrent ? ' sync-graph-node-current' : ''}`}
      data-sync-node={device.deviceId}
      data-current={device.isCurrent ? 'true' : 'false'}
      transform={`translate(${x} ${y})`}
    >
      <g className="sync-graph-node-body">
        <rect
          className="sync-graph-node-box"
          x={0}
          y={0}
          width={width}
          height={height}
          rx={10}
        />
        <DeviceIcon
          platform={device.platform}
          x={11}
          y={(height - 14) / 2}
          width={14}
          height={14}
          className="sync-graph-node-icon"
        />
        <text
          className="sync-graph-node-name"
          x={32}
          y={showTag ? 17 : height / 2 + 4}
        >
          {truncateLabel(device.name, maxChars)}
        </text>
        {showTag ? (
          <text className="sync-graph-node-tag" x={32} y={32.5}>
            (This device)
          </text>
        ) : null}
        <circle
          className="sync-graph-node-state"
          cx={width - 13}
          cy={height / 2}
          r={3.5}
        />
      </g>
    </g>
  );
}

function RelayHub({ cx, cy, r }: { readonly cx: number; readonly cy: number; readonly r: number }) {
  return (
    <g
      className="sync-graph-hub"
      data-sync-relay="true"
      transform={`translate(${cx} ${cy})`}
    >
      <circle className="sync-graph-hub-ring" cx={0} cy={0} r={r} />
      <circle className="sync-graph-hub-core" cx={0} cy={0} r={r - 9} />
      <LockIcon
        x={-8}
        y={-8}
        width={16}
        height={16}
        className="sync-graph-hub-icon"
      />
      <text className="sync-graph-hub-label" x={0} y={r + 20} textAnchor="middle">
        Encrypted relay
      </text>
      <text className="sync-graph-hub-sub" x={0} y={r + 35} textAnchor="middle">
        zero-knowledge
      </text>
    </g>
  );
}

export interface SyncGraphProps {
  readonly status: SyncStatusSnapshot;
  /** Force the compact (<= 640px) geometry for SSR/tests without matchMedia. */
  readonly forceCompact?: boolean;
  /** Optional ref to the `Last synced` text for the syncing -> synced settle. */
  readonly timestampRef?: { readonly current: HTMLElement | null };
}

export function SyncGraph({ status, forceCompact, timestampRef }: SyncGraphProps) {
  const matchMediaCompact = useCompactLayout();
  const compact = forceCompact ?? matchMediaCompact;
  const { current, peers, overflow } = buildGraphModel(status);
  const hasOverflow = overflow > 0;
  const currentDeviceId = current?.deviceId ?? status.deviceId ?? null;
  const peerKey = peers.map((peer) => peer.deviceId).join('\u001f');

  const svgRef = useRef<SVGSVGElement | null>(null);
  const prevPeerIdsRef = useRef<Set<string> | null>(null);
  const prevStateRef = useRef<SyncStatusSnapshot['state'] | null>(null);

  // Focal handshake only when a genuinely new peer joins after initial mount.
  useEffect(() => {
    const currentIds = peerKey ? peerKey.split('\u001f') : [];
    const previous = prevPeerIdsRef.current;
    prevPeerIdsRef.current = new Set(currentIds);
    if (previous === null) return undefined;
    const joined = currentIds.filter((id) => !previous.has(id));
    if (joined.length === 0) return undefined;
    return animatePairHandshake(svgRef.current, joined);
  }, [peerKey]);

  // State indication: a directional packet pulse only while syncing, and a
  // single quiet settle immediately after syncing -> synced. First paint stays
  // still (and repeated renders at the same state never re-trigger motion).
  const currentDeviceIdRef = useRef<string | null>(currentDeviceId);
  currentDeviceIdRef.current = currentDeviceId;

  useEffect(() => {
    const previous = prevStateRef.current;
    prevStateRef.current = status.state;
    if (previous === null || previous === status.state) return undefined;
    if (status.state === 'syncing') {
      return startSyncPulse(svgRef.current, currentDeviceIdRef.current);
    }
    if (previous === 'syncing' && status.state === 'synced') {
      return playSyncedSettle(svgRef.current, timestampRef?.current ?? null);
    }
    return undefined;
  }, [status.state, timestampRef]);

  if (compact) {
    const hubX = 180;
    const hubY = 136;
    const hubR = 32;
    const nodeW = 148;
    const rows = Math.ceil(peers.length / 2);
    const peersTop = 236;
    const stackBottom = rows > 0 ? peersTop + rows * (ROW_HEIGHT + ROW_GAP) - ROW_GAP : peersTop;
    const overflowY = stackBottom + 12;
    const empty = peers.length === 0;
    const height = empty ? 272 : overflowY + (hasOverflow ? 22 + 14 : 16);
    const currentY = 16;

    const nodeCenterX = (index: number): number =>
      index % 2 === 0 ? 16 + nodeW / 2 : 196 + nodeW / 2;
    const nodeX = (index: number): number => (index % 2 === 0 ? 16 : 196);
    const nodeY = (index: number): number => peersTop + Math.floor(index / 2) * (ROW_HEIGHT + ROW_GAP);

    return (
      <figure className="sync-graph" data-sync-layout="compact">
        <svg
          ref={svgRef}
          className="sync-graph-svg"
          viewBox={`0 0 360 ${height}`}
          width="100%"
          role="presentation"
          aria-hidden="true"
          focusable="false"
          data-sync-graph="true"
          data-sync-state={status.state}
          data-layout="compact"
        >
          <g className="sync-graph-edges">
            {current ? (
              <path
                className="sync-graph-edge"
                data-sync-edge={current.deviceId}
                data-current="true"
                d={`M 180 ${currentY + ROW_HEIGHT} C 180 76 180 88 ${hubX} ${hubY - hubR}`}
                fill="none"
              />
            ) : null}
            {peers.map((peer, index) => {
              const left = index % 2 === 0;
              const x = nodeCenterX(index);
              const y = nodeY(index);
              const fromX = left ? hubX - hubR : hubX + hubR;
              const ctrlX = left ? fromX - 32 : fromX + 32;
              return (
                <path
                  key={peer.deviceId}
                  className="sync-graph-edge"
                  data-sync-edge={peer.deviceId}
                  data-current="false"
                  d={`M ${fromX} ${hubY} C ${ctrlX} ${hubY} ${x} ${y - 30} ${x} ${y}`}
                  fill="none"
                />
              );
            })}
          </g>

          <RelayHub cx={hubX} cy={hubY} r={hubR} />

          {current ? (
            <DeviceNode
              device={current}
              x={80}
              y={currentY}
              width={200}
              height={ROW_HEIGHT}
              showTag
            />
          ) : null}

          {peers.map((peer, index) => (
            <DeviceNode
              key={peer.deviceId}
              device={peer}
              x={nodeX(index)}
              y={nodeY(index)}
              width={nodeW}
              height={ROW_HEIGHT}
              showTag={false}
            />
          ))}

          <g className="sync-graph-packets">
            {current ? (
              <circle
                className="sync-graph-packet"
                data-sync-packet={current.deviceId}
                cx={0}
                cy={0}
                r={2.6}
                aria-hidden="true"
              />
            ) : null}
            {peers.map((peer) => (
              <circle
                key={peer.deviceId}
                className="sync-graph-packet"
                data-sync-packet={peer.deviceId}
                cx={0}
                cy={0}
                r={2.6}
                aria-hidden="true"
              />
            ))}
          </g>

          {empty ? (
            <text className="sync-graph-empty" x={180} y={250} textAnchor="middle">
              No other devices paired yet
            </text>
          ) : null}

          {hasOverflow ? (
            <g className="sync-graph-more" data-sync-overflow={overflow}>
              <rect x={124} y={overflowY} width={112} height={22} rx={11} />
              <text x={180} y={overflowY + 15} textAnchor="middle">
                +{overflow} more
              </text>
            </g>
          ) : null}
        </svg>
      </figure>
    );
  }

  // Desktop: current device on the left, blind relay in the centre, up to six
  // peer cards stacked on the right.
  const hubX = 352;
  const hubR = 40;
  const nodeW = 164;
  const stackH =
    peers.length > 0 ? peers.length * ROW_HEIGHT + (peers.length - 1) * ROW_GAP : 0;
  const extra = hasOverflow ? 22 + 8 : 0;
  const contentH = stackH + extra;
  const height = Math.max(340, contentH + 56);
  const top = (height - contentH) / 2;
  const hubY = height / 2;
  const currentY = hubY - ROW_HEIGHT / 2;
  const peerX = 532;
  const overflowY = top + stackH + 8;

  return (
    <figure className="sync-graph" data-sync-layout="desktop">
      <svg
        ref={svgRef}
        className="sync-graph-svg"
        viewBox={`0 0 720 ${height}`}
        width="100%"
        role="presentation"
        aria-hidden="true"
        focusable="false"
        data-sync-graph="true"
        data-sync-state={status.state}
        data-layout="desktop"
      >
        <g className="sync-graph-edges">
          {current ? (
            <path
              className="sync-graph-edge"
              data-sync-edge={current.deviceId}
              data-current="true"
              d={`M 180 ${hubY} C 224 ${hubY} 268 ${hubY} ${hubX - hubR} ${hubY}`}
              fill="none"
            />
          ) : null}
          {peers.map((peer, index) => {
            const y = top + ROW_HEIGHT / 2 + index * (ROW_HEIGHT + ROW_GAP);
            const fromX = hubX + hubR;
            return (
              <path
                key={peer.deviceId}
                className="sync-graph-edge"
                data-sync-edge={peer.deviceId}
                data-current="false"
                d={`M ${fromX} ${hubY} C ${fromX + 70} ${hubY} ${peerX - 70} ${y} ${peerX} ${y}`}
                fill="none"
              />
            );
          })}
        </g>

        <RelayHub cx={hubX} cy={hubY} r={hubR} />

        {current ? (
          <DeviceNode
            device={current}
            x={16}
            y={currentY}
            width={nodeW}
            height={ROW_HEIGHT}
            showTag
          />
        ) : null}

        {peers.map((peer, index) => (
          <DeviceNode
            key={peer.deviceId}
            device={peer}
            x={peerX}
            y={top + index * (ROW_HEIGHT + ROW_GAP)}
            width={nodeW}
            height={ROW_HEIGHT}
            showTag={false}
          />
        ))}

        <g className="sync-graph-packets">
          {current ? (
            <circle
              className="sync-graph-packet"
              data-sync-packet={current.deviceId}
              cx={0}
              cy={0}
              r={2.6}
              aria-hidden="true"
            />
          ) : null}
          {peers.map((peer) => (
            <circle
              key={peer.deviceId}
              className="sync-graph-packet"
              data-sync-packet={peer.deviceId}
              cx={0}
              cy={0}
              r={2.6}
              aria-hidden="true"
            />
          ))}
        </g>

        {peers.length === 0 ? (
          <text className="sync-graph-empty" x={540} y={hubY + 4} textAnchor="middle">
            No other devices paired yet
          </text>
        ) : null}

        {hasOverflow ? (
          <g className="sync-graph-more" data-sync-overflow={overflow}>
            <rect x={peerX + 22} y={overflowY} width={120} height={22} rx={11} />
            <text x={peerX + 82} y={overflowY + 15} textAnchor="middle">
              +{overflow} more
            </text>
          </g>
        ) : null}
      </svg>
    </figure>
  );
}
