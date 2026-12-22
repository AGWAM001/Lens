import { describe, it, expect } from 'vitest'
import { impermanentLossPct } from '../pricing/impermanentLoss'

describe('impermanentLossPct', () => {
  it('is exactly 0 when the price did not move', () => {
    expect(impermanentLossPct(0.1, 0.1)).toBe(0)
  })

  it('is the same loss for a doubled and a halved price', () => {
    expect(impermanentLossPct(1, 2)).toBeCloseTo(-5.719096, 5)
    expect(impermanentLossPct(1, 0.5)).toBeCloseTo(-5.719096, 5)
  })

  it('is null when a price is missing, zero, negative or not finite', () => {
    for (const bad of [0, -1, NaN, Infinity]) {
      expect(impermanentLossPct(bad, 1), `start ${bad}`).toBeNull()
      expect(impermanentLossPct(1, bad), `end ${bad}`).toBeNull()
    }
  })
})
