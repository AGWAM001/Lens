/**
 * #219: what each venue adapter tells the heartbeat. For every venue: a read
 * without news keeps it alive and moves no write, a new row moves the write,
 * and a read that failed is counted. The AMM is in
 * venueHeartbeatLifecycle.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const { db, trades } = vi.hoisted(() => ({
  db: {
    prisma: {},
    pgPool: { query: vi.fn().mockResolvedValue({ rows: [] }) },
    getIndexerState: vi.fn().mockResolvedValue({ cursor: '1', ledger: 1 }),
    setIndexerCursor: vi.fn().mockResolvedValue(undefined),
    upsertPricePoints: vi.fn(),
  },
  trades: { call: vi.fn() },
}))

vi.mock('../src/db', () => db)
vi.mock('../src/events', () => ({ publishPriceUpdate: vi.fn() }))
vi.mock('../src/network/clients', () => {
  const builder: any = { call: trades.call }
  for (const step of ['forAssetPair', 'cursor', 'limit', 'order']) builder[step] = () => builder
  return { getHorizonServer: () => ({ trades: () => builder }), getRpcServer: vi.fn() }
})

import { Asset, Networks } from '@stellar/stellar-sdk'
import { getNetworkConfig } from '../src/config'
import { getHeartbeat, getVenueStalenessThreshold, _resetHeartbeats, DEFAULT_STALENESS_MS } from '../src/venueHeartbeat'
import { getFailedSources, resetSourceFailures } from '../src/ingest/sourceFailures'
import { startVenueAdapter } from '../src/ingest/venues/runner'
import { ingestPair as ingestSdex, sdexAdapter } from '../src/ingest/venues/sdex'
import { ingestAquariusPair } from '../src/ingest/venues/aquarius'
import { ingestPool as ingestSoroswapPool, soroswapAdapter, _resetPoolToken0Cache } from '../src/ingest/venues/soroswap'
import { ingestPhoenixPair } from '../src/ingest/venues/phoenix'
import { ingestDeFindexNetwork } from '../src/ingest/venues/defindex'
import { ingestKuCoinPair } from '../src/ingest/venues/kucoin'
import { ingestGateioPair } from '../src/ingest/venues/gateio'
import { ingestCoinbasePair, _setCoinbaseClient } from '../src/ingest/venues/coinbase'

const NETWORK = 'testnet'
// Testnet watches no pair by default. Circle's testnet USDC, against XLM.
const USDC = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5'
const PAIR = {
  pairKey: `USDC:${USDC}/XLM`,
  assetA: { code: 'USDC', issuer: USDC },
  assetB: { code: 'XLM', issuer: null },
}
const down = () => Promise.reject(new Error('down'))

/** The heartbeat in three words: was it read, did it write, how often did it fail. */
function beat(venue: string) {
  const { lastSuccess, lastWrite, consecutiveFailures } = getHeartbeat(venue, NETWORK)
  return { read: lastSuccess !== null, wrote: lastWrite !== null, failures: consecutiveFailures }
}
const QUIET = { read: true, wrote: false, failures: 0 }
const WROTE = { read: true, wrote: true, failures: 0 }
const failed = (failures: number) => ({ read: false, wrote: false, failures })

const storesNew = () =>
  db.upsertPricePoints.mockImplementation(async (points: any[]) => ({ inserted: points, duplicate: [], quarantined: [] }))
const storesNothing = () =>
  db.upsertPricePoints.mockImplementation(async (points: any[]) => ({ inserted: [], duplicate: points, quarantined: [] }))

function httpAnswers(status: number, body: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: status === 200, status, headers: { get: () => null }, json: async () => body }))
  )
}

beforeEach(() => {
  _resetHeartbeats()
  resetSourceFailures()
  storesNew()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  _setCoinbaseClient(null)
})

describe('SDEX', () => {
  it('no new trades: alive, nothing written', async () => {
    trades.call.mockResolvedValue({ records: [] })
    await ingestSdex(PAIR, NETWORK)
    expect(beat('SDEX')).toEqual(QUIET)
  })

  it('counts failed reads, and a rate limit is one of them', async () => {
    trades.call.mockRejectedValueOnce(new Error('down'))
    await ingestSdex(PAIR, NETWORK)
    trades.call.mockRejectedValueOnce(Object.assign(new Error('Too Many Requests'), { response: { status: 429 } }))
    await expect(ingestSdex(PAIR, NETWORK)).rejects.toThrow(/rate limit/i)
    expect(beat('SDEX')).toEqual(failed(2))
  })

  it('a cycle that Lens abandoned itself is not a failure of the venue', async () => {
    const cycle = new AbortController()
    trades.call.mockImplementationOnce(() => {
      cycle.abort()
      return down()
    })
    await ingestSdex(PAIR, NETWORK, cycle.signal)
    expect(beat('SDEX')).toEqual(failed(0))
  })
})

describe('Aquarius', () => {
  const pool = { pool_hash: 'p1', reserves: ['100', '30'], total_shares: '1' }

  it('a new row, then an unchanged pool, then an outage', async () => {
    httpAnswers(200, { results: [pool] })
    storesNothing()
    await ingestAquariusPair(PAIR, NETWORK)
    expect(beat('aquarius_amm')).toEqual(QUIET)

    storesNew()
    await ingestAquariusPair(PAIR, NETWORK)
    expect(beat('aquarius_amm')).toEqual(WROTE)

    httpAnswers(503, {})
    await ingestAquariusPair(PAIR, NETWORK)
    await ingestAquariusPair(PAIR, NETWORK)
    expect(beat('aquarius_amm')).toEqual({ ...WROTE, failures: 2 })
  })
})

describe('Soroswap', () => {
  const tokenA = { address: 'TOKEN_A', symbol: 'XLM', name: 'XLM', decimals: 7 }
  const tokenB = { address: 'TOKEN_B', symbol: 'USDC', name: 'USDC', decimals: 7 }
  const poll = (reserves: [bigint, bigint] | null) =>
    ingestSoroswapPool(
      { poolAddress: 'POOL', tokenA, tokenB },
      PAIR,
      async () => reserves,
      NETWORK,
      async () => 7,
      undefined,
      async () => tokenA.address
    )

  beforeEach(() => _resetPoolToken0Cache())

  it('an empty or unchanged pool was read; an unreadable one was not', async () => {
    await poll([0n, 0n])
    expect(beat('soroswap_amm')).toEqual(QUIET)

    storesNothing()
    await poll([100n, 30n])
    expect(beat('soroswap_amm')).toEqual(QUIET)

    storesNew()
    await poll([100n, 31n])
    expect(beat('soroswap_amm')).toEqual(WROTE)

    await poll(null)
    expect(beat('soroswap_amm')).toEqual({ ...WROTE, failures: 1 })
  })

  it('a token list without the pair is an answer, so a failure before it is over', async () => {
    httpAnswers(503, {})
    await soroswapAdapter.ingestPair(PAIR, NETWORK)
    expect(beat('soroswap_amm')).toEqual(failed(1))

    httpAnswers(200, { tokens: [{ ...tokenA, symbol: 'AQUA' }] })
    await soroswapAdapter.ingestPair(PAIR, NETWORK)
    expect(beat('soroswap_amm')).toEqual(QUIET)
  })
})

describe('Phoenix', () => {
  const contract = (a: { code: string; issuer: string | null }) =>
    (a.issuer ? new Asset(a.code, a.issuer) : Asset.native()).contractId(
      getNetworkConfig(NETWORK).network.passphrase ?? Networks.TESTNET
    )
  const pool = {
    poolAddress: 'POOL',
    tokenAAddress: contract(PAIR.assetA),
    tokenBAddress: contract(PAIR.assetB),
  }
  const poll = (reserves: { reserveA: bigint; reserveB: bigint } | null, pools = [pool]) =>
    ingestPhoenixPair(PAIR, NETWORK, {
      discoverPools: async () => pools,
      fetchPoolReserves: async () => (reserves ? { ...pool, ...reserves } : null),
    })

  it('leaves the price when no pool of the pair can be read, and returns when one can', async () => {
    await poll(null)
    expect(beat('phoenix_amm')).toEqual(failed(1))
    expect(getFailedSources(NETWORK, PAIR.pairKey)).toEqual(['phoenix_amm'])

    storesNothing()
    await poll({ reserveA: 100n, reserveB: 30n })
    expect(beat('phoenix_amm')).toEqual(QUIET)
    expect(getFailedSources(NETWORK, PAIR.pairKey)).toEqual([])
  })

  it('an empty pool list is not a successful read, and blames no pair', async () => {
    await poll(null, [])
    expect(beat('phoenix_amm')).toEqual(failed(1))
    expect(getFailedSources(NETWORK, PAIR.pairKey)).toEqual([])
  })

  it('a pool list without the pair is an answer, so a failure before it is over', async () => {
    await poll(null, [])
    expect(beat('phoenix_amm')).toEqual(failed(1))

    await poll(null, [{ ...pool, tokenAAddress: 'ANOTHER', tokenBAddress: 'TOKEN' }])
    expect(beat('phoenix_amm')).toEqual(QUIET)
  })
})

describe('DeFindex', () => {
  it('counts a vault it could not read, and a vault without shares as read', async () => {
    await ingestDeFindexNetwork(NETWORK, async () => ['VAULT'], async () => null)
    await ingestDeFindexNetwork(NETWORK, async () => [])
    expect(beat('defindex_vault')).toEqual(failed(2))

    await ingestDeFindexNetwork(NETWORK, async () => ['VAULT'], async () => ({
      vaultAddress: 'VAULT',
      shareSymbol: 'dfUSDC',
      totalShares: 0n,
      underlying: [],
    }))
    expect(beat('defindex_vault')).toEqual(QUIET)
  })
})

describe('exchanges', () => {
  it('KuCoin: a pair it does not list is an answer, a refused key is not', async () => {
    vi.stubEnv('KUCOIN_API_KEY', 'unused')
    httpAnswers(200, { code: '200000', data: null })
    await ingestKuCoinPair(PAIR, NETWORK)
    expect(beat('KuCoin')).toEqual(QUIET)

    httpAnswers(200, { code: '400003', msg: 'KC-API-KEY not exists' })
    await ingestKuCoinPair(PAIR, NETWORK)
    httpAnswers(503, {})
    await ingestKuCoinPair(PAIR, NETWORK)
    vi.stubGlobal('fetch', vi.fn(down))
    await ingestKuCoinPair(PAIR, NETWORK)
    expect(beat('KuCoin')).toEqual({ ...QUIET, failures: 3 })
  })

  it('Gate.io: a pair it does not list is an answer, any other error is not', async () => {
    vi.stubEnv('GATEIO_API_KEY', 'unused')
    httpAnswers(400, { label: 'INVALID_CURRENCY' })
    await ingestGateioPair(PAIR, NETWORK)
    expect(beat('Gate.io')).toEqual(QUIET)

    httpAnswers(401, {})
    await ingestGateioPair(PAIR, NETWORK)
    expect(beat('Gate.io')).toEqual({ ...QUIET, failures: 1 })

    httpAnswers(200, [{ currency_pair: 'XLM_USDC', last: '0.1' }])
    await ingestGateioPair(PAIR, NETWORK)
    expect(beat('Gate.io')).toEqual(WROTE)
  })

  it('Coinbase: no product and no ticker are failed reads', async () => {
    // getNetworkConfig reads the switch when config.ts is first imported.
    const block = getNetworkConfig(NETWORK).coinbase
    const before = block.enabled
    block.enabled = true
    try {
      const product = { id: 'XLM-USD', base: 'XLM', quote: 'USD' }
      const client = { resolveProduct: vi.fn(), fetchTicker: vi.fn(), toPricePoint: vi.fn().mockReturnValue(null) }
      _setCoinbaseClient(client as any)

      client.resolveProduct.mockResolvedValue(null)
      await ingestCoinbasePair(PAIR, NETWORK)
      client.resolveProduct.mockResolvedValue(product)
      client.fetchTicker.mockResolvedValue(null)
      await ingestCoinbasePair(PAIR, NETWORK)
      expect(beat('coinbase_cex')).toEqual(failed(2))

      client.fetchTicker.mockResolvedValue({})
      await ingestCoinbasePair(PAIR, NETWORK)
      expect(beat('coinbase_cex')).toEqual(QUIET)
    } finally {
      block.enabled = before
    }
  })
})

describe('the bound of a venue', () => {
  it.each([
    [5_000, DEFAULT_STALENESS_MS],
    [10 * 60_000, 30 * 60_000],
  ])('polled every %i ms, it is stale after %i ms without a read', async (pollMs, bound) => {
    const stop = new AbortController()
    stop.abort()
    await startVenueAdapter({ ...sdexAdapter, getPollIntervalMs: () => pollMs }, NETWORK, { stopSignal: stop.signal })
    expect(getVenueStalenessThreshold('SDEX', NETWORK)).toBe(bound)
  })
})
