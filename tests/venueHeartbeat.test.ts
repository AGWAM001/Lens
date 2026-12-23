/**
 * Venue heartbeat tests — Issue #219
 *
 * The registry, the gauges, and what /status and /price show. The whole path,
 * from an ingester whose upstream goes down to a price without that venue, is
 * in venueHeartbeatLifecycle.test.ts; the calls in each adapter are in
 * venueHeartbeatAdapters.test.ts.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import Fastify from 'fastify'

// ── Hoisted mocks ─────────────────────────────────────────────────────────────

const { mockQuery, mockGetCachedPrice, mockGetBestRoute } = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockGetCachedPrice: vi.fn(),
  mockGetBestRoute: vi.fn(),
}))

vi.mock('../src/db', () => ({
  pgPool: { query: mockQuery },
}))

vi.mock('../src/redis', () => ({
  getCachedPrice: mockGetCachedPrice,
  setCachedPrice: vi.fn(),
}))

vi.mock('../src/aggregator/bestRoute', () => ({
  getBestRoute: mockGetBestRoute,
}))

const { heartbeatTestPairs } = vi.hoisted(() => ({
  heartbeatTestPairs: [
    {
      pairKey: 'USDC/XLM',
      assetA: { code: 'XLM', issuer: null },
      assetB: { code: 'USDC', issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5' },
    },
  ],
}))

vi.mock('../src/config', () => ({
  config: {
    pairs: heartbeatTestPairs,
    cache: { priceTtl: 10 },
  },
  activeNetwork: 'testnet',
  getNetworkConfig: (network: string) => ({
    pairs: network === 'testnet' ? heartbeatTestPairs : [],
  }),
}))

// ── Imports ───────────────────────────────────────────────────────────────────

import {
  recordVenueSuccess,
  recordVenueReadSuccess,
  recordVenueWrite,
  recordVenueFailure,
  getHeartbeat,
  isVenueStale,
  listVenueHeartbeats,
  setVenueStalenessThreshold,
  _resetHeartbeats,
  DEFAULT_STALENESS_MS,
} from '../src/venueHeartbeat'
import { register, venue_last_success_timestamp, venue_last_write_timestamp, venue_consecutive_failures } from '../src/metrics'
import { registerRESTRoutes } from '../src/api/rest'
import { recordSourceFailure, clearSourceFailure, resetSourceFailures } from '../src/ingest/sourceFailures'

// ── Helpers ───────────────────────────────────────────────────────────────────

async function buildApp() {
  const app = Fastify({ logger: false })
  await registerRESTRoutes(app)
  await app.ready()
  return app
}

/**
 * Standard mock implementation for the /price route's DB queries.
 * Passes through to a state where every venue answered.
 */
function mockFreshQueries(recentTrade?: string) {
  const tradeTs = recentTrade ?? new Date(Date.now() - 60_000).toISOString() // 1 min ago
  mockQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('AVG(spot_price::numeric)')) return { rows: [{ amm_price: '0.1' }] }
    if (sql.includes('as last_trade')) return { rows: [{ last_trade: tradeTs }] }
    if (sql.includes('GROUP BY source')) return { rows: [{ source: 'SDEX', vol: '100' }] }
    if (sql.includes('COUNT(DISTINCT source')) return { rows: [{ sources: '1' }] }
    if (sql.includes('SUM(price::numeric * base_volume::numeric)')) return { rows: [{ vwap: '0.1' }] }
    if (sql.includes('price_24h_ago')) return { rows: [{ price_24h_ago: '0.09', price_now: '0.1' }] }
    if (sql.includes('indexer_state')) return { rows: [] }
    return { rows: [] }
  })
}

// ── Heartbeat unit tests ───────────────────────────────────────────────────────

describe('venueHeartbeat unit', () => {
  beforeEach(() => {
    _resetHeartbeats()
    vi.clearAllMocks()
  })

  it('starts with no heartbeat for an unknown venue', () => {
    const hb = getHeartbeat('SDEX', 'testnet')
    expect(hb.lastSuccess).toBeNull()
    expect(hb.lastWrite).toBeNull()
    expect(hb.consecutiveFailures).toBe(0)
  })

  it('recordVenueSuccess sets lastSuccess and lastWrite, resets failures', () => {
    // prime with some failures first
    recordVenueFailure('SDEX', 'testnet')
    recordVenueFailure('SDEX', 'testnet')

    recordVenueSuccess('SDEX', 'testnet')

    const hb = getHeartbeat('SDEX', 'testnet')
    expect(hb.lastSuccess).not.toBeNull()
    expect(hb.lastWrite).not.toBeNull()
    expect(hb.consecutiveFailures).toBe(0)
  })

  it('recordVenueReadSuccess moves lastSuccess but leaves lastWrite untouched', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    recordVenueSuccess('SDEX', 'testnet')
    const write = getHeartbeat('SDEX', 'testnet').lastWrite
    vi.useRealTimers()

    // A later poll that reads successfully but has nothing new to write.
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:02:00Z'))
    recordVenueReadSuccess('SDEX', 'testnet')
    vi.useRealTimers()

    const hb = getHeartbeat('SDEX', 'testnet')
    expect(hb.lastSuccess).toBe(new Date('2026-01-01T00:02:00Z').toISOString())
    // Price age (lastWrite) is unchanged: no new rows were produced.
    expect(hb.lastWrite).toBe(write)
    expect(hb.consecutiveFailures).toBe(0)
  })

  it('recordVenueWrite moves lastWrite without touching lastSuccess', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    recordVenueReadSuccess('SDEX', 'testnet')
    const read = getHeartbeat('SDEX', 'testnet').lastSuccess
    vi.useRealTimers()

    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:01:00Z'))
    recordVenueWrite('SDEX', 'testnet')
    vi.useRealTimers()

    const hb = getHeartbeat('SDEX', 'testnet')
    expect(hb.lastSuccess).toBe(read)
    expect(hb.lastWrite).toBe(new Date('2026-01-01T00:01:00Z').toISOString())
  })

  it('a quiet venue (fresh reads, old writes) is not stale', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
      recordVenueSuccess('AMM', 'testnet') // stored a price
      // An unchanged pool: the reads keep succeeding and store no new row.
      vi.setSystemTime(new Date('2026-01-01T06:00:00Z'))
      recordVenueReadSuccess('AMM', 'testnet')

      expect(getHeartbeat('AMM', 'testnet')).toEqual({
        lastSuccess: '2026-01-01T06:00:00.000Z',
        lastWrite: '2026-01-01T00:00:00.000Z',
        consecutiveFailures: 0,
      })
      expect(isVenueStale('AMM', 'testnet')).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a recent write does not hide that the reads stopped', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
      recordVenueReadSuccess('AMM', 'testnet')
      vi.setSystemTime(new Date('2026-01-01T00:06:00Z'))
      recordVenueWrite('AMM', 'testnet')
      expect(isVenueStale('AMM', 'testnet')).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a venue that has only ever failed is stale', () => {
    recordVenueFailure('AMM', 'testnet')
    expect(isVenueStale('AMM', 'testnet')).toBe(true)
  })

  it('recordVenueFailure increments consecutiveFailures without clearing timestamps', () => {
    recordVenueSuccess('AMM', 'mainnet')
    const { lastSuccess } = getHeartbeat('AMM', 'mainnet')

    recordVenueFailure('AMM', 'mainnet')
    recordVenueFailure('AMM', 'mainnet')

    const hb = getHeartbeat('AMM', 'mainnet')
    expect(hb.consecutiveFailures).toBe(2)
    // lastSuccess is preserved so callers can see when the last good data arrived
    expect(hb.lastSuccess).toBe(lastSuccess)
  })

  it('different (venue, network) pairs are tracked independently', () => {
    recordVenueSuccess('SDEX', 'testnet')
    recordVenueFailure('SDEX', 'mainnet')
    recordVenueFailure('AMM', 'testnet')

    expect(getHeartbeat('SDEX', 'testnet').consecutiveFailures).toBe(0)
    expect(getHeartbeat('SDEX', 'mainnet').consecutiveFailures).toBe(1)
    expect(getHeartbeat('AMM', 'testnet').consecutiveFailures).toBe(1)
  })

  it('isVenueStale returns false for venues with no heartbeat entry', () => {
    // A venue that has never polled should NOT be treated as stale; it may
    // simply not apply to this pair or be in its first cycle.
    expect(isVenueStale('soroswap_amm', 'testnet')).toBe(false)
  })

  it('isVenueStale returns true once the bound has passed, and false again after a read', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const start = new Date('2026-01-01T00:00:00Z').getTime()
      vi.setSystemTime(start)
      recordVenueSuccess('SDEX', 'testnet')

      vi.setSystemTime(start + DEFAULT_STALENESS_MS)
      expect(isVenueStale('SDEX', 'testnet')).toBe(false)
      vi.setSystemTime(start + DEFAULT_STALENESS_MS + 1)
      expect(isVenueStale('SDEX', 'testnet')).toBe(true)

      recordVenueReadSuccess('SDEX', 'testnet')
      expect(isVenueStale('SDEX', 'testnet')).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a venue can have its own bound', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const start = new Date('2026-01-01T00:00:00Z').getTime()
      vi.setSystemTime(start)
      setVenueStalenessThreshold('SDEX', 'testnet', 3 * DEFAULT_STALENESS_MS)
      recordVenueSuccess('SDEX', 'testnet')
      recordVenueSuccess('AMM', 'testnet')

      vi.setSystemTime(start + 2 * DEFAULT_STALENESS_MS)
      expect(isVenueStale('SDEX', 'testnet')).toBe(false)
      expect(isVenueStale('AMM', 'testnet')).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('listVenueHeartbeats returns the enabled venues and every other one that reported, for one network', () => {
    recordVenueSuccess('SDEX', 'testnet')
    recordVenueReadSuccess('phoenix_amm', 'testnet')
    recordVenueFailure('aquarius_amm', 'mainnet')

    const testnet = listVenueHeartbeats('testnet')
    expect(testnet.map(h => h.venue).sort()).toEqual(['AMM', 'SDEX', 'phoenix_amm'])
    expect(testnet.every(h => h.network === 'testnet')).toBe(true)
    expect(listVenueHeartbeats('mainnet').map(h => h.venue)).toContain('aquarius_amm')
  })
})

// ── Prometheus metric tests ────────────────────────────────────────────────────

describe('venue heartbeat Prometheus metrics', () => {
  beforeEach(() => {
    _resetHeartbeats()
    vi.clearAllMocks()
    venue_last_success_timestamp.reset()
    venue_last_write_timestamp.reset()
    venue_consecutive_failures.reset()
  })

  it('recordVenueSuccess sets venue_last_success_timestamp gauge', async () => {
    const before = Date.now() / 1000
    recordVenueSuccess('SDEX', 'testnet')
    const after = Date.now() / 1000

    const metric = await register.getSingleMetric('venue_last_success_timestamp')!.get()
    const series = metric.values.find(
      v => v.labels.venue === 'SDEX' && v.labels.network === 'testnet'
    )
    expect(series).toBeDefined()
    expect(series!.value).toBeGreaterThanOrEqual(before)
    expect(series!.value).toBeLessThanOrEqual(after + 1)
  })

  it('recordVenueWrite sets venue_last_write_timestamp gauge', async () => {
    const before = Date.now() / 1000
    recordVenueWrite('SDEX', 'testnet')
    const after = Date.now() / 1000

    const metric = await register.getSingleMetric('venue_last_write_timestamp')!.get()
    const series = metric.values.find(
      v => v.labels.venue === 'SDEX' && v.labels.network === 'testnet'
    )
    expect(series).toBeDefined()
    expect(series!.value).toBeGreaterThanOrEqual(before)
    expect(series!.value).toBeLessThanOrEqual(after + 1)
  })

  it('recordVenueFailure increments venue_consecutive_failures gauge', async () => {    recordVenueFailure('AMM', 'mainnet')
    recordVenueFailure('AMM', 'mainnet')

    const metric = await register.getSingleMetric('venue_consecutive_failures')!.get()
    const series = metric.values.find(
      v => v.labels.venue === 'AMM' && v.labels.network === 'mainnet'
    )
    expect(series).toBeDefined()
    expect(series!.value).toBe(2)
  })

  it('recordVenueSuccess resets venue_consecutive_failures to 0', async () => {
    recordVenueFailure('SDEX', 'testnet')
    recordVenueFailure('SDEX', 'testnet')
    recordVenueSuccess('SDEX', 'testnet')

    const metric = await register.getSingleMetric('venue_consecutive_failures')!.get()
    const series = metric.values.find(
      v => v.labels.venue === 'SDEX' && v.labels.network === 'testnet'
    )
    expect(series!.value).toBe(0)
  })

  it('/metrics endpoint exposes venue heartbeat gauges', async () => {
    recordVenueSuccess('SDEX', 'testnet')
    recordVenueFailure('AMM', 'testnet')

    const app = Fastify({ logger: false })
    app.get('/metrics', { config: { public: true } }, async (_req, reply) => {
      const { getMetrics } = await import('../src/metrics')
      reply.type('text/plain')
      return await getMetrics()
    })
    await app.ready()

    const res = await app.inject({ method: 'GET', url: '/metrics' })
    expect(res.statusCode).toBe(200)
    expect(res.body).toContain('venue_last_success_timestamp')
    expect(res.body).toContain('venue_last_write_timestamp')
    expect(res.body).toContain('venue_consecutive_failures')
  })
})

// ── /status heartbeat exposure ─────────────────────────────────────────────────

describe('/status venue heartbeats', () => {
  beforeEach(() => {
    _resetHeartbeats()
    vi.clearAllMocks()
    mockGetCachedPrice.mockResolvedValue(null)
    mockGetBestRoute.mockResolvedValue({ route: 'SDEX' })
    mockQuery.mockResolvedValue({ rows: [] })
  })

  it('lists an enabled venue that has not been polled yet, without calling it stale', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/status' })
    expect(res.statusCode).toBe(200)
    const blank = {
      network: 'testnet',
      lastSuccess: null,
      lastWrite: null,
      consecutiveFailures: 0,
      stalenessThresholdMs: DEFAULT_STALENESS_MS,
      stale: false,
    }
    expect(res.json().venueHeartbeats).toEqual([
      { venue: 'SDEX', ...blank },
      { venue: 'AMM', ...blank },
    ])
  })

  it('returns heartbeat data for venues that have polled', async () => {
    recordVenueSuccess('SDEX', 'testnet')
    recordVenueFailure('AMM', 'testnet')

    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/status' })
    expect(res.statusCode).toBe(200)

    const body = res.json()
    const sdex = body.venueHeartbeats.find((h: any) => h.venue === 'SDEX')
    const amm = body.venueHeartbeats.find((h: any) => h.venue === 'AMM')

    expect(sdex).toBeDefined()
    expect(sdex.lastSuccess).not.toBeNull()
    expect(sdex.consecutiveFailures).toBe(0)

    expect(amm).toBeDefined()
    expect(amm.consecutiveFailures).toBe(1)
  })

  it('filters heartbeats to the requested network', async () => {
    recordVenueSuccess('SDEX', 'testnet')
    recordVenueSuccess('SDEX', 'mainnet')

    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/status' })
    expect(res.statusCode).toBe(200)

    const body = res.json()
    // Default network is testnet (from our mock), so only testnet heartbeats appear
    for (const hb of body.venueHeartbeats) {
      expect(hb.network).toBe('testnet')
    }
  })
})

// ── What the price answer says ────────────────────────────────────────────────

describe('excludedVenues on /price', () => {
  const PAIR = heartbeatTestPairs[0].pairKey

  /** The source lists the VWAP queries were given. */
  function vwapSources(): string[][] {
    return mockQuery.mock.calls
      .filter((c: any[]) => c[0].includes('SUM(price::numeric * base_volume::numeric)') && Array.isArray(c[1][3]))
      .map((c: any[]) => c[1][3])
  }

  async function price() {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/price/XLM/USDC' })
    expect(res.statusCode).toBe(200)
    return res.json()
  }

  beforeEach(() => {
    _resetHeartbeats()
    resetSourceFailures()
    vi.clearAllMocks()
    mockGetCachedPrice.mockResolvedValue(null)
    mockGetBestRoute.mockResolvedValue({ route: 'SDEX' })
    mockFreshQueries()
  })

  it('is empty when every venue answered', async () => {
    expect((await price()).excludedVenues).toEqual([])
    expect(vwapSources().every(s => s.includes('SDEX') && s.includes('AMM'))).toBe(true)
  })

  it('names the venue that the queries left out, and stops after it answers again', async () => {
    recordSourceFailure('SDEX', 'testnet', PAIR, new Error('down'))

    expect((await price()).excludedVenues).toEqual(['SDEX'])
    expect(vwapSources().length).toBeGreaterThan(0)
    expect(vwapSources().some(s => s.includes('SDEX'))).toBe(false)

    clearSourceFailure('SDEX', 'testnet', PAIR)
    expect((await price()).excludedVenues).toEqual([])
  })

  it('names nothing for a failure of another pair, another network or an off-chain source', async () => {
    recordSourceFailure('SDEX', 'testnet', 'EURC/XLM', new Error('down'))
    recordSourceFailure('SDEX', 'mainnet', PAIR, new Error('down'))
    recordSourceFailure('KuCoin', 'testnet', PAIR, new Error('down'))

    expect((await price()).excludedVenues).toEqual([])
  })

  it('is sent with string decimals too', async () => {
    recordSourceFailure('AMM', 'testnet', PAIR, new Error('down'))
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/price/XLM/USDC?decimals=string' })
    expect(res.statusCode).toBe(200)
    expect(typeof res.json().price).toBe('string')
    expect(res.json().excludedVenues).toEqual(['AMM'])
  })
})
