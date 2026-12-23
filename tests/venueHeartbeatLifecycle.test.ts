/**
 * #219, end to end: the real AMM ingester polls a Horizon that is quiet, then
 * down, then back, and the real aggregate prices the pair behind /price.
 *
 * Only the edges are stubbed: Horizon's answers (global fetch) and the
 * database, which here is a list of rows. It applies the two rules the test is
 * about: a row whose event id is already stored is not stored again, and a VWAP
 * query reads the sources it is given.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'

interface Row {
  source: string
  price: number
  volume: number
  eventId: string
}

const { table, db } = vi.hoisted(() => {
  const table: any[] = []
  return {
    table,
    db: {
      prisma: { poolSnapshot: { create: vi.fn().mockResolvedValue({}) } },
      getIndexerState: vi.fn().mockResolvedValue({ cursor: '1', ledger: 1 }),
      setIndexerCursor: vi.fn().mockResolvedValue(undefined),
      upsertPricePoints: vi.fn(async (points: any[]) => {
        const inserted = points.filter((p) => !table.some((r) => r.eventId === p.eventId))
        for (const p of inserted) {
          table.push({ source: p.source, price: p.price, volume: p.baseVolume, eventId: p.eventId })
        }
        return { inserted, duplicate: points.filter((p) => !inserted.includes(p)), quarantined: [] }
      }),
      pgPool: {
        query: vi.fn(async (sql: string, params: any[] = []) => {
          if (!sql.includes('SUM(price::numeric * base_volume::numeric) / NULLIF')) return { rows: [] }
          const sources: string[] = Array.isArray(params[3]) ? params[3] : [params[3]]
          const rows = table.filter((r) => sources.includes(r.source))
          const volume = rows.reduce((sum, r) => sum + r.volume, 0)
          const notional = rows.reduce((sum, r) => sum + r.price * r.volume, 0)
          return { rows: [{ vwap: String(volume > 0 ? notional / volume : 0) }] }
        }),
      },
    },
  }
})

vi.mock('../src/db', () => db)
vi.mock('../src/events', () => ({ publishPriceUpdate: vi.fn() }))
vi.mock('../src/redis', () => ({ getCachedPrice: vi.fn().mockResolvedValue(null), setCachedPrice: vi.fn() }))
vi.mock('../src/aggregator/bestRoute', () => ({ getBestRoute: vi.fn().mockResolvedValue({ route: 'SDEX' }) }))

import { registerRESTRoutes } from '../src/api/rest'
import { registerPair } from '../src/pairsRegistry'
import { ingestPair as pollAmm } from '../src/ingest/venues/amm'
import { resetSourceFailures } from '../src/ingest/sourceFailures'
import { _resetHeartbeats } from '../src/venueHeartbeat'

const NETWORK = 'testnet'
// Testnet watches no pair by default. Circle's testnet USDC, against XLM.
const USDC = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5'
const PAIR = {
  pairKey: `USDC:${USDC}/XLM`,
  assetA: { code: 'USDC', issuer: USDC },
  assetB: { code: 'XLM', issuer: null },
}
const MINUTE = 60_000
const START = new Date('2026-12-01T00:00:00Z').getTime()

const horizonAsset = (a: { code: string; issuer: string | null }) => (a.issuer ? `${a.code}:${a.issuer}` : 'native')

/** One pool that never changes: same reserves, same last_modified_ledger, no trades. */
const POOL = {
  id: 'pool-1',
  fee_bp: 30,
  total_shares: '10',
  last_modified_ledger: 100,
  reserves: [
    { asset: horizonAsset(PAIR.assetA), amount: '100.0000000' },
    { asset: horizonAsset(PAIR.assetB), amount: '30.0000000' },
  ],
}

let horizonUp = true

function answer(status: number, body: unknown) {
  return { ok: status === 200, status, headers: { get: () => null }, json: async () => body }
}

/** One poll of the AMM per minute, for `minutes` minutes. */
async function pollFor(minutes: number): Promise<void> {
  for (let i = 0; i < minutes; i++) {
    vi.setSystemTime(Date.now() + MINUTE)
    await pollAmm(PAIR, NETWORK)
  }
}

describe('a venue from quiet to down and back (#219)', () => {
  let app: FastifyInstance

  const price = async () =>
    (await app.inject({ method: 'GET', url: `/price/${PAIR.assetA.code}/${PAIR.assetB.code}` })).json()
  const ammOnStatus = async () =>
    (await app.inject({ method: 'GET', url: '/status' })).json().venueHeartbeats.find((h: any) => h.venue === 'AMM')

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(START)
    _resetHeartbeats()
    resetSourceFailures()
    horizonUp = true
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        if (!horizonUp) return answer(500, {})
        const records = String(url).includes('/trades') ? [] : [POOL]
        return answer(200, { _embedded: { records } })
      })
    )
    // One trade on each venue: 0.10 on SDEX and 0.30 on the AMM, same volume.
    const trades: Row[] = [
      { source: 'SDEX', price: 0.1, volume: 100, eventId: 'sdex-trade' },
      { source: 'AMM', price: 0.3, volume: 100, eventId: 'amm-trade' },
    ]
    table.splice(0, table.length, ...trades)
    registerPair(PAIR, NETWORK)
    app = Fastify({ logger: false })
    await registerRESTRoutes(app)
    await app.ready()
  })

  afterEach(async () => {
    await app.close()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('a pool that does not change stores no new row, and the venue stays alive and in the price', async () => {
    await pollFor(1)
    const rows = table.length
    const stored = new Date(Date.now()).toISOString()

    // Far past the five-minute bound, counted from the last write.
    await pollFor(30)

    expect(table).toHaveLength(rows)
    expect(await ammOnStatus()).toEqual({
      venue: 'AMM',
      network: NETWORK,
      lastSuccess: new Date(START + 31 * MINUTE).toISOString(),
      lastWrite: stored,
      consecutiveFailures: 0,
      stalenessThresholdMs: 5 * MINUTE,
      stale: false,
    })
    const body = await price()
    expect(body.excludedVenues).toEqual([])
    expect(body.price).toBeCloseTo(0.2, 9)
  })

  it('a venue that goes down leaves the price, is named there, goes stale on /status, and comes back', async () => {
    await pollFor(1)
    const lastGood = new Date(Date.now()).toISOString()

    // The first failed read is enough to leave the price; the venue is not stale yet.
    horizonUp = false
    await pollFor(1)
    expect(await ammOnStatus()).toMatchObject({ consecutiveFailures: 1, stale: false })
    let body = await price()
    expect(body.excludedVenues).toEqual(['AMM'])
    expect(body.price).toBeCloseTo(0.1, 9)

    // Six minutes without a successful read: past the bound.
    await pollFor(5)
    expect(await ammOnStatus()).toMatchObject({
      lastSuccess: lastGood,
      lastWrite: lastGood,
      consecutiveFailures: 6,
      stale: true,
    })
    body = await price()
    expect(body.excludedVenues).toEqual(['AMM'])
    expect(body.price).toBeCloseTo(0.1, 9)

    // It answers again, with nothing new to store.
    horizonUp = true
    await pollFor(1)
    expect(await ammOnStatus()).toMatchObject({ lastWrite: lastGood, consecutiveFailures: 0, stale: false })
    body = await price()
    expect(body.excludedVenues).toEqual([])
    expect(body.price).toBeCloseTo(0.2, 9)
  })
})
