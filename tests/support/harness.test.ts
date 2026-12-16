import { describe, expect, it } from 'vitest'
import { createMemoryLocks, locks } from './harness'

describe('createMemoryLocks: Node 22 fallback for Web Locks', () => {
  it('serializes overlapping requests for one name in FIFO order, even after rejection', async () => {
    const memory = createMemoryLocks()
    const order: string[] = []
    let releaseFirst!: () => void
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })

    const first = memory.request('shared', { mode: 'exclusive' }, async () => {
      order.push('first:start')
      await firstHeld
      order.push('first:end')
      throw new Error('first failed')
    })
    const second = memory.request('shared', { mode: 'exclusive' }, async () => {
      order.push('second:start')
      await Promise.resolve()
      order.push('second:end')
      return 'second-result'
    })
    const third = memory.request('shared', { mode: 'exclusive' }, async () => {
      order.push('third:start')
      order.push('third:end')
      return 'third-result'
    })

    await Promise.resolve()
    await Promise.resolve()
    expect(order).toEqual(['first:start'])

    releaseFirst()
    await expect(first).rejects.toThrow('first failed')
    await expect(second).resolves.toBe('second-result')
    await expect(third).resolves.toBe('third-result')
    expect(order).toEqual([
      'first:start',
      'first:end',
      'second:start',
      'second:end',
      'third:start',
      'third:end',
    ])
  })

  it('does not let one lock name block another', async () => {
    const memory = createMemoryLocks()
    const order: string[] = []
    let releaseA!: () => void
    const aHeld = new Promise<void>((resolve) => {
      releaseA = resolve
    })

    const a = memory.request('a', { mode: 'exclusive' }, async () => {
      order.push('a:start')
      await aHeld
      order.push('a:end')
      return 'a'
    })
    const b = memory.request('b', { mode: 'exclusive' }, async () => {
      order.push('b:start')
      order.push('b:end')
      return 'b'
    })

    await expect(b).resolves.toBe('b')
    expect(order).toEqual(['a:start', 'b:start', 'b:end'])
    releaseA()
    await expect(a).resolves.toBe('a')
    expect(order).toEqual(['a:start', 'b:start', 'b:end', 'a:end'])
  })

  it('falls back cleanly when navigator.locks is unavailable', async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    Object.defineProperty(globalThis, 'navigator', {
      value: {},
      configurable: true,
    })
    try {
      const order: string[] = []
      let release!: () => void
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      const first = locks.request('fallback', { mode: 'exclusive' }, async () => {
        order.push('first:start')
        await held
        order.push('first:end')
      })
      const second = locks.request('fallback', { mode: 'exclusive' }, async () => {
        order.push('second:start')
        order.push('second:end')
      })

      await Promise.resolve()
      await Promise.resolve()
      expect(order).toEqual(['first:start'])

      release()
      await Promise.all([first, second])
      expect(order).toEqual([
        'first:start',
        'first:end',
        'second:start',
        'second:end',
      ])
    } finally {
      if (original) Object.defineProperty(globalThis, 'navigator', original)
      else delete (globalThis as { navigator?: unknown }).navigator
    }
  })
})
