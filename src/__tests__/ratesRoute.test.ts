import { describe, it, expect, vi, beforeEach } from 'vitest'
import Fastify from 'fastify'

const mockRates = [
  {
    id: 'rate-1',
    network: 'mainnet',
    venue: 'blend',
    source: 'blend',
    pool_id: 'CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD',
    asset: 'USDC',
    asset_address: 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
    supply_apy: 0.052,
    borrow_apy: 0.081,
    supply_apr: 0.050,
    borrow_apr: 0.078,
    utilization: 0.65,
    total_supply: 1000000,
    total_borrowed: 650000,
    reserves: 350000,
    ledger: 123456,
    timestamp: new Date('2026-10-17T10:00:00.000Z'),
  },
]

const { mockGetLatestLendingRates, mockQuery } = vi.hoisted(() => ({
  mockGetLatestLendingRates: vi.fn(),
  mockQuery: vi.fn(),
}))

vi.mock('../db', () => ({
  getLatestLendingRates: mockGetLatestLendingRates,
  pgPool: { query: mockQuery },
}))

import { registerRateRoutes } from '../routes/rates'
import { registerNetworkSelector } from '../middleware/network'

async function buildTestApp() {
  const app = Fastify({ logger: false })
  await app.register(registerNetworkSelector)
  await registerRateRoutes(app)
  await app.ready()
  return app
}

describe('Rates list route (GET /rates)', () => {
  beforeEach(() => {
    mockGetLatestLendingRates.mockReset()
    mockGetLatestLendingRates.mockResolvedValue(mockRates)
  })

  it('GET /rates returns lending rates with venue and source as blend', async () => {
    const app = await buildTestApp()
    const res = await app.inject({
      method: 'GET',
      url: '/rates?network=mainnet',
    })

    expect(res.statusCode).toBe(200)
    const json = res.json()
    expect(json.network).toBe('mainnet')
    expect(json.rates).toHaveLength(1)

    const rate = json.rates[0]
    expect(rate.venue).toBe('blend')
    expect(rate.source).toBe('blend')
    expect(rate.asset).toBe('USDC')
    expect(rate.poolId).toBe('CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD')
    expect(rate.supplyApy).toBe(0.052)
    expect(rate.borrowApy).toBe(0.081)
    expect(rate.utilization).toBe(0.65)
    expect(rate.reserves).toBe(350000)

    expect(mockGetLatestLendingRates).toHaveBeenCalledWith('mainnet', {
      asset: undefined,
      poolId: undefined,
      limit: 100,
    })

    await app.close()
  })

  it('GET /rates passes poolId and limit filters', async () => {
    const app = await buildTestApp()
    const poolId = 'CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD'
    const res = await app.inject({
      method: 'GET',
      url: `/rates?poolId=${poolId}&limit=50&network=mainnet`,
    })

    expect(res.statusCode).toBe(200)
    expect(mockGetLatestLendingRates).toHaveBeenCalledWith('mainnet', {
      asset: undefined,
      poolId,
      limit: 50,
    })

    await app.close()
  })

  it('rejects an invalid network parameter with 400', async () => {
    const app = await buildTestApp()
    const res = await app.inject({
      method: 'GET',
      url: '/rates?network=invalid_net',
    })

    expect(res.statusCode).toBe(400)
    await app.close()
  })
})

describe('Best-rate route network selection (GET /rates/:asset, #668)', () => {
  beforeEach(() => {
    mockQuery.mockReset()
    mockQuery.mockResolvedValue({ rows: [] })
  })

  async function networkFor(url: string, headers: Record<string, string> = {}) {
    const app = await buildTestApp()
    const res = await app.inject({ method: 'GET', url, headers })
    await app.close()
    expect(res.statusCode).toBe(200)
    return { body: res.json().network, db: mockQuery.mock.calls[0][1][1] }
  }

  it('honours the x-network header when no query parameter is sent', async () => {
    expect(await networkFor('/rates/USDC', { 'x-network': 'mainnet' })).toEqual({ body: 'mainnet', db: 'mainnet' })
  })

  it('honours the query parameter when no header is sent', async () => {
    expect(await networkFor('/rates/USDC?network=mainnet')).toEqual({ body: 'mainnet', db: 'mainnet' })
  })

  it('lets the query parameter win when both are sent', async () => {
    expect(await networkFor('/rates/USDC?network=testnet', { 'x-network': 'mainnet' })).toEqual({ body: 'testnet', db: 'testnet' })
  })
})

/**
 * #902: a bad `limit` was answered with the bare zod message, such as
 * "Too big: expected number to be <=1000", which does not say which parameter.
 */
describe('GET /rates names the parameter it refuses (#902)', () => {
  beforeEach(() => {
    mockGetLatestLendingRates.mockReset()
    mockGetLatestLendingRates.mockResolvedValue(mockRates)
    mockQuery.mockReset()
  })

  async function get(url: string) {
    const app = await buildTestApp()
    const res = await app.inject({ method: 'GET', url })
    await app.close()
    return res
  }

  it.each([
    ['above the maximum', 'limit=5000'],
    ['just above the maximum', 'limit=1001'],
    ['zero', 'limit=0'],
    ['negative', 'limit=-5'],
    ['not a whole number', 'limit=1.5'],
    ['not a number', 'limit=abc'],
  ])('refuses a limit that is %s, and says "limit"', async (_name, query) => {
    const res = await get(`/rates?${query}`)

    expect(res.statusCode).toBe(400)
    expect(res.json().code).toBe('invalid_parameter')
    expect(res.json().error).toMatch(/^Invalid limit: /)
    expect(Object.keys(res.json()).sort()).toEqual(['code', 'error'])
  })

  it('keeps what zod says after the name', async () => {
    const res = await get('/rates?limit=5000')
    expect(res.json()).toEqual({
      error: 'Invalid limit: Too big: expected number to be <=1000',
      code: 'invalid_parameter',
    })
  })

  it('names limit when asset and poolId were sent too', async () => {
    const res = await get('/rates?asset=USDC&poolId=CAJJ&limit=5000')

    expect(res.statusCode).toBe(400)
    expect(res.json().error).toMatch(/^Invalid limit: /)
    expect(res.json().error).not.toMatch(/asset|poolId/)
  })

  it.each(['limit=5000', 'limit=0', 'limit=1.5', 'limit=abc'])(
    'does not ask the database when %s is refused',
    async query => {
      const res = await get(`/rates?${query}`)

      expect(res.statusCode).toBe(400)
      expect(mockGetLatestLendingRates).not.toHaveBeenCalled()
      expect(mockQuery).not.toHaveBeenCalled()
    }
  )

  it.each([
    ['the maximum', 'limit=1000', 1000],
    ['the minimum', 'limit=1', 1],
    ['no limit, which is 100', '', 100],
  ])('still accepts %s', async (_name, query, expected) => {
    const res = await get(`/rates?${query}`)

    expect(res.statusCode).toBe(200)
    expect(mockGetLatestLendingRates).toHaveBeenCalledTimes(1)
    expect(mockGetLatestLendingRates.mock.calls[0][1]).toEqual({
      asset: undefined,
      poolId: undefined,
      limit: expected,
    })
  })
})
