import { describe, expect, it } from 'vitest'
import {
  __testEncodeDataCodewords,
  __testGfExp,
  __testGfMul,
  __testRsComputeEc,
  __testSpecs,
  encodeQr,
  qrFormatBits,
  qrSvgPath,
  qrVersionBits,
} from '../src/sync/qr'

/**
 * Evaluate a polynomial (highest-degree coefficient first) at x in GF(2^8).
 * A valid Reed-Solomon codeword polynomial MUST evaluate to 0 at every root
 * α^0 .. α^(ecCount - 1).
 */
function evalPolyGf(coeffs: Uint8Array, x: number): number {
  let acc = 0
  for (let i = 0; i < coeffs.length; i += 1) {
    acc = __testGfMul(acc, x) ^ coeffs[i]!
  }
  return acc
}

function assertFinderAt(modules: readonly (readonly boolean[])[], top: number, left: number): void {
  const expected = [
    '1111111',
    '1000001',
    '1011101',
    '1011101',
    '1011101',
    '1000001',
    '1111111',
  ]
  for (let r = 0; r < 7; r += 1) {
    for (let c = 0; c < 7; c += 1) {
      expect(modules[top + r]![left + c], `finder (${top + r},${left + c})`).toBe(
        expected[r]![c] === '1',
      )
    }
  }
}

describe('ISO/IEC 18004 QR code generator (ECC-M, V1–V10)', () => {
  it('matches known ISO BCH format and version info constants', () => {
    // ISO/IEC 18004 Table C.1 — ECC Level M (00) masks 0..7
    expect(qrFormatBits(0)).toBe(0x5412)
    expect(qrFormatBits(1)).toBe(0x5125)
    expect(qrFormatBits(2)).toBe(0x5e7c)
    expect(qrFormatBits(3)).toBe(0x5b4b)
    expect(qrFormatBits(4)).toBe(0x45f9)
    expect(qrFormatBits(5)).toBe(0x40ce)
    expect(qrFormatBits(6)).toBe(0x4f97)
    expect(qrFormatBits(7)).toBe(0x4aa0)

    // ISO/IEC 18004 Table D.1 — Versions 7..10
    expect(qrVersionBits(7)).toBe(0x07c94)
    expect(qrVersionBits(8)).toBe(0x085bc)
    expect(qrVersionBits(9)).toBe(0x09a99)
    expect(qrVersionBits(10)).toBe(0x0a4d3)
  })

  it('produces valid Reed-Solomon codewords divisible by generator roots for every version', () => {
    for (const spec of __testSpecs) {
      const payload = 'a'.repeat(Math.min(spec.maxBytes, 12 + spec.version * 14))
      const data = __testEncodeDataCodewords(new TextEncoder().encode(payload), spec)
      let offset = 0
      const checkBlock = (dataLen: number): void => {
        const block = data.slice(offset, offset + dataLen)
        offset += dataLen
        const ec = __testRsComputeEc(block, spec.ecPerBlock)
        const codeword = new Uint8Array(block.length + ec.length)
        codeword.set(block, 0)
        codeword.set(ec, block.length)
        for (let r = 0; r < spec.ecPerBlock; r += 1) {
          expect(
            evalPolyGf(codeword, __testGfExp[r]!),
            `V${spec.version} root alpha^${r}`,
          ).toBe(0)
        }
      }
      for (let b = 0; b < spec.g1Blocks; b += 1) checkBlock(spec.g1DataCw)
      for (let b = 0; b < spec.g2Blocks; b += 1) checkBlock(spec.g2DataCw)
      expect(offset).toBe(data.length)
    }
  })

  it('encodes typical and long #sync= pairing URLs with valid finder, timing, dark module, alignment, and format info', () => {
    const urls = [
      'hello',
      'https://ppboard.pages.dev/sync#sync=' + 'A'.repeat(43),
      'https://my-very-long-self-hosted-ppboard-instance.example.com/productivity/sync#sync=' + 'B'.repeat(43),
      'https://example.org/a/b/c/d/e/f/sync#sync=' + 'C'.repeat(43) + '-' + 'x'.repeat(60),
    ]

    for (const url of urls) {
      const qr = encodeQr(url)
      const expectedSize = 17 + 4 * qr.version
      expect(qr.size).toBe(expectedSize)
      expect(qr.modules.length).toBe(expectedSize)
      expect(qr.mask).toBeGreaterThanOrEqual(0)
      expect(qr.mask).toBeLessThanOrEqual(7)

      // Finder patterns
      assertFinderAt(qr.modules, 0, 0)
      assertFinderAt(qr.modules, 0, qr.size - 7)
      assertFinderAt(qr.modules, qr.size - 7, 0)

      // Timing patterns
      for (let i = 8; i < qr.size - 8; i += 1) {
        expect(qr.modules[6]![i]).toBe(i % 2 === 0)
        expect(qr.modules[i]![6]).toBe(i % 2 === 0)
      }

      // Dark module at (4*V + 9, 8)
      expect(qr.modules[4 * qr.version + 9]![8]).toBe(true)

      // Alignment pattern centers for V2+
      if (qr.version >= 2) {
        const spec = __testSpecs[qr.version - 1]!
        const last = spec.alignment[spec.alignment.length - 1]!
        expect(qr.modules[last]![last]).toBe(true)
        expect(qr.modules[last - 2]![last - 2]).toBe(true)
        expect(qr.modules[last - 1]![last - 1]).toBe(false)
      }

      // Format info (top-left row 8 copy)
      const format = qrFormatBits(qr.mask)
      const bitAt = (idx: number) => ((format >> idx) & 1) === 1
      for (let i = 0; i <= 5; i += 1) {
        expect(qr.modules[8]![i]).toBe(bitAt(14 - i))
      }
      expect(qr.modules[8]![7]).toBe(bitAt(8))
      expect(qr.modules[8]![8]).toBe(bitAt(7))

      // Non-empty valid SVG path
      const path = qrSvgPath(qr, 4)
      expect(path.startsWith('M')).toBe(true)
      expect(path).toContain('z')
    }
  })

  it('rejects empty and oversized payloads cleanly', () => {
    expect(() => encodeQr('')).toThrow(/non-empty/)
    expect(() => encodeQr('x'.repeat(214))).toThrow(/too long/)
  })
})
