import { describe, expect, it } from 'vitest'
import { orderBetween } from '../src/ordering'

describe('orderBetween', () => {
  it('returns a value strictly between a and b', () => {
    const v = orderBetween(1, 2)
    expect(v).toBeGreaterThan(1)
    expect(v).toBeLessThan(2)
  })
  it('handles null lower bound (insert at start)', () => {
    expect(orderBetween(null, 5)).toBeLessThan(5)
  })
  it('handles null upper bound (insert at end)', () => {
    expect(orderBetween(5, null)).toBeGreaterThan(5)
  })
  it('handles both null (first item)', () => {
    expect(orderBetween(null, null)).toBe(0)
  })
  it('throws when a >= b', () => {
    expect(() => orderBetween(3, 2)).toThrow()
  })
  it('never collides across repeated inserts between the same neighbors', () => {
    const mid1 = orderBetween(0, 1)
    const mid2 = orderBetween(0, mid1)
    expect(mid2).toBeGreaterThan(0)
    expect(mid2).toBeLessThan(mid1)
  })
})
