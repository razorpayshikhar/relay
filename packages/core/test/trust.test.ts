import { describe, expect, it } from 'vitest'
import { trustScore } from '../src/trust'

describe('trustScore', () => {
  it('starts at 50 for a fresh agent with no signals', () => {
    expect(trustScore({ merged: 0, reverted: 0, accepted: 0, overrides: 0, handoffs: 0, sessions: 0 })).toBe(50)
  })

  it('rewards a clean merge record', () => {
    const s = trustScore({ merged: 10, reverted: 0, accepted: 5, overrides: 0, handoffs: 0, sessions: 10 })
    expect(s).toBeGreaterThan(50)
  })

  it('penalizes reverts and overrides', () => {
    const s = trustScore({ merged: 10, reverted: 8, accepted: 2, overrides: 8, handoffs: 5, sessions: 10 })
    expect(s).toBeLessThan(50)
  })

  it('clamps to [0, 100]', () => {
    const high = trustScore({ merged: 1000, reverted: 0, accepted: 1000, overrides: 0, handoffs: 0, sessions: 1 })
    const low = trustScore({ merged: 1, reverted: 1000, accepted: 0, overrides: 1000, handoffs: 1000, sessions: 1 })
    expect(high).toBeLessThanOrEqual(100)
    expect(low).toBeGreaterThanOrEqual(0)
  })
})
