/**
 * Hybrid Logical Clock (HLC) for causal ordering across devices without a
 * central server. Pure and zero-dependency (ADR 0010).
 *
 * Canonical string encoding prefixes an ISO-8601 UTC millisecond timestamp so
 * lexicographic order in both JS and SQLite (`ORDER BY COALESCE(hlc, at), id`)
 * matches `(physicalMs, counter, nodeId)` and sorts cleanly alongside legacy
 * events that carry only an ISO-8601 UTC `ts`/`at`.
 */

export interface HlcTimestamp {
  readonly physicalMs: number
  readonly counter: number
  readonly nodeId: string
}

/** 6 decimal digits in the canonical encoding (1,000,000 ticks per ms). */
export const HLC_COUNTER_MAX = 999_999
const MAX_PHYSICAL_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999)
const NODE_ID_PATTERN = /^[^\s\u0000-\u001f\u007f]+$/
const HLC_PATTERN = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)-(\d{6})-([^\s\u0000-\u001f\u007f]+)$/

export function isValidNodeId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && NODE_ID_PATTERN.test(value)
}

export function isValidHlc(value: unknown): value is HlcTimestamp {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const candidate = value as Partial<HlcTimestamp>
  return (
    typeof candidate.physicalMs === 'number' &&
    Number.isInteger(candidate.physicalMs) &&
    candidate.physicalMs >= 0 &&
    candidate.physicalMs <= MAX_PHYSICAL_MS &&
    typeof candidate.counter === 'number' &&
    Number.isInteger(candidate.counter) &&
    candidate.counter >= 0 &&
    candidate.counter <= HLC_COUNTER_MAX &&
    isValidNodeId(candidate.nodeId)
  )
}

export function createHlc(
  nodeId: string,
  physicalMs: number = 0,
  counter: number = 0,
): HlcTimestamp {
  const hlc: HlcTimestamp = { physicalMs: Math.trunc(physicalMs), counter: Math.trunc(counter), nodeId }
  if (!isValidHlc(hlc)) {
    throw new Error(`Invalid HLC timestamp: ${JSON.stringify(hlc)}`)
  }
  return hlc
}

export function compareHlc(a: HlcTimestamp, b: HlcTimestamp): number {
  if (a.physicalMs !== b.physicalMs) return a.physicalMs - b.physicalMs
  if (a.counter !== b.counter) return a.counter - b.counter
  if (a.nodeId === b.nodeId) return 0
  return a.nodeId < b.nodeId ? -1 : 1
}

export function formatHlc(hlc: HlcTimestamp): string {
  if (!isValidHlc(hlc)) {
    throw new Error(`Invalid HLC timestamp: ${JSON.stringify(hlc)}`)
  }
  const iso = new Date(hlc.physicalMs).toISOString()
  const counter = String(hlc.counter).padStart(6, '0')
  return `${iso}-${counter}-${hlc.nodeId}`
}

export function parseHlc(text: string): HlcTimestamp | null {
  if (typeof text !== 'string') return null
  const match = HLC_PATTERN.exec(text)
  if (!match) return null
  const iso = match[1]!
  const parsedMs = Date.parse(iso)
  if (!Number.isFinite(parsedMs) || new Date(parsedMs).toISOString() !== iso) return null
  const counter = Number(match[2]!)
  const nodeId = match[3]!
  const hlc: HlcTimestamp = { physicalMs: parsedMs, counter, nodeId }
  return isValidHlc(hlc) ? hlc : null
}

/** Advance a local HLC on a new local write. */
export function tickHlc(local: HlcTimestamp, physicalNowMs: number): HlcTimestamp {
  const wallMs = Math.max(0, Math.min(MAX_PHYSICAL_MS, Math.trunc(physicalNowMs)))
  if (wallMs > local.physicalMs) {
    return { physicalMs: wallMs, counter: 0, nodeId: local.nodeId }
  }
  if (local.counter >= HLC_COUNTER_MAX) {
    return { physicalMs: local.physicalMs + 1, counter: 0, nodeId: local.nodeId }
  }
  return { physicalMs: local.physicalMs, counter: local.counter + 1, nodeId: local.nodeId }
}

/** Advance a local HLC upon receiving a remote event's HLC. */
export function receiveHlc(
  local: HlcTimestamp,
  remote: HlcTimestamp,
  physicalNowMs: number,
): HlcTimestamp {
  const wallMs = Math.max(0, Math.min(MAX_PHYSICAL_MS, Math.trunc(physicalNowMs)))
  const nextPhysical = Math.max(local.physicalMs, remote.physicalMs, wallMs)

  let nextCounter: number
  if (nextPhysical === local.physicalMs && nextPhysical === remote.physicalMs) {
    nextCounter = Math.max(local.counter, remote.counter) + 1
  } else if (nextPhysical === local.physicalMs) {
    nextCounter = local.counter + 1
  } else if (nextPhysical === remote.physicalMs) {
    nextCounter = remote.counter + 1
  } else {
    nextCounter = 0
  }

  if (nextCounter > HLC_COUNTER_MAX) {
    return { physicalMs: nextPhysical + 1, counter: 0, nodeId: local.nodeId }
  }
  return { physicalMs: nextPhysical, counter: nextCounter, nodeId: local.nodeId }
}

/** Sort key for an event: canonical HLC string when present, else ISO `ts`/`at`. */
export function eventOrderKey(event: {
  readonly hlc?: string | null | undefined
  readonly ts?: string | undefined
  readonly at?: string | undefined
}): string {
  if (typeof event.hlc === 'string' && event.hlc.length > 0 && parseHlc(event.hlc) !== null) {
    return event.hlc
  }
  return event.ts ?? event.at ?? ''
}

/** Deterministic total order over events: `(hlc, id)`, falling back to `(ts, id)`. */
export function compareEventOrder(
  a: {
    readonly id: string
    readonly hlc?: string | null | undefined
    readonly ts?: string | undefined
    readonly at?: string | undefined
  },
  b: {
    readonly id: string
    readonly hlc?: string | null | undefined
    readonly ts?: string | undefined
    readonly at?: string | undefined
  },
): number {
  const left = eventOrderKey(a)
  const right = eventOrderKey(b)
  if (left !== right) return left < right ? -1 : 1
  if (a.id === b.id) return 0
  return a.id < b.id ? -1 : 1
}
