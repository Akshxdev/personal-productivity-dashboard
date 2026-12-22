import { assertDayKey, assertId, assertKind, assertSchema, assertTimestamp, EventError } from './events'
import type { EventPayload, EventRow } from './events'
import { parseHlc } from './hlc'

/**
 * Immutable cross-device sync envelope (ADR 0010). Carries no local journal
 * `seq`: each device assigns its own contiguous local `seq` on merge.
 *
 * Kept separate from `core/events.ts` so the classic Dashboard IIFE entry
 * bundle (`dashboard-*.js`) never pulls in `core/hlc.ts` or sync validators.
 */
export interface SyncEnvelope {
  readonly id: string
  readonly ts: string
  readonly kind: string
  readonly payload: string
  readonly schema: number
  readonly hlc?: string
  readonly deviceId?: string
  readonly originSeq?: number
}

function fail(message: string): never {
  throw new EventError(message)
}

function assertPayload(payload: EventPayload): void {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    fail('event payload is not an object')
  }
  assertDayKey(payload.dayKey)
}

/** Validate a sync envelope received from another device (ADR 0010). */
export function assertSyncEnvelope(envelope: SyncEnvelope): void {
  if (typeof envelope !== 'object' || envelope === null || Array.isArray(envelope)) {
    fail('sync envelope is not an object')
  }
  assertId(envelope.id)
  assertTimestamp(envelope.ts)
  assertKind(envelope.kind)
  assertSchema(envelope.schema)
  if (typeof envelope.payload !== 'string') {
    fail(`event ${envelope.id} payload is not a JSON string`)
  }
  let payload: unknown
  try {
    payload = JSON.parse(envelope.payload)
  } catch {
    fail(`event ${envelope.id} has a payload that is not JSON`)
  }
  assertPayload(payload as EventPayload)
  if (envelope.hlc !== undefined) {
    if (typeof envelope.hlc !== 'string' || parseHlc(envelope.hlc) === null) {
      fail(`event ${envelope.id} has an invalid HLC ${JSON.stringify(envelope.hlc)}`)
    }
  }
  if (envelope.deviceId !== undefined) {
    if (typeof envelope.deviceId !== 'string' || envelope.deviceId.trim().length === 0) {
      fail(`event ${envelope.id} has an invalid deviceId`)
    }
  }
  if (envelope.originSeq !== undefined) {
    if (!Number.isInteger(envelope.originSeq) || envelope.originSeq < 1) {
      fail(`event ${envelope.id} has an invalid originSeq ${JSON.stringify(envelope.originSeq)}`)
    }
  }
}

/** Extract the canonical HLC string from an EventRow/SyncEnvelope or its JSON payload. */
export function extractHlc(row: {
  readonly hlc?: string | undefined
  readonly payload: string
}): string | undefined {
  if (typeof row.hlc === 'string' && parseHlc(row.hlc) !== null) return row.hlc
  try {
    const parsed: unknown = JSON.parse(row.payload)
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      typeof (parsed as Record<string, unknown>).hlc === 'string'
    ) {
      const candidate = (parsed as Record<string, unknown>).hlc as string
      if (parseHlc(candidate) !== null) return candidate
    }
  } catch {
    // Malformed payloads are rejected by assertEventRow / assertSyncEnvelope.
  }
  return undefined
}

/** Convert a committed local journal row into an immutable cross-device SyncEnvelope. */
export function toSyncEnvelope(row: EventRow): SyncEnvelope {
  let hlc = row.hlc
  let deviceId = row.deviceId
  let originSeq = row.originSeq
  try {
    const parsed: unknown = JSON.parse(row.payload)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>
      if (hlc === undefined && typeof record.hlc === 'string' && parseHlc(record.hlc) !== null) {
        hlc = record.hlc
      }
      if (deviceId === undefined && typeof record.deviceId === 'string' && record.deviceId.length > 0) {
        deviceId = record.deviceId
      }
      if (
        originSeq === undefined &&
        typeof record.originSeq === 'number' &&
        Number.isInteger(record.originSeq) &&
        record.originSeq >= 1
      ) {
        originSeq = record.originSeq
      }
    }
  } catch {
    // Keep envelope fields as provided.
  }
  return {
    id: row.id,
    ts: row.ts,
    kind: row.kind,
    payload: row.payload,
    schema: row.schema,
    ...(hlc !== undefined ? { hlc } : {}),
    ...(deviceId !== undefined ? { deviceId } : {}),
    ...(originSeq !== undefined ? { originSeq } : {}),
  }
}
