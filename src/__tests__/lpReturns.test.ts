import { describe, it, expect } from 'vitest'
import { estimatedLpReturns, type LpReturnInputs } from '../pricing/lpReturns'

// Numerics are strings, as the database returns them.
const base = {
  spot_price: '0.1',
  window_start_price: '0.1',
  reserve_b: '5000',
  window_counter_volume: '2000',
  fee_bp: 30,
}
const run = (over: Record<string, unknown> = {}) =>
  estimatedLpReturns({ ...base, ...over } as LpReturnInputs)

describe('estimatedLpReturns', () => {
  it('computes the fee return from string inputs', () => {
    const r = run()
    expect(r.feeAprPct).toBeCloseTo(21.9, 6)
    expect(r.impermanentLossPct).toBe(0)
    expect(r.netReturn24hPct).toBeCloseTo(0.06, 6)
    expect(run({ fee_bp: '30' }).feeAprPct).toBeCloseTo(21.9, 6)
  })

  it('adds the same loss for a doubled and a halved price', () => {
    expect(run({ spot_price: '0.2' }).netReturn24hPct).toBeCloseTo(0.06 - 5.719096, 5)
    expect(run({ spot_price: '0.05' }).netReturn24hPct).toBeCloseTo(0.06 - 5.719096, 5)
  })

  it('keeps a real fee of 0 as a real 0', () => {
    expect(run({ fee_bp: 0 })).toMatchObject({ feeAprPct: 0, netReturn24hPct: 0 })
  })

  it('treats a missing or impossible fee as unknown', () => {
    for (const fee of [null, undefined, '', 'abc', -5, 10_001, NaN, Infinity]) {
      expect(run({ fee_bp: fee }), `fee_bp=${String(fee)}`).toMatchObject({
        feeAprPct: null, impermanentLossPct: 0, netReturn24hPct: null,
      })
    }
    expect(run({ fee_bp: 10_000 }).feeAprPct).toBeCloseTo(7300, 6)
  })

  it('is unknown when the reserve or the volume is missing, or the reserve is zero', () => {
    for (const over of [{ reserve_b: null }, { reserve_b: '0' }, { window_counter_volume: null }]) {
      expect(run(over)).toMatchObject({ feeAprPct: null, impermanentLossPct: 0, netReturn24hPct: null })
    }
  })

  it('keeps the fee return but not the net return when a price is missing', () => {
    for (const over of [{ spot_price: null }, { window_start_price: null }]) {
      const r = run(over)
      expect(r.feeAprPct).toBeCloseTo(21.9, 6)
      expect(r.impermanentLossPct).toBeNull()
      expect(r.netReturn24hPct).toBeNull()
    }
  })
})
