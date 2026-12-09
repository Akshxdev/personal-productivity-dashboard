/**
 * UUIDv7 for event ids: time-ordered, so the journal sorts by time without
 * trusting a clock that may be adjusted. Pure: the random source is passed in,
 * which keeps this module free of both `crypto` and Node.
 *
 * Layout (RFC 9562): 48 bits of milliseconds, version 7, 12 bits `rand_a`,
 * variant 0b10, 62 bits `rand_b`.
 */
export function uuidv7(
  timestampMs: number,
  random: (bytes: Uint8Array) => void,
): string {
  if (!Number.isInteger(timestampMs) || timestampMs < 0) {
    throw new Error(`uuidv7 needs a non-negative integer timestamp`)
  }
  if (timestampMs > 0xffffffffffff) {
    throw new Error('uuidv7 timestamp does not fit in 48 bits')
  }

  const bytes = new Uint8Array(16)
  let remaining = timestampMs
  for (let index = 5; index >= 0; index -= 1) {
    bytes[index] = remaining % 256
    remaining = Math.floor(remaining / 256)
  }
  random(bytes.subarray(6))

  bytes[6] = (bytes[6]! & 0x0f) | 0x70
  bytes[8] = (bytes[8]! & 0x3f) | 0x80

  let hex = ''
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(
    16,
    20,
  )}-${hex.slice(20)}`
}
