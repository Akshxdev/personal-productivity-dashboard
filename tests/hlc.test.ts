import { describe, expect, it } from 'vitest'
import {
  HLC_COUNTER_MAX,
  compareEventOrder,
  compareHlc,
  createHlc,
  eventOrderKey,
  formatHlc,
  isValidHlc,
  parseHlc,
  receiveHlc,
  tickHlc,
} from '../core/hlc'

describe('HLC (Hybrid Logical Clock)', () => {
  const T0 = Date.parse('2026-12-22T09:00:00.000Z')
  const T1 = Date.parse('2026-12-22T09:00:05.000Z')
  const T_SKEW_AHEAD = Date.parse('2026-12-22T09:05:00.000Z')

  it('creates, validates, formats and round-trips canonical HLC timestamps', () => {
    const hlc = createHlc('dev-a', T0, 7)
    expect(isValidHlc(hlc)).toBe(true)
    expect(hlc).toEqual({ physicalMs: T0, counter: 7, nodeId: 'dev-a' })

    const encoded = formatHlc(hlc)
    expect(encoded).toBe('2026-12-22T09:00:00.000Z-000007-dev-a')
    expect(parseHlc(encoded)).toEqual(hlc)

    expect(parseHlc('2026-12-22T09:00:00.000Z')).toBeNull()
    expect(parseHlc('not-an-hlc')).toBeNull()
    expect(parseHlc('2026-12-22T09:00:00.000Z-000001-')).toBeNull()
    expect(isValidHlc({ physicalMs: -1, counter: 0, nodeId: 'a' })).toBe(false)
    expect(isValidHlc({ physicalMs: T0, counter: HLC_COUNTER_MAX + 1, nodeId: 'a' })).toBe(false)
    expect(isValidHlc({ physicalMs: T0, counter: 0, nodeId: 'bad id' })).toBe(false)
  })

  it('ticks forward monotonically even when the wall clock stands still or moves backward', () => {
    let clock = createHlc('dev-a', T0, 0)
    clock = tickHlc(clock, T0)
    expect(clock).toEqual({ physicalMs: T0, counter: 1, nodeId: 'dev-a' })

    // Wall clock jumped backwards by 5 seconds
    clock = tickHlc(clock, T0 - 5000)
    expect(clock).toEqual({ physicalMs: T0, counter: 2, nodeId: 'dev-a' })

    // Wall clock advances past physicalMs -> counter resets to 0
    clock = tickHlc(clock, T1)
    expect(clock).toEqual({ physicalMs: T1, counter: 0, nodeId: 'dev-a' })
  })

  it('advances past a remote event even under clock skew so causal replies win', () => {
    const localSlow = createHlc('dev-b', T0, 2)
    const remoteFast = createHlc('dev-a', T_SKEW_AHEAD, 4)

    // Receiving remote event whose clock is 5 minutes ahead pulls local HLC forward
    const afterReceive = receiveHlc(localSlow, remoteFast, T0)
    expect(afterReceive).toEqual({
      physicalMs: T_SKEW_AHEAD,
      counter: 5,
      nodeId: 'dev-b',
    })
    expect(compareHlc(afterReceive, remoteFast)).toBeGreaterThan(0)

    // Next local write on the slow device still sorts strictly after remoteFast
    const nextWrite = tickHlc(afterReceive, T0 + 1000)
    expect(nextWrite).toEqual({
      physicalMs: T_SKEW_AHEAD,
      counter: 6,
      nodeId: 'dev-b',
    })
    expect(compareHlc(nextWrite, remoteFast)).toBeGreaterThan(0)
  })

  it('handles equal physicalMs across local, remote and wall clock', () => {
    const local = createHlc('dev-a', T0, 5)
    const remote = createHlc('dev-b', T0, 9)
    expect(receiveHlc(local, remote, T0)).toEqual({
      physicalMs: T0,
      counter: 10,
      nodeId: 'dev-a',
    })

    const behindRemote = createHlc('dev-b', T0 - 1000, 99)
    expect(receiveHlc(local, behindRemote, T0)).toEqual({
      physicalMs: T0,
      counter: 6,
      nodeId: 'dev-a',
    })

    expect(receiveHlc(local, behindRemote, T1)).toEqual({
      physicalMs: T1,
      counter: 0,
      nodeId: 'dev-a',
    })
  })

  it('orders events deterministically by (hlc, id) with legacy (ts, id) fallback', () => {
    const legacyEarly = { id: '01900000-0000-7000-8000-000000000002', ts: '2026-12-22T09:00:00.000Z' }
    const legacyTieA = { id: '01900000-0000-7000-8000-000000000001', ts: '2026-12-22T09:00:00.000Z' }
    const hlcSameMs = {
      id: '01900000-0000-7000-8000-000000000000',
      ts: '2026-12-22T09:00:00.000Z',
      hlc: formatHlc(createHlc('dev-a', T0, 0)),
    }
    const hlcLaterCounter = {
      id: '01900000-0000-7000-8000-000000000099',
      ts: '2026-12-22T08:59:59.000Z',
      hlc: formatHlc(createHlc('dev-b', T0, 1)),
    }
    const legacyLaterMs = {
      id: '01900000-0000-7000-8000-000000000000',
      ts: '2026-12-22T09:00:01.000Z',
    }

    expect(eventOrderKey(legacyEarly)).toBe('2026-12-22T09:00:00.000Z')
    expect(eventOrderKey(hlcSameMs)).toBe('2026-12-22T09:00:00.000Z-000000-dev-a')

    const items = [legacyLaterMs, hlcLaterCounter, legacyEarly, hlcSameMs, legacyTieA]
    const sorted = [...items].sort(compareEventOrder)
    expect(sorted).toEqual([
      legacyTieA,
      legacyEarly,
      hlcSameMs,
      hlcLaterCounter,
      legacyLaterMs,
    ])
  })
})
