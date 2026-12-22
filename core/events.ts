import { parseHlc } from './hlc'

/**
 * The Event is the record (spec v2, "Data model"). Everything the product
 * shows is a projection of the event log.
 *
 * This module is pure: it imports nothing, from the browser or from Node. It
 * only decides what a well-formed Event is, so the journal, the worker and the
 * tests all agree on the shape before a row is written.
 */

/**
 * The event-log schema this build understands. An Event whose `schema` is
 * greater than this was written by a newer build: this tab goes read-only
 * rather than guessing how to read it.
 */
export const SUPPORTED_SCHEMA = 1

/**
 * `dayKey` is carried on every event because the Day is local (00:00 -> 24:00)
 * while `ts` is UTC. History must not shift when the user changes timezone, so
 * the local day is a fact of the event, not a calculation done at read time.
 */
export interface EventPayload {
  readonly dayKey: string
  readonly [key: string]: unknown
}

/** What a caller hands the engine. `id`, `ts` and `schema` are filled in. */
export interface EventInput {
  readonly id?: string
  readonly ts?: string
  readonly schema?: number
  readonly hlc?: string
  readonly deviceId?: string
  readonly originSeq?: number
  readonly kind: string
  readonly payload: EventPayload
}

/** One row of the journal, and one row of the view's `events` mirror. */
export interface EventRow {
  readonly seq: number
  readonly id: string
  readonly ts: string
  readonly kind: string
  /** JSON text, exactly as stored and replayed. Never re-encoded on the way. */
  readonly payload: string
  readonly schema: number
  readonly hlc?: string
  readonly deviceId?: string
  readonly originSeq?: number
}

/**
 * Immutable cross-device sync envelope (ADR 0010). Carries no local journal
 * `seq`: each device assigns its own contiguous local `seq` on merge.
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

const UUID_V7 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const KIND = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/
const DAY_KEY = /^(\d{4})-(\d{2})-(\d{2})$/
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

export class EventError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EventError'
  }
}

function fail(message: string): never {
  throw new EventError(message)
}

export function assertKind(kind: string): void {
  if (typeof kind !== 'string' || !KIND.test(kind)) {
    fail(`event kind ${JSON.stringify(kind)} is not a dotted kind`)
  }
}

export function assertId(id: string): void {
  if (typeof id !== 'string' || !UUID_V7.test(id)) {
    fail(`event id ${JSON.stringify(id)} is not a lower-case UUIDv7`)
  }
}

/** `ts` is ISO-8601 UTC. The round trip rejects impossible dates as well. */
export function assertTimestamp(ts: string): void {
  if (typeof ts !== 'string' || !ISO_UTC.test(ts)) {
    fail(`event ts ${JSON.stringify(ts)} is not an ISO-8601 UTC timestamp`)
  }
  const parsed = new Date(ts)
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString() !== ts) {
    fail(`event ts ${JSON.stringify(ts)} is not a real instant`)
  }
}

export function assertDayKey(dayKey: string): void {
  const match = typeof dayKey === 'string' ? DAY_KEY.exec(dayKey) : null
  if (!match) fail(`dayKey ${JSON.stringify(dayKey)} is not YYYY-MM-DD`)
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(Date.UTC(year, month - 1, day))
  if (
    Number.isNaN(date.getTime()) ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    fail(`dayKey ${JSON.stringify(dayKey)} is not a real calendar date`)
  }
}

export function assertSchema(schema: number): void {
  if (!Number.isInteger(schema) || schema < 1) {
    fail(`event schema ${JSON.stringify(schema)} is not an integer >= 1`)
  }
}

export function assertSeq(seq: number): void {
  if (!Number.isInteger(seq) || seq < 1) {
    fail(`event seq ${JSON.stringify(seq)} is not an integer >= 1`)
  }
}

function assertPayload(payload: EventPayload): void {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    fail('event payload is not an object')
  }
  assertDayKey(payload.dayKey)
}

export function assertEventInput(input: EventInput): void {
  assertKind(input.kind)
  assertPayload(input.payload)
  if (input.id !== undefined) assertId(input.id)
  if (input.ts !== undefined) assertTimestamp(input.ts)
  if (input.schema !== undefined) assertSchema(input.schema)
}

/** Validate a row that was read back from storage. */
export function assertEventRow(row: EventRow): void {
  assertSeq(row.seq)
  assertId(row.id)
  assertTimestamp(row.ts)
  assertKind(row.kind)
  assertSchema(row.schema)
  let payload: unknown
  try {
    payload = JSON.parse(row.payload)
  } catch {
    fail(`event ${row.id} has a payload that is not JSON`)
  }
  assertPayload(payload as EventPayload)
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

/**
 * Build the row that will be written: `seq` and the defaults supplied by the
 * caller are applied here, and nowhere else. The payload text is stringified
 * exactly once, so a replay hands the view the same bytes the journal holds.
 */
export function eventRow(
  input: EventInput,
  seq: number,
  defaults: { id: string; ts: string; schema: number },
): EventRow {
  assertSeq(seq)
  const row: EventRow = {
    seq,
    id: input.id ?? defaults.id,
    ts: input.ts ?? defaults.ts,
    kind: input.kind,
    payload: JSON.stringify(input.payload),
    schema: input.schema ?? defaults.schema,
  }
  assertEventRow(row)
  return row
}

/**
 * One `events.jsonl` parser, used by the archive reader and by the import
 * router alike: an archive is untrusted input, and two parsers that diverge
 * on an edge case (a schema that is not a number, a log that starts past
 * seq 1) would let one reader accept a generation the other refuses. Rows
 * must be contiguous from seq 1, each must pass `assertEventRow`, and a row
 * written by a newer build is refused here — before the schema comparison,
 * which only ever sees a number.
 */
export function parseEventsJsonl(bytes: Uint8Array): EventRow[] {
  let text: string
  try {
    text = new TextDecoder().decode(bytes)
  } catch (error) {
    fail(
      `events.jsonl could not be decoded: ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
  }
  const rows: EventRow[] = []
  const lines = text.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!
    if (line === '') continue
    const number = index + 1
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch {
      fail(`events.jsonl line ${number} is not JSON.`)
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      fail(`events.jsonl line ${number} is not an event.`)
    }
    const record = value as Record<string, unknown>
    const { seq, id, ts, kind, payload, schema } = record
    if (
      typeof seq !== 'number' ||
      typeof id !== 'string' ||
      typeof ts !== 'string' ||
      typeof kind !== 'string' ||
      typeof payload !== 'string' ||
      typeof schema !== 'number'
    ) {
      fail(`events.jsonl line ${number} is not an event this build reads.`)
    }
    // Narrowed by the check above.
    const row: EventRow = {
      seq: seq as number,
      id: id as string,
      ts: ts as string,
      kind: kind as string,
      payload: payload as string,
      schema: schema as number,
    }
    try {
      assertEventRow(row)
    } catch (error) {
      fail(
        `events.jsonl line ${number} is not an event this build reads: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
    if (row.schema > SUPPORTED_SCHEMA) {
      fail(
        `events.jsonl line ${number} uses schema ${row.schema}; this build reads schema ${SUPPORTED_SCHEMA}. Update the page before importing it.`,
      )
    }
    if (row.seq !== rows.length + 1) {
      fail(
        `events.jsonl has seq ${row.seq} where ${rows.length + 1} was expected; a complete log starts at 1 with no gaps.`,
      )
    }
    rows.push(row)
  }
  return rows
}
