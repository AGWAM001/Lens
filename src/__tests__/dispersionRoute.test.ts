import { describe, it, expect, vi, beforeEach } from 'vitest'
import Fastify from 'fastify'

const mocks = vi.hoisted(() => ({
  queryDispersionHistory: vi.fn(),
}))

vi.mock('../reconciliation/dispersion', () => ({
  queryDispersionHistory: mocks.queryDispersionHistory,
}))

import {
  DISPERSION_DEFAULT_LIMIT,
  DISPERSION_MAX_LIMIT,
  readDispersionLimit,
  registerDispersionRoutes,
} from '../routes/dispersion'

// Default mainnet pair from src/config.ts (MAINNET_DEFAULT_PAIRS). This is the
// key the reconciliation job writes rows under.
const USDC_ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
const MAINNET_PAIR_KEY = `USDC:${USDC_ISSUER}/XLM`

async function buildTestApp() {
  const app = Fastify()
  await registerDispersionRoutes(app)
  await app.ready()
  return app
}

describe('Dispersion Routes (GET /dispersion)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.queryDispersionHistory.mockResolvedValue([])
  })

  it('GET /dispersion/:assetA/:assetB returns pair dispersion history and latest record', async () => {
    const app = await buildTestApp()
    const fakeHistory = [
      {
        id: '1',
        network: 'mainnet',
        pairKey: MAINNET_PAIR_KEY,
        timestamp: '2026-10-17T12:00:00.000Z',
        venueCount: 3,
        median: 0.10,
        dispersionPct: 2.5,
        spreadBps: 50,
        minPrice: 0.098,
        maxPrice: 0.1025,
        outlierVenue: 'Aquarius',
        outlierDeviation: 2.5,
        status: 'ok',
        isAmbiguous: false,
        freshVenues: ['AMM', 'Aquarius', 'SDEX'],
        staleVenues: [],
        venues: [],
      },
    ]

    mocks.queryDispersionHistory.mockResolvedValue(fakeHistory)

    const res = await app.inject({
      method: 'GET',
      url: '/dispersion/XLM/USDC?network=mainnet&limit=20',
    })

    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.pairKey).toBe(MAINNET_PAIR_KEY)
    expect(body.network).toBe('mainnet')
    expect(body.count).toBe(1)
    expect(body.latest.outlierVenue).toBe('Aquarius')
    expect(body.latest.dispersionPct).toBe(2.5)

    expect(mocks.queryDispersionHistory).toHaveBeenCalledWith({
      pairKey: MAINNET_PAIR_KEY,
      network: 'mainnet',
      from: undefined,
      to: undefined,
      limit: 20,
    })
  })

  it.each([
    ['/dispersion/XLM/USDC'],
    ['/dispersion/usdc/native'],
    [`/dispersion/USDC:${USDC_ISSUER}/XLM`],
    [`/dispersion/native/USDC:${USDC_ISSUER}`],
  ])('%s queries with the watched pair key', async (path) => {
    const app = await buildTestApp()
    const res = await app.inject({ method: 'GET', url: `${path}?network=mainnet` })

    expect(res.statusCode).toBe(200)
    expect(res.json().pairKey).toBe(MAINNET_PAIR_KEY)
    expect(mocks.queryDispersionHistory).toHaveBeenCalledWith(
      expect.objectContaining({ pairKey: MAINNET_PAIR_KEY, network: 'mainnet' }),
    )
  })

  it('GET /dispersion/:assetA/:assetB is a 404 for a pair not watched on the network', async () => {
    const app = await buildTestApp()
    const res = await app.inject({ method: 'GET', url: '/dispersion/XLM/EURC?network=mainnet' })

    expect(res.statusCode).toBe(404)
    expect(res.json().code).toBe('unwatched_pair')
    expect(mocks.queryDispersionHistory).not.toHaveBeenCalled()
  })

  it('GET /dispersion/:assetA/:assetB is a 404 when the issuer does not match', async () => {
    const app = await buildTestApp()
    const otherIssuer = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5'
    const res = await app.inject({
      method: 'GET',
      url: `/dispersion/XLM/USDC:${otherIssuer}?network=mainnet`,
    })

    expect(res.statusCode).toBe(404)
    expect(res.json().code).toBe('unwatched_pair')
  })

  it('GET /dispersion/:assetA/:assetB rejects invalid network', async () => {
    const app = await buildTestApp()
    const res = await app.inject({
      method: 'GET',
      url: '/dispersion/XLM/USDC?network=kovan',
    })

    expect(res.statusCode).toBe(400)
    expect(res.json().error).toContain('network must be one of: testnet, mainnet')
  })

  it('GET /dispersion/:assetA/:assetB rejects invalid from or to dates', async () => {
    const app = await buildTestApp()
    const resBadFrom = await app.inject({
      method: 'GET',
      url: '/dispersion/XLM/USDC?from=invalid-date',
    })
    expect(resBadFrom.statusCode).toBe(400)
    expect(resBadFrom.json().error).toContain('from must be a valid ISO 8601 date')

    const resBadTo = await app.inject({
      method: 'GET',
      url: '/dispersion/XLM/USDC?to=not-a-date',
    })
    expect(resBadTo.statusCode).toBe(400)
    expect(resBadTo.json().error).toContain('to must be a valid ISO 8601 date')
  })

  it.each([
    ['/dispersion/XLM/USDC?network=mainnet'],
    ['/dispersion?network=mainnet'],
  ])('%s rejects from later than to', async (url) => {
    const app = await buildTestApp()
    const res = await app.inject({
      method: 'GET',
      url: `${url}&from=2026-10-18T00:00:00Z&to=2026-10-17T00:00:00Z`,
    })

    expect(res.statusCode).toBe(400)
    expect(res.json().code).toBe('invalid_parameter')
    expect(mocks.queryDispersionHistory).not.toHaveBeenCalled()
  })

  it.each([
    ['/dispersion/XLM/USDC?network=mainnet'],
    ['/dispersion?network=mainnet'],
  ])('%s accepts limit=500 and rejects limit above 500', async (url) => {
    const app = await buildTestApp()
    const ok = await app.inject({ method: 'GET', url: `${url}&limit=500` })
    expect(ok.statusCode).toBe(200)
    expect(mocks.queryDispersionHistory).toHaveBeenCalledWith(expect.objectContaining({ limit: 500 }))

    const tooBig = await app.inject({ method: 'GET', url: `${url}&limit=501` })
    expect(tooBig.statusCode).toBe(400)
    expect(tooBig.json().code).toBe('invalid_parameter')
    expect(tooBig.json().error).toContain('500')
  })

  it('GET /dispersion lists recent dispersion across pairs', async () => {
    const app = await buildTestApp()
    mocks.queryDispersionHistory.mockResolvedValue([
      { id: '1', pairKey: MAINNET_PAIR_KEY, dispersionPct: 1.2 },
      { id: '2', pairKey: 'EURC/USDC', dispersionPct: 0.4 },
    ])

    const res = await app.inject({
      method: 'GET',
      url: '/dispersion?network=mainnet',
    })

    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.network).toBe('mainnet')
    expect(body.pair).toBeNull()
    expect(body.count).toBe(2)
    expect(body.history).toHaveLength(2)
    expect(mocks.queryDispersionHistory).toHaveBeenCalledWith(
      expect.objectContaining({ pairKey: undefined, network: 'mainnet' }),
    )
  })

  it.each([
    ['XLM/USDC'],
    ['usdc/native'],
    [MAINNET_PAIR_KEY],
  ])('GET /dispersion?pair=%s resolves to the watched pair key', async (pair) => {
    const app = await buildTestApp()
    const res = await app.inject({
      method: 'GET',
      url: `/dispersion?network=mainnet&pair=${encodeURIComponent(pair)}`,
    })

    expect(res.statusCode).toBe(200)
    expect(res.json().pair).toBe(MAINNET_PAIR_KEY)
    expect(mocks.queryDispersionHistory).toHaveBeenCalledWith(
      expect.objectContaining({ pairKey: MAINNET_PAIR_KEY, network: 'mainnet' }),
    )
  })

  it.each([['XLM/EURC'], ['XLM'], ['XLM/USDC/EURC']])(
    'GET /dispersion?pair=%s is a 404 for a pair that is not watched',
    async (pair) => {
      const app = await buildTestApp()
      const res = await app.inject({
        method: 'GET',
        url: `/dispersion?network=mainnet&pair=${encodeURIComponent(pair)}`,
      })

      expect(res.statusCode).toBe(404)
      expect(res.json().code).toBe('unwatched_pair')
      expect(mocks.queryDispersionHistory).not.toHaveBeenCalled()
    },
  )
})

/**
 * #927: `limit` was read with parseInt, which reads the digits at the start
 * and ignores the rest. `10abc` became 10, `2.9` became 2 and `1e3` became 1,
 * each answered with a 200 and the wrong number of rows.
 */
describe('limit on the dispersion routes (#927)', () => {
  const ROUTES = [['/dispersion/XLM/USDC?network=mainnet'], ['/dispersion?network=mainnet']]

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.queryDispersionHistory.mockResolvedValue([])
  })

  async function get(url: string) {
    const app = await buildTestApp()
    const res = await app.inject({ method: 'GET', url })
    await app.close()
    return res
  }

  describe.each(ROUTES)('%s', url => {
    it.each([
      ['digits followed by letters', '10abc'],
      ['a decimal', '2.9'],
      ['an exponent', '1e3'],
      ['letters', 'abc'],
      ['a sign', '-5'],
      ['a plus sign', '%2B5'],
      ['hexadecimal', '0x10'],
      ['a space after the digits', '10%20'],
      ['a decimal that is a whole number', '10.0'],
    ])('refuses %s without asking for the history', async (_name, value) => {
      const res = await get(`${url}&limit=${value}`)

      expect(res.statusCode).toBe(400)
      expect(res.json()).toEqual({ error: 'limit must be a positive integer', code: 'invalid_parameter' })
      expect(mocks.queryDispersionHistory).not.toHaveBeenCalled()
    })

    it('refuses 0 as before', async () => {
      const res = await get(`${url}&limit=0`)

      expect(res.statusCode).toBe(400)
      expect(res.json()).toEqual({ error: 'limit must be a positive integer', code: 'invalid_parameter' })
      expect(mocks.queryDispersionHistory).not.toHaveBeenCalled()
    })

    it('refuses 501 as before, with the message that names the maximum', async () => {
      const res = await get(`${url}&limit=501`)

      expect(res.statusCode).toBe(400)
      expect(res.json()).toEqual({ error: 'limit must not exceed 500', code: 'invalid_parameter' })
      expect(mocks.queryDispersionHistory).not.toHaveBeenCalled()
    })

    it.each([
      ['20', 20],
      ['500', 500],
      ['1', 1],
    ])('accepts limit=%s', async (value, expected) => {
      const res = await get(`${url}&limit=${value}`)

      expect(res.statusCode).toBe(200)
      expect(mocks.queryDispersionHistory).toHaveBeenCalledTimes(1)
      expect(mocks.queryDispersionHistory).toHaveBeenCalledWith(expect.objectContaining({ limit: expected }))
    })

    it.each([
      ['no limit', ''],
      ['an empty limit', '&limit='],
    ])('uses 50 for %s', async (_name, query) => {
      const res = await get(`${url}${query}`)

      expect(res.statusCode).toBe(200)
      expect(mocks.queryDispersionHistory).toHaveBeenCalledWith(expect.objectContaining({ limit: 50 }))
    })
  })
})

describe('readDispersionLimit', () => {
  it('gives the default for a missing or empty value', () => {
    expect(DISPERSION_DEFAULT_LIMIT).toBe(50)
    for (const raw of [undefined, null, '']) {
      expect(readDispersionLimit(raw)).toEqual({ ok: true, limit: 50 })
    }
  })

  it('accepts plain digits from 1 to the maximum', () => {
    expect(readDispersionLimit('1')).toEqual({ ok: true, limit: 1 })
    expect(readDispersionLimit('020')).toEqual({ ok: true, limit: 20 })
    expect(readDispersionLimit(String(DISPERSION_MAX_LIMIT))).toEqual({ ok: true, limit: DISPERSION_MAX_LIMIT })
  })

  it('refuses a value above the maximum, however long', () => {
    const tooBig = { ok: false, message: 'limit must not exceed 500' }
    expect(readDispersionLimit('501')).toEqual(tooBig)
    expect(readDispersionLimit('99999999999999999999999')).toEqual(tooBig)
  })

  it('refuses everything that is not plain digits', () => {
    const refused = { ok: false, message: 'limit must be a positive integer' }
    for (const raw of ['10abc', '2.9', '1e3', '-1', '+1', ' 10', '10 ', '0', '000', 'Infinity', ['10', '20'], 10]) {
      expect(readDispersionLimit(raw)).toEqual(refused)
    }
  })
})
