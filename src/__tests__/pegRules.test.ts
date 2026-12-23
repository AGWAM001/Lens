import { describe, it, expect } from 'vitest'
import { DEFAULT_PEG_TOLERANCE_BPS, type PeggedAssetConfig } from '../config'
import type { WatchedPair } from '../types'
import {
  PEGGED_ASSETS,
  computePegStatus,
  findPegMeasuringPair,
  getAssetTarget,
  getNoReferenceReason,
  isQuoteReference,
  matchConfiguredPeg,
} from '../pricing/pegRules'

const CIRCLE = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
const ONDO = 'GAJMPX5NBOG6TQFPQGRABJEEB2YE7RFRLUKJDZAZGAD5GFX4J7TADAZ6'
const OTHER = 'GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2'

const USDC = { code: 'USDC', issuer: CIRCLE }
const USDY = { code: 'USDY', issuer: ONDO }
const XLM = { code: 'XLM', issuer: null }

const peg = (
  asset: { code: string; issuer: string | null },
  target: string,
  targetPrice: number
): PeggedAssetConfig => ({ asset, target, targetPrice })

const pair = (
  assetA: { code: string; issuer: string | null },
  assetB: { code: string; issuer: string | null }
): WatchedPair => ({ assetA, assetB, pairKey: `${assetA.code}/${assetB.code}` })

describe('isQuoteReference', () => {
  it('accepts the target code itself', () => {
    expect(isQuoteReference({ code: 'USD', issuer: null }, 'USD')).toBe(true)
    expect(isQuoteReference({ code: 'usd', issuer: null }, 'USD')).toBe(true)
  })

  it('accepts USDY when it is not configured: the built-in list says it is a dollar asset', () => {
    expect(PEGGED_ASSETS.USDY).toBe('USD')
    expect(isQuoteReference(USDY, 'USD')).toBe(true)
    expect(isQuoteReference(USDY, 'USD', [])).toBe(true)
    // A configured peg for another asset does not change that.
    expect(isQuoteReference(USDY, 'USD', [peg(USDC, 'USD', 1)])).toBe(true)
  })

  it('accepts USDY when it is configured at 1', () => {
    expect(isQuoteReference(USDY, 'USD', [peg(USDY, 'USD', 1)])).toBe(true)
  })

  it('refuses USDY when it is configured at 1.05 (#895)', () => {
    expect(isQuoteReference(USDY, 'USD', [peg(USDY, 'USD', 1.05)])).toBe(false)
  })

  it('refuses a configured price just beside 1, on either side', () => {
    expect(isQuoteReference(USDY, 'USD', [peg(USDY, 'USD', 0.95)])).toBe(false)
    expect(isQuoteReference(USDY, 'USD', [peg(USDY, 'USD', 1.0001)])).toBe(false)
  })

  it('lets the configuration decide the target too, against the built-in list', () => {
    // Configured as a euro asset at 1: no longer a dollar reference, and now a euro one.
    const pegs = [peg(USDY, 'EUR', 1)]
    expect(isQuoteReference(USDY, 'USD', pegs)).toBe(false)
    expect(isQuoteReference(USDY, 'EUR', pegs)).toBe(true)
  })

  it('accepts an asset the built-in list does not know when it is configured at 1', () => {
    const custom = { code: 'ZUSD', issuer: OTHER }
    expect(isQuoteReference(custom, 'USD')).toBe(false)
    expect(isQuoteReference(custom, 'USD', [peg(custom, 'USD', 1)])).toBe(true)
    expect(isQuoteReference(custom, 'USD', [peg(custom, 'USD', 2)])).toBe(false)
  })

  it('uses the built-in list for another issuer of the same code', () => {
    // The configured peg names one issuer; a USDY from another issuer does not
    // match it, so the built-in list decides.
    const otherUsdy = { code: 'USDY', issuer: OTHER }
    expect(isQuoteReference(otherUsdy, 'USD', [peg(USDY, 'USD', 1.05)])).toBe(true)
  })

  it('refuses an asset that is neither the target nor pegged to it', () => {
    expect(isQuoteReference(XLM, 'USD')).toBe(false)
    expect(isQuoteReference({ code: 'EURC', issuer: OTHER }, 'USD')).toBe(false)
    expect(isQuoteReference({ code: 'EURC', issuer: OTHER }, 'EUR')).toBe(true)
  })

  it('compares codes and targets without regard to case', () => {
    expect(isQuoteReference({ code: 'usdc', issuer: CIRCLE }, 'usd')).toBe(true)
    expect(isQuoteReference({ code: 'usdy', issuer: ONDO }, 'usd', [peg(USDY, 'USD', 1.05)])).toBe(false)
  })
})

describe('matchConfiguredPeg and getAssetTarget', () => {
  const pegs = [peg(USDC, 'USD', 1), peg(USDY, 'USD', 1.05)]

  it('finds a configured peg by code and issuer', () => {
    expect(matchConfiguredPeg(USDY, pegs)?.targetPrice).toBe(1.05)
    expect(matchConfiguredPeg({ code: 'usdc', issuer: CIRCLE }, pegs)?.target).toBe('USD')
    expect(matchConfiguredPeg({ code: 'USDY', issuer: OTHER }, pegs)).toBeUndefined()
    expect(matchConfiguredPeg(XLM, pegs)).toBeUndefined()
    expect(matchConfiguredPeg(USDC)).toBeUndefined()
  })

  it('reads the target from the configuration first, then from the built-in list', () => {
    expect(getAssetTarget(USDY, [peg(USDY, 'EUR', 1)])).toBe('EUR')
    expect(getAssetTarget(USDY)).toBe('USD')
    expect(getAssetTarget(XLM)).toBeUndefined()
  })
})

describe('findPegMeasuringPair', () => {
  const usdcPeg = peg(USDC, 'USD', 1)

  it('finds the asset on the A side', () => {
    const p = pair(USDC, { code: 'USDT', issuer: OTHER })
    expect(findPegMeasuringPair(usdcPeg, [p])).toEqual({
      pair: p,
      isAssetA: true,
      quote: p.assetB,
      isReference: true,
    })
  })

  it('finds the asset on the B side', () => {
    const p = pair({ code: 'USDT', issuer: OTHER }, USDC)
    expect(findPegMeasuringPair(usdcPeg, [p])).toEqual({
      pair: p,
      isAssetA: false,
      quote: p.assetA,
      isReference: true,
    })
  })

  it('returns null when no pair holds the asset', () => {
    expect(findPegMeasuringPair(usdcPeg, [])).toBeNull()
    expect(findPegMeasuringPair(usdcPeg, [pair(XLM, { code: 'BTC', issuer: OTHER })])).toBeNull()
    // Same code, another issuer: not this asset.
    expect(findPegMeasuringPair(usdcPeg, [pair({ code: 'USDC', issuer: OTHER }, USDY)])).toBeNull()
  })

  it('prefers a pair whose other side is a reference, wherever it is in the list', () => {
    const notReference = pair(USDC, XLM)
    const reference = pair({ code: 'USDT', issuer: OTHER }, USDC)
    const match = findPegMeasuringPair(usdcPeg, [notReference, reference])
    expect(match?.pair).toBe(reference)
    expect(match?.isReference).toBe(true)
  })

  it('falls back to the first pair, marked as not a reference', () => {
    const first = pair(USDC, XLM)
    const second = pair({ code: 'BTC', issuer: OTHER }, USDC)
    expect(findPegMeasuringPair(usdcPeg, [first, second])).toEqual({
      pair: first,
      isAssetA: true,
      quote: XLM,
      isReference: false,
    })
  })

  it('does not measure USDC against USDY configured at 1.05 (#895)', () => {
    const usdcUsdy = pair(USDC, USDY)
    const pegs = [usdcPeg, peg(USDY, 'USD', 1.05)]

    const match = findPegMeasuringPair(usdcPeg, [usdcUsdy], pegs)
    expect(match?.pair).toBe(usdcUsdy)
    expect(match?.isReference).toBe(false)

    // The same pair is a reference when USDY is configured at 1, or not configured.
    expect(findPegMeasuringPair(usdcPeg, [usdcUsdy], [usdcPeg, peg(USDY, 'USD', 1)])?.isReference).toBe(true)
    expect(findPegMeasuringPair(usdcPeg, [usdcUsdy], [usdcPeg])?.isReference).toBe(true)
  })

  it('passes over USDY at 1.05 for a real reference', () => {
    const usdcUsdy = pair(USDC, USDY)
    const usdcUsdt = pair(USDC, { code: 'USDT', issuer: OTHER })
    const pegs = [usdcPeg, peg(USDY, 'USD', 1.05)]
    expect(findPegMeasuringPair(usdcPeg, [usdcUsdy, usdcUsdt], pegs)?.pair).toBe(usdcUsdt)
  })
})

describe('computePegStatus', () => {
  it('uses the default tolerance of 100 basis points', () => {
    expect(DEFAULT_PEG_TOLERANCE_BPS).toBe(100)
  })

  it('is on peg just inside the tolerance, above and below', () => {
    const above = computePegStatus(1.0099, 1)
    expect(above.status).toBe('on_peg')
    expect(above.deviationBp).toBeCloseTo(99, 6)
    expect(above.reason).toBeNull()

    const below = computePegStatus(0.9901, 1)
    expect(below.status).toBe('on_peg')
    expect(below.deviationBp).toBeCloseTo(-99, 6)
  })

  it('is off peg just outside the tolerance, above and below', () => {
    const above = computePegStatus(1.0101, 1)
    expect(above.status).toBe('off_peg')
    expect(above.deviationBp).toBeCloseTo(101, 6)
    expect(above.reason).toBeNull()

    const below = computePegStatus(0.9899, 1)
    expect(below.status).toBe('off_peg')
    expect(below.deviationBp).toBeCloseTo(-101, 6)
  })

  it('is on peg at the target', () => {
    expect(computePegStatus(1, 1)).toEqual({ deviationBp: 0, status: 'on_peg', reason: null })
  })

  it('measures against a target price that is not 1', () => {
    expect(computePegStatus(1.05, 1.05).status).toBe('on_peg')
    expect(computePegStatus(1.05, 1.05).deviationBp).toBeCloseTo(0, 9)
    // One dollar for an asset meant to be worth 1.05 is about 476 basis points low.
    const low = computePegStatus(1, 1.05)
    expect(low.status).toBe('off_peg')
    expect(low.deviationBp).toBeCloseTo(-476.19, 2)
  })

  it('honours a tolerance given by the caller', () => {
    expect(computePegStatus(1.004, 1, 50).status).toBe('on_peg')
    expect(computePegStatus(1.006, 1, 50).status).toBe('off_peg')
  })

  it.each([[null], [Number.NaN], [Number.POSITIVE_INFINITY]])(
    'reports no data for a missing price (%s)',
    reading => {
      expect(computePegStatus(reading, 1)).toEqual({
        deviationBp: null,
        status: 'no_data',
        reason: 'no price observed for this pair',
      })
    }
  )
})

describe('getNoReferenceReason', () => {
  it('names the quote and the target', () => {
    expect(getNoReferenceReason('USDY', 'USD')).toBe(
      'quoted in USDY, which is not USD or a USD stablecoin; deviation from USD is not measurable here'
    )
  })
})
