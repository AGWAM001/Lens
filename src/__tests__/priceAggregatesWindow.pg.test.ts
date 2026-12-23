import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'

vi.mock('../redis', () => ({ getCachedPrice: vi.fn().mockResolvedValue(null), setCachedPrice: vi.fn() }))

import { pgPool, prisma } from '../db'
import { registerRESTRoutes } from '../api/rest'
import { registerGraphQL } from '../api/graphql'
import { registerScreenerRoutes } from '../routes/screener'
import { registerPair } from '../pairsRegistry'

/**
 * Sends the three statements that read price_aggregates to a real, migrated
 * Postgres, through the routes that own them: GET /price/:a/:b/history, GraphQL
 * getPriceHistory and GET /screener. The table has a column named "window",
 * which is a reserved word: unquoted, Postgres answers with a syntax error, and
 * a mocked pool never notices.
 *
 * Opt-in, like the other *.pg.test.ts suites: set LENS_DB_TESTS=1 and point
 * DATABASE_URL at a THROWAWAY database. CI runs it in the "Migration drift &
 * deploy" job. It writes and deletes only rows of its own two pair keys, and
 * reads the screener above a price no other suite uses.
 */
const runDbTests = process.env.LENS_DB_TESTS === '1'

const NETWORK = 'testnet'
const XLM = { code: 'XLM', issuer: null }
const PAIR = 'WINTESTA/XLM'
const OTHER_PAIR = 'WINTESTB/XLM'
const PRICE_FLOOR = 987_000

interface Bucket {
  pairKey?: string
  network?: string
  window: string
  minutesAgo: number
  close: number
}

async function insert({ pairKey = PAIR, network = NETWORK, window, minutesAgo, close }: Bucket): Promise<void> {
  await pgPool.query(
    `INSERT INTO price_aggregates
       (network, pair_key, "window", bucket, vwap, sdex_vwap, volume, trade_count,
        open_price, close_price, high_price, low_price)
     VALUES ($1, $2, $3, date_trunc('minute', NOW()) - make_interval(mins => $4),
             $5, $5, 12.5, 3, $6, $5, $5, $6)`,
    [network, pairKey, window, minutesAgo, close, close / 2]
  )
}

async function clearFixtures(): Promise<void> {
  await pgPool.query('DELETE FROM price_aggregates WHERE pair_key = ANY($1)', [[PAIR, OTHER_PAIR]])
}

describe.skipIf(!runDbTests)('routes that read price_aggregates, against Postgres', () => {
  let app: FastifyInstance

  beforeAll(async () => {
    await clearFixtures()
    await insert({ window: '1h', minutesAgo: 180, close: 987_001 })
    await insert({ window: '1h', minutesAgo: 60, close: 987_002 })
    // Rows that must not be read as 1h testnet buckets.
    await insert({ window: '5m', minutesAgo: 60, close: 987_500 })
    await insert({ network: 'mainnet', window: '1h', minutesAgo: 60, close: 987_600 })
    // The screener reads the newest 24h bucket of each pair.
    await insert({ window: '24h', minutesAgo: 120, close: 987_010 })
    await insert({ window: '24h', minutesAgo: 1, close: 987_020 })
    await insert({ pairKey: OTHER_PAIR, window: '24h', minutesAgo: 1, close: 987_030 })

    registerPair({ pairKey: PAIR, assetA: { code: 'WINTESTA', issuer: null }, assetB: XLM }, NETWORK)
    app = Fastify({ logger: false })
    await registerRESTRoutes(app)
    await registerScreenerRoutes(app)
    await registerGraphQL(app)
    await app.ready()
  })

  afterAll(async () => {
    await app?.close()
    await clearFixtures()
    await prisma.$disconnect()
    await pgPool.end()
  })

  it('GET /price/:assetA/:assetB/history returns the buckets of the window asked for, newest first', async () => {
    const res = await app.inject({ method: 'GET', url: '/price/WINTESTA/XLM/history?window=1h&limit=10' })

    expect(res.statusCode, res.body).toBe(200)
    const body = res.json()
    expect(body).toMatchObject({ pairKey: PAIR, network: NETWORK, window: '1h' })
    expect(body.buckets.map((b: any) => b.close)).toEqual([987_002, 987_001])
    expect(body.buckets[0]).toMatchObject({ vwap: 987_002, volume: 12.5, tradeCount: 3, open: 493_501 })
  })

  it('GraphQL getPriceHistory returns the same buckets, with and without a time range', async () => {
    const history = async (extra: string) => {
      const res = await app.inject({
        method: 'POST',
        url: '/graphql',
        payload: {
          query: `{ getPriceHistory(assetA: "WINTESTA", assetB: "XLM", window: "1h"${extra}) { window close tradeCount } }`,
        },
      })
      expect(res.json().errors, res.body).toBeUndefined()
      return res.json().data.getPriceHistory
    }

    expect(await history('')).toEqual([
      { window: '1h', close: 987_002, tradeCount: 3 },
      { window: '1h', close: 987_001, tradeCount: 3 },
    ])
    const from = new Date(Date.now() - 24 * 3600_000).toISOString()
    const to = new Date(Date.now() + 24 * 3600_000).toISOString()
    expect(await history(`, from: "${from}", to: "${to}", limit: 1`)).toHaveLength(1)
  })

  it('GET /screener ranks pairs by their newest 24h bucket and pages through them', async () => {
    const page = async (cursor = '') => {
      const res = await app.inject({
        method: 'GET',
        url: `/screener?price_min=${PRICE_FLOOR}&sortBy=price&order=desc&limit=1${cursor}`,
      })
      expect(res.statusCode, res.body).toBe(200)
      return res.json()
    }

    const first = await page()
    expect(first.data).toHaveLength(1)
    expect(first.data[0]).toMatchObject({ pair_key: OTHER_PAIR, price: 987_030, change_24h: 100, volume: 12.5 })
    expect(first.hasMore).toBe(true)

    const second = await page(`&cursor=${encodeURIComponent(first.nextCursor)}`)
    expect(second.data.map((r: any) => [r.pair_key, r.price])).toEqual([[PAIR, 987_020]])
    expect(second.hasMore).toBe(false)
  })
})
