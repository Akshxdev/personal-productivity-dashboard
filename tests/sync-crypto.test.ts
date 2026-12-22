import { describe, expect, it } from 'vitest'
import {
  buildChunkAad,
  buildPairingLink,
  checkRollback,
  advanceWatermark,
  compressDeflateRaw,
  decompressDeflateRaw,
  decodeRecoveryPhrase,
  decryptChunk,
  deriveChunkIv,
  deriveSyncKeys,
  encodeRecoveryPhrase,
  encryptChunk,
  fromBase64Url,
  generateDeviceId,
  generateMasterSecret,
  parsePairingFragment,
  resolveRelayBaseUrl,
  sha256Hex,
  toBase64Url,
  SyncCryptoError,
} from '../engine/sync/crypto'

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/\s+/g, '')
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

function flipByte(base64url: string, index = 0): string {
  const bytes = fromBase64Url(base64url).slice()
  bytes[index] = (bytes[index] ?? 0) ^ 0x01
  return toBase64Url(bytes)
}

describe('sync crypto: key generation and HKDF domain separation', () => {
  it('generates distinct 256-bit master secrets and fresh deviceIds', () => {
    const a = generateMasterSecret()
    const b = generateMasterSecret()
    expect(a.byteLength).toBe(32)
    expect(b.byteLength).toBe(32)
    expect(toBase64Url(a)).not.toBe(toBase64Url(b))

    const d1 = generateDeviceId()
    const d2 = generateDeviceId()
    expect(d1).toMatch(/^[0-9a-f]{32}$/)
    expect(d2).toMatch(/^[0-9a-f]{32}$/)
    expect(d1).not.toBe(d2)
  })

  it('derives distinct non-extractable encKey, opaque mailboxId, and authToken via HKDF-SHA256', async () => {
    const secret = hexToBytes('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f')
    const keys = await deriveSyncKeys(secret)

    expect(keys.encKey.type).toBe('secret')
    expect(keys.encKey.algorithm).toMatchObject({ name: 'AES-GCM', length: 256 })
    expect(keys.encKey.extractable).toBe(false)
    await expect(crypto.subtle.exportKey('raw', keys.encKey)).rejects.toThrow()

    expect(keys.mailboxId).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(keys.authToken).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(keys.mailboxId).not.toBe(keys.authToken)
    expect(keys.mailboxId).not.toBe(toBase64Url(secret))
    expect(keys.authToken).not.toBe(toBase64Url(secret))
    expect(keys.authTokenHash).toBe(await sha256Hex(keys.authToken))
    expect(keys.authTokenHash).toMatch(/^[0-9a-f]{64}$/)
    expect(keys.authTokenHash).not.toBe(keys.authToken)

    // Deterministic for identical masterSecret
    const again = await deriveSyncKeys(secret)
    expect(again.mailboxId).toBe(keys.mailboxId)
    expect(again.authToken).toBe(keys.authToken)
    expect(again.authTokenHash).toBe(keys.authTokenHash)

    // Independent for a different masterSecret (single bit flipped)
    const flipped = secret.slice()
    flipped[31] = (flipped[31] ?? 0) ^ 1
    const other = await deriveSyncKeys(flipped)
    expect(other.mailboxId).not.toBe(keys.mailboxId)
    expect(other.authToken).not.toBe(keys.authToken)
  })

  it('rejects master secrets that are not 32 bytes', async () => {
    await expect(deriveSyncKeys(new Uint8Array(16))).rejects.toThrow(SyncCryptoError)
    await expect(deriveSyncKeys(new Uint8Array(33))).rejects.toThrow(SyncCryptoError)
  })
})

describe('sync crypto: deflate-raw + AES-256-GCM chunk envelope', () => {
  it('compresses and decompresses deflate-raw and rejects oversized decompression', async () => {
    const sample = new TextEncoder().encode('hello world '.repeat(500))
    const compressed = await compressDeflateRaw(sample)
    expect(compressed.byteLength).toBeLessThan(sample.byteLength / 5)
    const restored = await decompressDeflateRaw(compressed)
    expect(new TextDecoder().decode(restored)).toBe(new TextDecoder().decode(sample))

    await expect(decompressDeflateRaw(compressed, { maxBytes: 100 })).rejects.toThrow(
      SyncCryptoError,
    )
  })

  it('derives deterministic unique 96-bit IVs across chunks and across fresh deviceIds', async () => {
    const d1 = generateDeviceId()
    const d2 = generateDeviceId()
    const iv1a = await deriveChunkIv(d1, 1)
    const iv1b = await deriveChunkIv(d1, 1)
    const iv2 = await deriveChunkIv(d1, 2)
    const ivOtherDevice = await deriveChunkIv(d2, 1)

    expect(iv1a.byteLength).toBe(12)
    expect(toBase64Url(iv1a)).toBe(toBase64Url(iv1b))
    expect(toBase64Url(iv1a)).not.toBe(toBase64Url(iv2))
    expect(toBase64Url(iv1a)).not.toBe(toBase64Url(ivOtherDevice))

    // Verify exact byte layout: SHA-256(deviceId)[0..4] || uint64be(chunkSeq)
    const digest = new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(d1)),
    )
    expect([...iv1a.slice(0, 4)]).toEqual([...digest.slice(0, 4)])
    const view = new DataView(iv1a.buffer, iv1a.byteOffset, iv1a.byteLength)
    expect(view.getBigUint64(4, false)).toBe(1n)

    await expect(deriveChunkIv(d1, 0)).rejects.toThrow(SyncCryptoError)
    await expect(deriveChunkIv(d1, -1)).rejects.toThrow(SyncCryptoError)
    await expect(deriveChunkIv(d1, 1.5)).rejects.toThrow(SyncCryptoError)
  })

  it('builds collision-free length-prefixed AAD bytes', () => {
    const a = buildChunkAad({ mailboxId: 'ab', deviceId: 'c', chunkSeq: 1 })
    const b = buildChunkAad({ mailboxId: 'a', deviceId: 'bc', chunkSeq: 1 })
    expect(toBase64Url(a)).not.toBe(toBase64Url(b))
  })

  it('round-trips encrypted chunk with zero plaintext leakage on wire', async () => {
    const keys = await deriveSyncKeys(generateMasterSecret())
    const deviceId = generateDeviceId()
    const secretText = 'Top-secret strategy note: finish launch deck at 14:00'
    const plaintext = new TextEncoder().encode(
      JSON.stringify([{ id: '01950000-0000-7000-8000-000000000001', text: secretText }]),
    )

    const envelope = await encryptChunk({
      encKey: keys.encKey,
      mailboxId: keys.mailboxId,
      deviceId,
      chunkSeq: 1,
      plaintext,
    })

    const wire = JSON.stringify(envelope)
    expect(wire).not.toContain(secretText)
    expect(wire).not.toContain('strategy')
    expect(wire).not.toContain(keys.authToken)
    expect(wire).not.toContain(keys.mailboxId)
    expect('plainBytes' in envelope).toBe(false)
    expect(envelope.v).toBe(1)
    expect(envelope.codec).toBe('deflate-raw')
    expect(envelope.deviceId).toBe(deviceId)
    expect(envelope.chunkSeq).toBe(1)

    const decrypted = await decryptChunk({
      encKey: keys.encKey,
      mailboxId: keys.mailboxId,
      envelope,
    })
    expect(new TextDecoder().decode(decrypted)).toBe(new TextDecoder().decode(plaintext))
  })

  it('rejects ciphertext bit flip, IV tampering, AAD mismatch, and wrong key', async () => {
    const keys = await deriveSyncKeys(generateMasterSecret())
    const otherKeys = await deriveSyncKeys(generateMasterSecret())
    const deviceId = generateDeviceId()
    const plaintext = new TextEncoder().encode('confidential event payload')
    const envelope = await encryptChunk({
      encKey: keys.encKey,
      mailboxId: keys.mailboxId,
      deviceId,
      chunkSeq: 7,
      plaintext,
    })

    // Ciphertext bit flip
    await expect(
      decryptChunk({
        encKey: keys.encKey,
        mailboxId: keys.mailboxId,
        envelope: { ...envelope, ciphertext: flipByte(envelope.ciphertext, 0) },
      }),
    ).rejects.toThrow()

    // Auth tag bit flip (last byte)
    const ctBytes = fromBase64Url(envelope.ciphertext)
    await expect(
      decryptChunk({
        encKey: keys.encKey,
        mailboxId: keys.mailboxId,
        envelope: { ...envelope, ciphertext: flipByte(envelope.ciphertext, ctBytes.byteLength - 1) },
      }),
    ).rejects.toThrow()

    // IV bit flip
    await expect(
      decryptChunk({
        encKey: keys.encKey,
        mailboxId: keys.mailboxId,
        envelope: { ...envelope, iv: flipByte(envelope.iv, 0) },
      }),
    ).rejects.toThrow()

    // AAD mismatch: chunkSeq altered
    await expect(
      decryptChunk({
        encKey: keys.encKey,
        mailboxId: keys.mailboxId,
        envelope: { ...envelope, chunkSeq: 8 },
      }),
    ).rejects.toThrow()

    // AAD mismatch: deviceId altered
    await expect(
      decryptChunk({
        encKey: keys.encKey,
        mailboxId: keys.mailboxId,
        envelope: { ...envelope, deviceId: generateDeviceId() },
      }),
    ).rejects.toThrow()

    // AAD mismatch: mailboxId altered
    await expect(
      decryptChunk({
        encKey: keys.encKey,
        mailboxId: otherKeys.mailboxId,
        envelope,
      }),
    ).rejects.toThrow()

    // Wrong key
    await expect(
      decryptChunk({
        encKey: otherKeys.encKey,
        mailboxId: keys.mailboxId,
        envelope,
      }),
    ).rejects.toThrow()
  })
})

describe('sync crypto: 24-word BIP-39 recovery phrase', () => {
  it('matches official BIP-39 256-bit test vectors', async () => {
    // Source: bitcoin/bips/bip-0039/vectors (trezor/python-mnemonic vectors.json)
    const zeroEntropy = new Uint8Array(32)
    const zeroPhrase =
      'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art'
    expect(await encodeRecoveryPhrase(zeroEntropy)).toBe(zeroPhrase)
    expect(toBase64Url(await decodeRecoveryPhrase(zeroPhrase))).toBe(toBase64Url(zeroEntropy))

    const ffEntropy = new Uint8Array(32).fill(0xff)
    const ffPhrase =
      'zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo vote'
    expect(await encodeRecoveryPhrase(ffEntropy)).toBe(ffPhrase)
    expect(toBase64Url(await decodeRecoveryPhrase(ffPhrase))).toBe(toBase64Url(ffEntropy))
  })

  it('round-trips arbitrary secrets and normalizes case/whitespace', async () => {
    const secret = generateMasterSecret()
    const phrase = await encodeRecoveryPhrase(secret)
    const words = phrase.split(' ')
    expect(words).toHaveLength(24)

    const messy = `  ${words.slice(0, 12).join('  ').toUpperCase()}\n\t${words.slice(12).join(' ')}  `
    const decoded = await decodeRecoveryPhrase(messy)
    expect(toBase64Url(decoded)).toBe(toBase64Url(secret))
  })

  it('rejects wrong length, unknown words, and invalid checksum', async () => {
    await expect(encodeRecoveryPhrase(new Uint8Array(16))).rejects.toThrow(SyncCryptoError)

    const valid = await encodeRecoveryPhrase(new Uint8Array(32))
    const words = valid.split(' ')

    // Wrong length (23 and 25 words)
    await expect(decodeRecoveryPhrase(words.slice(0, 23).join(' '))).rejects.toThrow(
      SyncCryptoError,
    )
    await expect(decodeRecoveryPhrase([...words, 'abandon'].join(' '))).rejects.toThrow(
      SyncCryptoError,
    )

    // Unknown word
    const unknown = words.slice()
    unknown[5] = 'notabip39word'
    await expect(decodeRecoveryPhrase(unknown.join(' '))).rejects.toThrow(SyncCryptoError)

    // Valid words, invalid checksum (last word changed from 'art' to 'abandon')
    const badChecksum = words.slice()
    badChecksum[23] = 'abandon'
    await expect(decodeRecoveryPhrase(badChecksum.join(' '))).rejects.toThrow(SyncCryptoError)
  })
})

describe('sync crypto: #sync= pairing link & rollback watermark checks', () => {
  it('builds and parses #sync=<base64url> strictly in the URL fragment', () => {
    const secret = generateMasterSecret()
    const link = buildPairingLink('https://ppboard.pages.dev/dashboard', secret)
    const parsedUrl = new URL(link)
    expect(parsedUrl.search).toBe('')
    expect(parsedUrl.hash).toBe(`#sync=${toBase64Url(secret)}`)

    expect(toBase64Url(parsePairingFragment(parsedUrl.hash))).toBe(toBase64Url(secret))
    expect(toBase64Url(parsePairingFragment(link))).toBe(toBase64Url(secret))
    expect(toBase64Url(parsePairingFragment(`sync=${toBase64Url(secret)}`))).toBe(
      toBase64Url(secret),
    )
  })

  it('rejects malformed, wrong-length, padded, or query-string pairing inputs', () => {
    const shortSecret = toBase64Url(new Uint8Array(16))
    const validSecret = toBase64Url(generateMasterSecret())

    expect(() => parsePairingFragment('')).toThrow(SyncCryptoError)
    expect(() => parsePairingFragment('#other=abc')).toThrow(SyncCryptoError)
    expect(() => parsePairingFragment(`#sync=${shortSecret}`)).toThrow(SyncCryptoError)
    expect(() => parsePairingFragment(`#sync=${validSecret}=`)).toThrow(SyncCryptoError)
    expect(() => parsePairingFragment('#sync=not!valid!base64url')).toThrow(SyncCryptoError)
    // Secret placed in query string instead of fragment must be rejected
    expect(() =>
      parsePairingFragment(`https://ppboard.pages.dev/dashboard?sync=${validSecret}`),
    ).toThrow(SyncCryptoError)
  })

  it('detects server cursor and per-peer chunkSeq regressions and advances monotonically', () => {
    const prev = { serverCursor: 12, peers: { devA: 5, devB: 3 } }

    expect(checkRollback(prev, { serverCursor: 12, peers: { devA: 5, devB: 3 } })).toEqual({
      ok: true,
      reasons: [],
    })
    expect(checkRollback(prev, { serverCursor: 15, peers: { devA: 7, devB: 3 } })).toEqual({
      ok: true,
      reasons: [],
    })

    const cursorDrop = checkRollback(prev, { serverCursor: 9, peers: { devA: 5, devB: 3 } })
    expect(cursorDrop.ok).toBe(false)
    expect(cursorDrop.reasons).toEqual([
      { kind: 'cursor_regression', expected: 12, observed: 9 },
    ])

    const peerDrop = checkRollback(prev, { serverCursor: 15, peers: { devA: 4, devB: 3 } })
    expect(peerDrop.ok).toBe(false)
    expect(peerDrop.reasons).toEqual([
      { kind: 'peer_seq_regression', deviceId: 'devA', expected: 5, observed: 4 },
    ])

    const merged = advanceWatermark(prev, { serverCursor: 9, peers: { devA: 8, devB: 1, devC: 2 } })
    expect(merged).toEqual({ serverCursor: 12, peers: { devA: 8, devB: 3, devC: 2 } })
  })

  it('resolves relay base URL from default or VITE_SYNC_RELAY_URL override', () => {
    expect(resolveRelayBaseUrl('')).toBe('/api/sync')
    expect(resolveRelayBaseUrl(undefined)).toBe('/api/sync')
    expect(resolveRelayBaseUrl('https://relay.example.org/')).toBe('https://relay.example.org')
    expect(resolveRelayBaseUrl('https://relay.example.org/sync///')).toBe(
      'https://relay.example.org/sync',
    )
    expect(resolveRelayBaseUrl('http://127.0.0.1:8787')).toBe('http://127.0.0.1:8787')
    expect(resolveRelayBaseUrl('http://localhost:8787/api/sync')).toBe(
      'http://localhost:8787/api/sync',
    )
    // Reject insecure non-loopback HTTP, query, hash, or embedded credentials
    expect(() => resolveRelayBaseUrl('http://relay.example.org')).toThrow(SyncCryptoError)
    expect(() => resolveRelayBaseUrl('https://user:pass@relay.example.org')).toThrow(
      SyncCryptoError,
    )
    expect(() => resolveRelayBaseUrl('https://relay.example.org?x=1')).toThrow(SyncCryptoError)
    expect(() => resolveRelayBaseUrl('https://relay.example.org#frag')).toThrow(SyncCryptoError)
  })
})
