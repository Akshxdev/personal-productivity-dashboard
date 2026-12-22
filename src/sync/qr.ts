/**
 * Minimal pure-TypeScript ISO/IEC 18004 Byte-mode QR code generator
 * (Versions 1–10, Error Correction Level M — up to 213 UTF-8 bytes).
 *
 * Lives strictly inside the standalone `/sync` route bundle so the Dashboard
 * IIFE entry (`dashboard-*.js`) pays 0 bytes. Zero runtime dependencies.
 * Renders crisp inline SVG using `src/ui/tokens.css` variables only (zero hex
 * literals) with dark modules on a light quiet-zone background (~14.4:1
 * contrast) for reliable mobile camera scanning.
 */

export interface QrMatrix {
  readonly version: number
  readonly size: number
  readonly mask: number
  readonly modules: readonly (readonly boolean[])[]
}

interface EccBlockSpec {
  readonly version: number
  readonly ecPerBlock: number
  readonly g1Blocks: number
  readonly g1DataCw: number
  readonly g2Blocks: number
  readonly g2DataCw: number
  readonly maxBytes: number
  readonly alignment: readonly number[]
}

// ISO/IEC 18004 Table 9 (ECC Level M) & Table E.1 (alignment centers).
const ECC_M_SPECS: readonly EccBlockSpec[] = [
  { version: 1, ecPerBlock: 10, g1Blocks: 1, g1DataCw: 16, g2Blocks: 0, g2DataCw: 0, maxBytes: 14, alignment: [] },
  { version: 2, ecPerBlock: 16, g1Blocks: 1, g1DataCw: 28, g2Blocks: 0, g2DataCw: 0, maxBytes: 26, alignment: [6, 18] },
  { version: 3, ecPerBlock: 26, g1Blocks: 1, g1DataCw: 44, g2Blocks: 0, g2DataCw: 0, maxBytes: 42, alignment: [6, 22] },
  { version: 4, ecPerBlock: 18, g1Blocks: 2, g1DataCw: 32, g2Blocks: 0, g2DataCw: 0, maxBytes: 62, alignment: [6, 26] },
  { version: 5, ecPerBlock: 24, g1Blocks: 2, g1DataCw: 43, g2Blocks: 0, g2DataCw: 0, maxBytes: 84, alignment: [6, 30] },
  { version: 6, ecPerBlock: 16, g1Blocks: 4, g1DataCw: 27, g2Blocks: 0, g2DataCw: 0, maxBytes: 106, alignment: [6, 34] },
  { version: 7, ecPerBlock: 18, g1Blocks: 4, g1DataCw: 31, g2Blocks: 0, g2DataCw: 0, maxBytes: 122, alignment: [6, 22, 38] },
  { version: 8, ecPerBlock: 22, g1Blocks: 2, g1DataCw: 38, g2Blocks: 2, g2DataCw: 39, maxBytes: 152, alignment: [6, 24, 42] },
  { version: 9, ecPerBlock: 22, g1Blocks: 3, g1DataCw: 36, g2Blocks: 2, g2DataCw: 37, maxBytes: 180, alignment: [6, 26, 46] },
  { version: 10, ecPerBlock: 26, g1Blocks: 4, g1DataCw: 43, g2Blocks: 1, g2DataCw: 44, maxBytes: 213, alignment: [6, 28, 50] },
]

// GF(2^8) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d).
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255]!
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1])
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1)
    const root = GF_EXP[i]!
    for (let j = 0; j < poly.length; j += 1) {
      next[j] = next[j]! ^ poly[j]!
      next[j + 1] = next[j + 1]! ^ gfMul(poly[j]!, root)
    }
    poly = next
  }
  return poly
}

function rsComputeEc(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount)
  const buf = new Uint8Array(data.length + ecCount)
  buf.set(data, 0)
  for (let i = 0; i < data.length; i += 1) {
    const lead = buf[i]!
    if (lead === 0) continue
    for (let j = 1; j < gen.length; j += 1) {
      buf[i + j] = buf[i + j]! ^ gfMul(gen[j]!, lead)
    }
  }
  return buf.slice(data.length)
}

function bchRemainder(value: number, divisor: number, dataBits: number, totalBits: number): number {
  const shift = totalBits - dataBits
  let rem = value << shift
  const topBit = 1 << shift
  for (let bit = totalBits - 1; bit >= shift; bit -= 1) {
    if (rem & (1 << bit)) {
      rem ^= divisor << (bit - shift)
    }
  }
  void topBit
  return (value << shift) | rem
}

/** ISO/IEC 18004 format information bits for ECC Level M (`00`) and mask 0..7. */
export function qrFormatBits(mask: number): number {
  const data = (0b00 << 3) | (mask & 0b111)
  return bchRemainder(data, 0x537, 5, 15) ^ 0x5412
}

/** ISO/IEC 18004 version information bits for Versions 7..40. */
export function qrVersionBits(version: number): number {
  return bchRemainder(version, 0x1f25, 6, 18)
}

function selectSpec(byteLength: number): EccBlockSpec {
  for (const spec of ECC_M_SPECS) {
    if (byteLength <= spec.maxBytes) return spec
  }
  throw new Error(
    `QR payload too long (${byteLength} bytes; maximum supported is ${ECC_M_SPECS[ECC_M_SPECS.length - 1]!.maxBytes} bytes).`,
  )
}

function encodeDataCodewords(bytes: Uint8Array, spec: EccBlockSpec): Uint8Array {
  const totalDataCw = spec.g1Blocks * spec.g1DataCw + spec.g2Blocks * spec.g2DataCw
  const bits: number[] = []
  const pushBits = (val: number, len: number): void => {
    for (let i = len - 1; i >= 0; i -= 1) bits.push((val >> i) & 1)
  }

  // Mode indicator: Byte mode = 0100.
  pushBits(0b0100, 4)
  // Character count indicator: 8 bits for V1–V9, 16 bits for V10.
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16)
  for (let i = 0; i < bytes.length; i += 1) {
    pushBits(bytes[i]!, 8)
  }

  // Terminator (up to 4 zero bits) and byte alignment padding.
  const maxBits = totalDataCw * 8
  const terminatorLen = Math.min(4, maxBits - bits.length)
  for (let i = 0; i < terminatorLen; i += 1) bits.push(0)
  while (bits.length % 8 !== 0) bits.push(0)

  const codewords = new Uint8Array(totalDataCw)
  const writtenBytes = bits.length / 8
  for (let i = 0; i < writtenBytes; i += 1) {
    let byte = 0
    for (let b = 0; b < 8; b += 1) byte = (byte << 1) | bits[i * 8 + b]!
    codewords[i] = byte
  }

  // Pad codewords alternate 0xec, 0x11.
  let padToggle = true
  for (let i = writtenBytes; i < totalDataCw; i += 1) {
    codewords[i] = padToggle ? 0xec : 0x11
    padToggle = !padToggle
  }
  return codewords
}

function buildInterleavedCodewords(data: Uint8Array, spec: EccBlockSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = []
  const ecBlocks: Uint8Array[] = []
  let offset = 0

  for (let b = 0; b < spec.g1Blocks; b += 1) {
    const block = data.slice(offset, offset + spec.g1DataCw)
    offset += spec.g1DataCw
    dataBlocks.push(block)
    ecBlocks.push(rsComputeEc(block, spec.ecPerBlock))
  }
  for (let b = 0; b < spec.g2Blocks; b += 1) {
    const block = data.slice(offset, offset + spec.g2DataCw)
    offset += spec.g2DataCw
    dataBlocks.push(block)
    ecBlocks.push(rsComputeEc(block, spec.ecPerBlock))
  }

  const totalOut =
    dataBlocks.reduce((s, b) => s + b.length, 0) +
    ecBlocks.reduce((s, b) => s + b.length, 0)
  const out = new Uint8Array(totalOut)
  let outIdx = 0

  const maxDataLen = Math.max(spec.g1DataCw, spec.g2DataCw)
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) out[outIdx++] = block[i]!
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const block of ecBlocks) {
      out[outIdx++] = block[i]!
    }
  }
  return out
}

function createGrid<T>(size: number, fill: T): T[][] {
  return Array.from({ length: size }, () => Array.from({ length: size }, () => fill))
}

function placeFinder(
  modules: boolean[][],
  isFunction: boolean[][],
  top: number,
  left: number,
): void {
  const size = modules.length
  for (let dr = -1; dr <= 7; dr += 1) {
    for (let dc = -1; dc <= 7; dc += 1) {
      const r = top + dr
      const c = left + dc
      if (r < 0 || r >= size || c < 0 || c >= size) continue
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
      const dark =
        inOuter &&
        (dr === 0 ||
          dr === 6 ||
          dc === 0 ||
          dc === 6 ||
          (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4))
      modules[r]![c] = dark
      isFunction[r]![c] = true
    }
  }
}

function placeAlignment(
  modules: boolean[][],
  isFunction: boolean[][],
  centerR: number,
  centerC: number,
): void {
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      const r = centerR + dr
      const c = centerC + dc
      const dark =
        Math.max(Math.abs(dr), Math.abs(dc)) === 2 || (dr === 0 && dc === 0)
      modules[r]![c] = dark
      isFunction[r]![c] = true
    }
  }
}

function writeFormatInfo(modules: boolean[][], mask: number): void {
  const size = modules.length
  const bits = qrFormatBits(mask)
  const bitAt = (i: number): boolean => ((bits >> i) & 1) === 1

  // Top-left copy around finder.
  for (let i = 0; i <= 5; i += 1) modules[8]![i] = bitAt(14 - i)
  modules[8]![7] = bitAt(8)
  modules[8]![8] = bitAt(7)
  modules[7]![8] = bitAt(6)
  for (let i = 0; i <= 5; i += 1) modules[5 - i]![8] = bitAt(5 - i)

  // Bottom-left and top-right split copy.
  for (let i = 0; i <= 6; i += 1) modules[size - 1 - i]![8] = bitAt(14 - i)
  for (let i = 0; i <= 7; i += 1) modules[8]![size - 8 + i] = bitAt(7 - i)
}

function writeVersionInfo(modules: boolean[][], version: number): void {
  if (version < 7) return
  const size = modules.length
  const bits = qrVersionBits(version)
  for (let i = 0; i < 18; i += 1) {
    const dark = ((bits >> i) & 1) === 1
    const r = Math.floor(i / 3)
    const c = size - 11 + (i % 3)
    modules[r]![c] = dark
    modules[c]![r] = dark
  }
}

function maskPredicate(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0
    case 1:
      return r % 2 === 0
    case 2:
      return c % 3 === 0
    case 3:
      return (r + c) % 3 === 0
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0
    default:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
  }
}

function penaltyScore(modules: boolean[][]): number {
  const size = modules.length
  let score = 0

  // Rule N1: runs of 5+ same-color modules in rows and columns.
  for (let r = 0; r < size; r += 1) {
    let run = 1
    for (let c = 1; c < size; c += 1) {
      if (modules[r]![c] === modules[r]![c - 1]) {
        run += 1
        if (run === 5) score += 3
        else if (run > 5) score += 1
      } else {
        run = 1
      }
    }
  }
  for (let c = 0; c < size; c += 1) {
    let run = 1
    for (let r = 1; r < size; r += 1) {
      if (modules[r]![c] === modules[r - 1]![c]) {
        run += 1
        if (run === 5) score += 3
        else if (run > 5) score += 1
      } else {
        run = 1
      }
    }
  }

  // Rule N2: 2x2 blocks of same color.
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = modules[r]![c]
      if (
        v === modules[r]![c + 1] &&
        v === modules[r + 1]![c] &&
        v === modules[r + 1]![c + 1]
      ) {
        score += 3
      }
    }
  }

  // Rule N3: finder-like 1:1:3:1:1 patterns flanked by 4 light modules.
  const isPattern = (line: readonly boolean[], start: number): boolean => {
    const a =
      line[start] === true &&
      line[start + 1] === false &&
      line[start + 2] === true &&
      line[start + 3] === true &&
      line[start + 4] === true &&
      line[start + 5] === false &&
      line[start + 6] === true &&
      line[start + 7] === false &&
      line[start + 8] === false &&
      line[start + 9] === false &&
      line[start + 10] === false
    const b =
      line[start] === false &&
      line[start + 1] === false &&
      line[start + 2] === false &&
      line[start + 3] === false &&
      line[start + 4] === true &&
      line[start + 5] === false &&
      line[start + 6] === true &&
      line[start + 7] === true &&
      line[start + 8] === true &&
      line[start + 9] === false &&
      line[start + 10] === true
    return a || b
  }
  const colBuf: boolean[] = new Array(size)
  for (let i = 0; i < size; i += 1) {
    const row = modules[i]!
    for (let j = 0; j < size; j += 1) colBuf[j] = modules[j]![i]!
    for (let start = 0; start <= size - 11; start += 1) {
      if (isPattern(row, start)) score += 40
      if (isPattern(colBuf, start)) score += 40
    }
  }

  // Rule N4: balance of dark vs light modules.
  let darkCount = 0
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r]![c]) darkCount += 1
    }
  }
  const total = size * size
  const k = Math.floor(Math.abs(darkCount * 20 - total * 10) / total)
  score += k * 10

  return score
}

/**
 * Encode a UTF-8 string into an ISO/IEC 18004 QR matrix (ECC Level M, V1–V10).
 */
export function encodeQr(text: string): QrMatrix {
  if (typeof text !== 'string' || text.length === 0) {
    throw new Error('QR payload must be a non-empty string')
  }
  const bytes = new TextEncoder().encode(text)
  const spec = selectSpec(bytes.length)
  const size = 17 + 4 * spec.version
  const modules = createGrid(size, false)
  const isFunction = createGrid(size, false)

  // Finder patterns and separators.
  placeFinder(modules, isFunction, 0, 0)
  placeFinder(modules, isFunction, 0, size - 7)
  placeFinder(modules, isFunction, size - 7, 0)

  // Timing patterns.
  for (let i = 8; i < size - 8; i += 1) {
    const dark = i % 2 === 0
    modules[6]![i] = dark
    isFunction[6]![i] = true
    modules[i]![6] = dark
    isFunction[i]![6] = true
  }

  // Alignment patterns (skip corners occupied by finders).
  for (const r of spec.alignment) {
    for (const c of spec.alignment) {
      if (isFunction[r]![c]) continue
      placeAlignment(modules, isFunction, r, c)
    }
  }

  // Dark module and reserved format-info modules.
  modules[4 * spec.version + 9]![8] = true
  isFunction[4 * spec.version + 9]![8] = true

  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      isFunction[8]![i] = true
      isFunction[i]![8] = true
    }
  }
  for (let i = size - 8; i < size; i += 1) {
    isFunction[8]![i] = true
  }
  for (let i = size - 7; i < size; i += 1) {
    isFunction[i]![8] = true
  }

  // Reserve version info areas (V7+).
  if (spec.version >= 7) {
    for (let i = 0; i < 6; i += 1) {
      for (let j = size - 11; j < size - 8; j += 1) {
        isFunction[i]![j] = true
        isFunction[j]![i] = true
      }
    }
    writeVersionInfo(modules, spec.version)
  }

  // Data + interleaved RS error-correction placement (zigzag bottom-up).
  const dataCw = encodeDataCodewords(bytes, spec)
  const finalCw = buildInterleavedCodewords(dataCw, spec)
  let bitIndex = 0
  const totalBits = finalCw.length * 8

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    const upward = ((right + 1) & 2) === 0
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step
      for (let j = 0; j < 2; j += 1) {
        const c = right - j
        if (isFunction[r]![c]) continue
        let dark = false
        if (bitIndex < totalBits) {
          dark = ((finalCw[bitIndex >> 3]! >> (7 - (bitIndex & 7))) & 1) === 1
          bitIndex += 1
        }
        modules[r]![c] = dark
      }
    }
  }

  // Choose the lowest-penalty mask among 0..7.
  let bestMask = 0
  let bestScore = Infinity
  let bestModules: boolean[][] = modules

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = modules.map((row, r) =>
      row.map((val, c) => (isFunction[r]![c] ? val : val !== maskPredicate(mask, r, c))),
    )
    writeFormatInfo(candidate, mask)
    const score = penaltyScore(candidate)
    if (score < bestScore) {
      bestScore = score
      bestMask = mask
      bestModules = candidate
    }
  }

  return {
    version: spec.version,
    size,
    mask: bestMask,
    modules: bestModules,
  }
}

/** Build a compact SVG `<path>` string (`M x y h run v1 h -run z`) for all dark modules. */
export function qrSvgPath(matrix: QrMatrix, quietZone: number = 4): string {
  const parts: string[] = []
  for (let r = 0; r < matrix.size; r += 1) {
    const row = matrix.modules[r]!
    let c = 0
    while (c < matrix.size) {
      if (!row[c]) {
        c += 1
        continue
      }
      const start = c
      while (c < matrix.size && row[c]) c += 1
      const len = c - start
      parts.push(`M${start + quietZone} ${r + quietZone}h${len}v1h-${len}z`)
    }
  }
  return parts.join('')
}

/** Expose internal RS encoder strictly for mathematical verification tests. */
export const __testRsComputeEc = rsComputeEc
export const __testGfMul = gfMul
export const __testGfExp = GF_EXP
export const __testEncodeDataCodewords = encodeDataCodewords
export const __testSpecs = ECC_M_SPECS
