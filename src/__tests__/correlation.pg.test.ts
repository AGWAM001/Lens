import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import { pgPool } from '../db'
import { computeCorrelation } from '../routes/correlation'
import type { WatchedPair } from '../types'

/**
 * Runs CORRELATION_SQL against a real, migrated Postgres, through the same
 * computeCorrelation the route calls. The unit suite only checks the SQL text;
 * this one checks what it actually returns: the direction a stored price is
 * read in, the bucket close, the LAG returns, gaps, case, and that rows of
 * another pair sharing a code are never pooled in.
 *
 * Opt-in, like poolSnapshotRetention.pg.test.ts: set LENS_DB_TESTS=1 and point
 * DATABASE_URL at a THROWAWAY database. CI runs it in the "Migration drift &
 * deploy" job. Every row it writes has a pair_key starting with PAIR_PREFIX and
 * only those rows are deleted, so other data in the table is left alone (and,
 * because reads are scoped by pair_key, cannot affect the results).
 */
const runDbTests = process.env.LENS_DB_TESTS === '1'

const PAIR_PREFIX = 'corr-test-'
const BUCKET = 300 // 24h window -> 5-minute buckets

const XLM_USDC: WatchedPair = {
  assetA: { code: 'XLM', issuer: null },
  assetB: { code: 'USDC', issuer: 'GUSDC' },
  pairKey: `${PAIR_PREFIX}XLM/USDC`,
}
// Stored the other way round: USDC is asset_a, so the price is EURC per USDC
// and must be inverted to price EURC in USDC.
const USDC_EURC: WatchedPair = {
  assetA: { code: 'USDC', issuer: 'GUSDC' },
  assetB: { code: 'EURC', issuer: 'GEURC' },
  pairKey: `${PAIR_PREFIX}USDC/EURC`,
}
const YXLM_USDC: WatchedPair = {
  assetA: { code: 'yXLM', issuer: 'GYXLM' },
  assetB: { code: 'USDC', issuer: 'GUSDC' },
  pairKey: `${PAIR_PREFIX}yXLM/USDC`,
}
// Same codes as XLM_USDC, another USDC issuer. Never watched alongside it here.
const XLM_OTHER_USDC_KEY = `${PAIR_PREFIX}XLM/USDC-other`

// Bucket closes chosen so the returns are the unit suite's hand-computed example:
// XLM  returns [0.1, -0.05, 0.2, 0]     EURC returns [0.02, 0.01, 0.03, 0.02]
// r = 0.920575 (worked in correlation.test.ts).
const XLM_CLOSES = [1, 1.1, 1.045, 1.254, 1.254]
const EURC_CLOSES = [1, 1.02, 1.0302, 1.061106, 1.08232812]
const EXPECTED_R = 0.920575

/** First bucket, about three hours ago: well inside a 24h window in any server time zone. */
const BASE_BUCKET = Math.floor(Date.now() / 1000 / BUCKET) - 36

let seq = 0

interface Row {
  pairKey: string
  assetA: string
  assetB: string
  price: number
  /** Bucket offset from BASE_BUCKET. */
  bucket: number
  /** Seconds into the bucket. */
  at: number
  network?: 'testnet' | 'mainnet'
  source?: string
}

async function insert(rows: Row[]): Promise<void> {
  for (const r of rows) {
    seq += 1
    await pgPool.query(
      `INSERT INTO price_points
         (id, network, asset_a, asset_b, pair_key, source, price, base_volume, counter_volume, ledger, timestamp)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 1, 1, 1, to_timestamp($8) AT TIME ZONE 'UTC')`,
      [
        `${PAIR_PREFIX}${seq}`,
        r.network ?? 'testnet',
        r.assetA,
        r.assetB,
        r.pairKey,
        r.source ?? 'SDEX',
        r.price.toPrecision(18),
        (BASE_BUCKET + r.bucket) * BUCKET + r.at,
      ]
    )
  }
}

/**
 * Two trades per bucket: an early one at a decoy price and the closing one.
 * The close is the last trade, so the decoy must never show in a return.
 */
function series(pairKey: string, assetA: string, assetB: string, prices: number[], opts: Partial<Row> = {}): Row[] {
  return prices.flatMap((price, bucket) => [
    { pairKey, assetA, assetB, price: price * 3, bucket, at: 10, ...opts },
    { pairKey, assetA, assetB, price, bucket, at: 200, ...opts },
  ])
}

const xlmRows = (opts: Partial<Row> = {}) => series(XLM_USDC.pairKey, 'XLM', 'USDC', XLM_CLOSES, opts)
const eurcRows = (opts: Partial<Row> = {}) =>
  series(USDC_EURC.pairKey, 'USDC', 'EURC', EURC_CLOSES.map(c => 1 / c), opts)

async function clearFixtures(): Promise<void> {
  await pgPool.query(`DELETE FROM price_points WHERE pair_key LIKE $1`, [`${PAIR_PREFIX}%`])
}

function run(assets: string[], watched: WatchedPair[], network: 'testnet' | 'mainnet' = 'testnet') {
  return computeCorrelation({ network, assets, quote: 'USDC', window: '24h', watched })
}

function cell(body: Awaited<ReturnType<typeof run>>, a: string, b: string) {
  return body.pairs.find(p => p.assetA === a && p.assetB === b)!
}

describe.skipIf(!runDbTests)('GET /correlation SQL against Postgres', () => {
  beforeEach(clearFixtures)

  afterAll(async () => {
    await clearFixtures()
    await pgPool.end()
  })

  it('prices both assets in the quote, inverting the pair stored quote-first, and correlates bucket-close returns', async () => {
    await insert([...xlmRows(), ...eurcRows({ source: 'AMM' })])

    const body = await run(['XLM', 'EURC'], [XLM_USDC, USDC_EURC])

    expect(body.matrix.XLM.EURC).toBe(EXPECTED_R)
    expect(cell(body, 'XLM', 'EURC')).toMatchObject({ status: 'computed', reason: null, sampleCount: 4 })
    expect(cell(body, 'XLM', 'EURC').provenance.venues).toEqual(['AMM', 'SDEX'])
  })

  it('pairs only returns over the same interval when one asset skips a bucket', async () => {
    // EURC has no trade in bucket 2, so its bucket-3 return spans two buckets.
    await insert([...xlmRows(), ...eurcRows().filter(r => r.bucket !== 2)])

    const body = await run(['XLM', 'EURC'], [XLM_USDC, USDC_EURC])

    // Aligned one-bucket returns remain only at buckets 1 and 4.
    expect(body.sampleCounts.XLM.EURC).toBe(2)
    expect(cell(body, 'XLM', 'EURC')).toMatchObject({ coefficient: null, reason: 'insufficient_overlap' })
  })

  it('matches a mixed-case stored code (yXLM) from an upper-cased request', async () => {
    await insert([...xlmRows(), ...series(YXLM_USDC.pairKey, 'yXLM', 'USDC', XLM_CLOSES)])

    const body = await run(['YXLM', 'XLM'], [YXLM_USDC, XLM_USDC])

    expect(body.unquotedAssets).toEqual([])
    // Identical return series.
    expect(body.matrix.YXLM.XLM).toBe(1)
    expect(body.sampleCounts.YXLM.XLM).toBe(4)
  })

  it('never pools in a pair that shares the codes but is not the resolved pair_key', async () => {
    await insert([
      ...xlmRows(),
      ...eurcRows(),
      // Wild prices on another USDC issuer's XLM pair, in the same buckets.
      ...series(XLM_OTHER_USDC_KEY, 'XLM', 'USDC', [5, 0.2, 9, 0.1, 7]),
    ])

    const body = await run(['XLM', 'EURC'], [XLM_USDC, USDC_EURC])

    expect(body.matrix.XLM.EURC).toBe(EXPECTED_R)
  })

  it('reads only the requested network', async () => {
    await insert([...xlmRows({ network: 'mainnet' }), ...eurcRows({ network: 'mainnet' })])

    const testnet = await run(['XLM', 'EURC'], [XLM_USDC, USDC_EURC], 'testnet')
    expect(cell(testnet, 'XLM', 'EURC')).toMatchObject({ coefficient: null, reason: 'no_data_in_window' })

    const mainnet = await run(['XLM', 'EURC'], [XLM_USDC, USDC_EURC], 'mainnet')
    expect(mainnet.matrix.XLM.EURC).toBe(EXPECTED_R)
  })
})
