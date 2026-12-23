import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { buildApp } from '../app'
import type { FastifyInstance } from 'fastify'
import { STATIC_FIAT_RATES_AS_OF, roundFiatPrice } from '../routes/fiat'
import { pgPool } from '../db'
import { usdPriceOf } from '../pricing/usdPrice'

const { mockQuery, mockUsdPriceOf } = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockUsdPriceOf: vi.fn(),
}))

const { fiatLogger } = vi.hoisted(() => ({
  fiatLogger: {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(),
  },
}))

vi.mock('../logger', () => ({
  createLogger: () => fiatLogger,
  logger: fiatLogger,
  loggerOptions: () => ({}),
  createDestination: () => ({ write: () => {} }),
}))

vi.mock('../db', () => ({
  pgPool: {
    query: mockQuery,
  },
  prisma: {},
}))

// The route prices its dollar leg through the shared helper; mock that path
// and keep the real `parseAssetRef`, so these tests pin how the route parses
// the asset parameter and maps the helper's result — not the helper's SQL.
vi.mock('../pricing/usdPrice', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../pricing/usdPrice')>()
  return { ...actual, usdPriceOf: mockUsdPriceOf }
})

const USDC_FULL = 'USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5'

function usdOk(overrides: Record<string, unknown> = {}) {
  return {
    asset: 'XLM',
    network: 'testnet',
    status: 'ok',
    price: '0.125',
    reason: 'found',
    pair: 'XLM/USDC',
    venues: ['sdex'],
    sampleCount: 42,
    lastSeen: new Date().toISOString(),
    ...overrides,
  }
}

function usdUnknown(overrides: Record<string, unknown> = {}) {
  return usdOk({
    status: 'unknown',
    price: null,
    reason: 'no_usd_pair',
    pair: null,
    venues: [],
    sampleCount: 0,
    lastSeen: null,
    ...overrides,
  })
}

function usdPegged(overrides: Record<string, unknown> = {}) {
  return usdOk({
    status: 'pegged',
    price: '1',
    reason: 'asset_is_usd_peg',
    pair: null,
    venues: [],
    sampleCount: 0,
    lastSeen: null,
    ...overrides,
  })
}

describe('Multi-Currency Fiat Pricing (#290, #674)', () => {
  const savedEnv = process.env.FIAT_RATES_JSON

  beforeEach(() => {
    vi.clearAllMocks()
    delete process.env.FIAT_RATES_JSON
    mockQuery.mockResolvedValue({ rows: [] })
    mockUsdPriceOf.mockResolvedValue(usdOk())
  })

  afterEach(() => {
    vi.useRealTimers()
    if (savedEnv === undefined) delete process.env.FIAT_RATES_JSON
    else process.env.FIAT_RATES_JSON = savedEnv
  })

  it('stamps rateTimestamp with STATIC_FIAT_RATES_AS_OF across app rebuilds and computes stale when past 24h', async () => {
    vi.useFakeTimers()
    const baseMs = Date.parse(STATIC_FIAT_RATES_AS_OF)

    // Within 24h of the static table's honest as-of date -> not stale
    vi.setSystemTime(baseMs + 3_600 * 1000)
    const app1: FastifyInstance = await buildApp()
    const freshRes = await app1.inject({ method: 'GET', url: '/price/XLM/fiat?currency=NGN' })
    expect(freshRes.statusCode).toBe(200)
    const freshBody = freshRes.json()
    expect(freshBody).toMatchObject({
      asset: 'XLM',
      currency: 'NGN',
      rateSource: 'static_reference',
      fiatRatesAsOf: STATIC_FIAT_RATES_AS_OF,
      rateTimestamp: STATIC_FIAT_RATES_AS_OF,
      rateAgeSeconds: 3600,
      stale: false,
    })
    expect(freshBody.supportedCurrencies).toContain('NGN')
    expect(freshBody.crossLegs[0]).toMatchObject({ from: 'XLM', to: 'USD' })
    expect(freshBody.crossLegs[1]).toMatchObject({
      from: 'USD',
      to: 'NGN',
      source: 'static_reference',
      asOf: STATIC_FIAT_RATES_AS_OF,
    })

    // Simulating a restart 48h later: rateTimestamp does not reset to "now", stale becomes true
    vi.setSystemTime(baseMs + 48 * 3_600 * 1000)
    const app2: FastifyInstance = await buildApp()
    const staleRes = await app2.inject({ method: 'GET', url: '/price/XLM/fiat?currency=NGN' })
    expect(staleRes.statusCode).toBe(200)
    const staleBody = staleRes.json()
    expect(staleBody.rateTimestamp).toBe(STATIC_FIAT_RATES_AS_OF)
    expect(staleBody.rateAgeSeconds).toBe(48 * 3600)
    expect(staleBody.stale).toBe(true)
  })

  it('uses valid FIAT_RATES_JSON operator override and exposes its currencies and as-of date', async () => {
    vi.useFakeTimers()
    const overrideAsOf = '2026-11-21T12:00:00.000Z'
    vi.setSystemTime(Date.parse('2026-11-21T13:00:00.000Z'))
    process.env.FIAT_RATES_JSON = JSON.stringify({
      asOf: overrideAsOf,
      rates: { USD: 1, NGN: 1600, GHS: 15.5 },
    })

    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/price/XLM/fiat?currency=NGN' })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body).toMatchObject({
      fiatPerUsd: 1600,
      priceInFiat: 200,
      rateTimestamp: overrideAsOf,
      fiatRatesAsOf: overrideAsOf,
      rateAgeSeconds: 3600,
      stale: false,
      supportedCurrencies: ['USD', 'NGN', 'GHS'],
    })
  })

  it('logs a warning and falls back to built-in static rates when FIAT_RATES_JSON is invalid', async () => {
    process.env.FIAT_RATES_JSON = '{"asOf":"not-a-date","rates":{"NGN":-5}}'

    const app = await buildApp()
    expect(fiatLogger.warn).toHaveBeenCalled()

    const res = await app.inject({ method: 'GET', url: '/price/XLM/fiat?currency=NGN' })
    expect(res.statusCode).toBe(200)
    expect(res.json().fiatRatesAsOf).toBe(STATIC_FIAT_RATES_AS_OF)
    expect(res.json().fiatPerUsd).toBe(1563.5)
  })

  it('honours header-only x-network selection via req.network', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'GET',
      url: '/price/XLM/fiat?currency=USD',
      headers: { 'x-network': 'mainnet' },
    })
    expect(res.statusCode).toBe(200)
    expect(usdPriceOf).toHaveBeenCalledWith({ code: 'XLM', issuer: null }, 'mainnet', 1440)
  })

  it('converts XLM to Nigerian Naira (NGN) via base USD cross-rate', async () => {
    // Pin the clock just after the static table's as-of date so the rate is not stale (#674).
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse(STATIC_FIAT_RATES_AS_OF) + 3_600 * 1000)
    const app: FastifyInstance = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/price/XLM/fiat?currency=NGN' })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.payload)
    expect(body.asset).toBe('XLM')
    expect(body.currency).toBe('NGN')
    expect(body.priceInFiat).toBeGreaterThan(0)
    expect(body.baseUsdPrice).toBeGreaterThan(0)
    expect(body.fiatPerUsd).toBeGreaterThan(1000)
    expect(Array.isArray(body.crossLegs)).toBe(true)
    expect(body.crossLegs.length).toBe(2)
    expect(body.crossLegs[0].to).toBe('USD')
    expect(body.crossLegs[1].from).toBe('USD')
    expect(body.crossLegs[1].to).toBe('NGN')
    expect(body.stale).toBe(false)
  })

  it('rejects unsupported currency with 400 listing supported currencies', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/price/XLM/fiat?currency=XYZ_UNSUPPORTED' })
    expect(res.statusCode).toBe(400)
    const body = res.json()
    expect(body.error).toContain('Unsupported currency')
    expect(body.supportedCurrencies).toContain('NGN')
    expect(body.supportedCurrencies).toContain('USD')
    expect(body.supportedCurrencies).toContain('EUR')
  })
})

describe('Fiat pricing never invents a dollar price (#673)', () => {
  let app: FastifyInstance

  beforeEach(async () => {
    mockQuery.mockReset()
    mockUsdPriceOf.mockReset()
    mockQuery.mockResolvedValue({ rows: [] })
    mockUsdPriceOf.mockResolvedValue(usdOk())
    app = await buildApp()
  })

  it('names the dollar pair used and the real source, and returns the price age', async () => {
    const res = await app.inject({ method: 'GET', url: '/price/XLM/fiat?currency=USD' })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.payload)
    expect(body.baseUsdPrice).toBeCloseTo(0.125)
    expect(body.pair).toBe('XLM/USDC')
    expect(body.crossLegs[0].pair).toBe('XLM/USDC')
    expect(body.crossLegs[0].source).toBe('sdex')
    expect(body.priceTimestamp).toBeTruthy()
    expect(body.priceAgeSeconds).toBeGreaterThanOrEqual(0)
    expect(body.priceAgeSeconds).toBeLessThan(60)
  })

  it('uses the pair the helper chose, in whichever orientation it is quoted', async () => {
    // Orientation is the helper's job now: it orients the aggregate in SQL
    // and returns the already-inverted dollar price, so a quote-side pair
    // needs no route-side inversion.
    mockUsdPriceOf.mockResolvedValue(usdOk({ pair: 'USDC/XLM' }))
    const res = await app.inject({ method: 'GET', url: '/price/XLM/fiat?currency=USD' })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.payload)
    expect(body.baseUsdPrice).toBeCloseTo(0.125)
    expect(body.pair).toBe('USDC/XLM')
  })

  it('names the computation, not one venue, when several venues produced the price', async () => {
    mockUsdPriceOf.mockResolvedValue(usdOk({ venues: ['sdex', 'soroswap'] }))
    const res = await app.inject({ method: 'GET', url: '/price/XLM/fiat?currency=USD' })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.payload)
    expect(body.crossLegs[0].source).toBe('lens_vwap')
  })

  it('returns 404 unknown_pair for an asset with no dollar pair, not a price', async () => {
    mockUsdPriceOf.mockResolvedValue(usdUnknown())
    const res = await app.inject({ method: 'GET', url: '/price/ANYTHINGATALL/fiat?currency=NGN' })
    expect(res.statusCode).toBe(404)
    const body = JSON.parse(res.payload)
    expect(body.code).toBe('unknown_pair')
    expect(body.priceInFiat).toBeUndefined()
    expect(body.baseUsdPrice).toBeUndefined()
  })

  it('returns 503 upstream_unavailable when the price lookup fails, not a price', async () => {
    mockUsdPriceOf.mockRejectedValue(new Error('connection refused'))
    const res = await app.inject({ method: 'GET', url: '/price/XLM/fiat?currency=NGN' })
    expect(res.statusCode).toBe(503)
    const body = JSON.parse(res.payload)
    expect(body.code).toBe('upstream_unavailable')
    expect(body.priceInFiat).toBeUndefined()
    expect(body.baseUsdPrice).toBeUndefined()
  })

  it('prices a dollar stablecoin at its peg, labelled as such, with no pair and no claimed age', async () => {
    mockUsdPriceOf.mockResolvedValue(usdPegged())
    const res = await app.inject({ method: 'GET', url: '/price/USDC/fiat?currency=USD' })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.payload)
    expect(body.baseUsdPrice).toBe(1)
    expect(body.pair).toBeNull()
    expect(body.crossLegs[0].source).toBe('stablecoin_peg')
    // The peg is a convention, not an observation: no timestamp, no age 0.
    expect(body.priceTimestamp).toBeNull()
    expect(body.priceAgeSeconds).toBeNull()
    // The peg is only served while the database answers.
    expect(pgPool.query).toHaveBeenCalledWith('SELECT 1')
  })

  it('returns 503 for a dollar stablecoin when the database is down, not a fresh-looking peg', async () => {
    mockUsdPriceOf.mockResolvedValue(usdPegged())
    mockQuery.mockRejectedValue(new Error('connection refused'))
    const res = await app.inject({ method: 'GET', url: '/price/USDC/fiat?currency=USD' })
    expect(res.statusCode).toBe(503)
    const body = JSON.parse(res.payload)
    expect(body.code).toBe('upstream_unavailable')
    expect(body.priceInFiat).toBeUndefined()
    expect(body.baseUsdPrice).toBeUndefined()
  })

  it('prices the dollar leg through usdPriceOf with the 24h window this endpoint has always used', async () => {
    await app.inject({ method: 'GET', url: '/price/XLM/fiat?currency=USD' })
    expect(usdPriceOf).toHaveBeenCalledTimes(1)
    expect(usdPriceOf).toHaveBeenCalledWith({ code: 'XLM', issuer: null }, expect.any(String), 1440)
  })

  it('passes a full asset id through to the helper, issuer included', async () => {
    await app.inject({ method: 'GET', url: `/price/${USDC_FULL}/fiat?currency=USD` })
    expect(usdPriceOf).toHaveBeenCalledWith(
      { code: 'USDC', issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5' },
      expect.any(String),
      1440
    )
  })

  it("resolves 'native' to XLM before pricing", async () => {
    const res = await app.inject({ method: 'GET', url: '/price/native/fiat?currency=USD' })
    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.payload)
    expect(body.asset).toBe('XLM')
    expect(usdPriceOf).toHaveBeenCalledWith({ code: 'XLM', issuer: null }, expect.any(String), 1440)
  })
})

describe('roundFiatPrice (#892)', () => {
  it.each([
    // Less than 1: six significant digits.
    [0.00003, 0.00003],
    [0.00016, 0.00016],
    [0.99999, 0.99999],
    [0.125, 0.125],
    [0.1234567, 0.123457],
    [0.000012345678, 0.0000123457],
    // 1 or more: four decimals, as before.
    [1, 1],
    [1563.5, 1563.5],
    [1.23456789, 1.2346],
    [1563.12345, 1563.1235],
    [0, 0],
  ])('rounds %s to %s', (price, expected) => {
    expect(roundFiatPrice(price)).toBe(expected)
  })

  it('rounds a price of 1 or more exactly as the old four-decimal rounding did', () => {
    for (const price of [1, 1.00004, 1.00005, 2.5, 19.99995, 1563.5, 1563.123449, 98765.43215, 1e9 + 0.12345]) {
      expect(roundFiatPrice(price)).toBe(parseFloat(price.toFixed(4)))
    }
  })

  it('never turns a positive price into 0', () => {
    for (const price of [0.00004999, 0.00003, 1e-7, 1e-12, 3.3e-20, Number.MIN_VALUE]) {
      expect(roundFiatPrice(price)).toBeGreaterThan(0)
    }
  })

  it('stays within one part in 100,000 of a price below 1', () => {
    for (const price of [0.9999994, 0.5, 0.00016, 0.000031415926, 7.777777e-9]) {
      expect(Math.abs(roundFiatPrice(price) - price) / price).toBeLessThan(1e-5)
    }
  })
})

describe('GET /price/:asset/fiat keeps a small price (#892)', () => {
  let app: FastifyInstance

  beforeEach(async () => {
    mockQuery.mockReset()
    mockUsdPriceOf.mockReset()
    mockQuery.mockResolvedValue({ rows: [] })
    app = await buildApp()
  })

  afterEach(async () => {
    await app.close()
  })

  async function fiat(usdPrice: string, currency = 'USD') {
    mockUsdPriceOf.mockResolvedValue(usdOk({ price: usdPrice }))
    const res = await app.inject({ method: 'GET', url: `/price/XLM/fiat?currency=${currency}` })
    expect(res.statusCode).toBe(200)
    return JSON.parse(res.payload) as { priceInFiat: number; baseUsdPrice: number; fiatPerUsd: number }
  }

  it('answers 0.00003, not 0, for a dollar price of 0.00003', async () => {
    const body = await fiat('0.00003')
    expect(body.priceInFiat).toBe(0.00003)
    // The two fields of one response agree.
    expect(body.priceInFiat).toBe(body.baseUsdPrice)
  })

  it('answers 0.00016, not 0.0002, for a dollar price of 0.00016', async () => {
    const body = await fiat('0.00016')
    expect(body.priceInFiat).toBe(0.00016)
  })

  it('rounds a price of 1 or more to four decimals, as before', async () => {
    expect((await fiat('1563.5')).priceInFiat).toBe(1563.5)
    expect((await fiat('1.23456789')).priceInFiat).toBe(1.2346)
    expect((await fiat('1')).priceInFiat).toBe(1)
  })

  it('keeps a small price in another currency too', async () => {
    const body = await fiat('0.00003', 'EUR')
    expect(body.priceInFiat).toBeGreaterThan(0)
    expect(body.priceInFiat).toBe(roundFiatPrice(0.00003 * body.fiatPerUsd))
  })

  it('still sends priceInFiat as a JSON number', async () => {
    const body = await fiat('0.00003')
    expect(typeof body.priceInFiat).toBe('number')
  })
})
