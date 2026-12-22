import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import { pgPool } from '../db'
import { readAmmPools } from '../routes/book'

/**
 * Runs BOOK_AMM_POOLS_SQL against a real, migrated Postgres (#762). The unit
 * suite asserts the SQL text (LATERAL LIMIT 1 probe, bounded pool-id lookup,
 * no DISTINCT ON); this one proves what it returns: a pool with several
 * snapshots contributes only its newest reserves, a pair that has gone
 * entirely quiet is still found, and a single dormant pool is bounded out
 * exactly as the query comment states.
 *
 * Opt-in, like correlation.pg.test.ts: set LENS_DB_TESTS=1 and point
 * DATABASE_URL at a THROWAWAY database. CI runs it in the "Migration drift &
 * deploy" job. Every fixture row carries the PAIR_PREFIX pair_key or
 * POOL_PREFIX pool_id and only those rows are deleted.
 */
const runDbTests = process.env.LENS_DB_TESTS === '1'

const PAIR_PREFIX = 'book-test-'
const POOL_PREFIX = 'book-test-pool-'
const PAIR_KEY = `${PAIR_PREFIX}USDC/XLM`

let seq = 0

async function insertPoint(pool: string, daysAgo: number, opts: { network?: string; source?: string; pairKey?: string } = {}): Promise<void> {
  seq += 1
  await pgPool.query(
    `INSERT INTO price_points
       (id, network, asset_a, asset_b, pair_key, source, pool_id, price, base_volume, counter_volume, ledger, timestamp, observed_at)
     VALUES ($1, $2, 'XLM', 'USDC', $3, $4, $5, 1, 0, 0, 1,
             NOW() - make_interval(days => $6), NOW() - make_interval(days => $6))`,
    [`${PAIR_PREFIX}point-${seq}`, opts.network ?? 'testnet', opts.pairKey ?? PAIR_KEY, opts.source ?? 'AMM', POOL_PREFIX + pool, daysAgo],
  )
}

async function insertSnapshot(pool: string, reserveA: number, reserveB: number, hoursAgo: number, network = 'testnet'): Promise<void> {
  seq += 1
  await pgPool.query(
    `INSERT INTO pool_snapshots
       (id, network, pool_id, asset_a, asset_b, reserve_a, reserve_b, spot_price, fee_bp, ledger, timestamp)
     VALUES ($1, $2, $3, 'XLM', 'USDC', $4, $5, 1, 30, 1, NOW() - make_interval(hours => $6))`,
    [`${PAIR_PREFIX}snap-${seq}`, network, POOL_PREFIX + pool, reserveA, reserveB, hoursAgo],
  )
}

async function clearFixtures(): Promise<void> {
  await pgPool.query(`DELETE FROM price_points WHERE pair_key LIKE $1`, [`${PAIR_PREFIX}%`])
  await pgPool.query(`DELETE FROM pool_snapshots WHERE pool_id LIKE $1`, [`${POOL_PREFIX}%`])
}

describe.skipIf(!runDbTests)('GET /book AMM pools SQL against Postgres (#762)', () => {
  beforeEach(clearFixtures)

  afterAll(async () => {
    await clearFixtures()
    await pgPool.end()
  })

  it("contributes only a pool's newest reserves, one row per pool", async () => {
    await insertPoint('a', 0)
    await insertPoint('b', 0)
    // Pool a has three snapshots; only the newest (300/600) may contribute.
    await insertSnapshot('a', 100, 200, 3)
    await insertSnapshot('a', 999, 999, 2)
    await insertSnapshot('a', 300, 600, 1)
    await insertSnapshot('b', 50, 50, 1)
    // Decoys: same pool id on the other network, a pool known only from an
    // SDEX point, and a known pool with no snapshot at all.
    await insertSnapshot('a', 777, 777, 0, 'mainnet')
    await insertPoint('sdex-only', 0, { source: 'SDEX' })
    await insertSnapshot('sdex-only', 1, 1, 0)
    await insertPoint('no-snapshot', 0)

    const rows = await readAmmPools(PAIR_KEY, 'testnet')

    expect(rows.map(r => r.pool_id)).toEqual([POOL_PREFIX + 'a', POOL_PREFIX + 'b'])
    expect(Number(rows[0].reserve_a)).toBe(300)
    expect(Number(rows[0].reserve_b)).toBe(600)
    expect(Number(rows[1].reserve_a)).toBe(50)
  })

  it('still finds a pair that has gone entirely quiet', async () => {
    // No AMM point for 30 days: outside the 7-day window, but these are still
    // the pair's newest points, so the bounded lookup keeps the pool.
    await insertPoint('quiet', 30)
    await insertSnapshot('quiet', 400, 800, 24 * 30)

    const rows = await readAmmPools(PAIR_KEY, 'testnet')

    expect(rows.map(r => r.pool_id)).toEqual([POOL_PREFIX + 'quiet'])
    expect(Number(rows[0].reserve_a)).toBe(400)
  })

  it('bounds out a single dormant pool once newer points fill the lookup', async () => {
    await insertPoint('dormant', 30)
    await insertSnapshot('dormant', 400, 800, 24 * 30)
    await insertSnapshot('busy', 10, 10, 0)
    // 1001 recent AMM points for the busy pool fill the newest-1000 leg, and
    // the dormant pool is outside the 7-day window: it drops out, as stated.
    await pgPool.query(
      `INSERT INTO price_points
         (id, network, asset_a, asset_b, pair_key, source, pool_id, price, base_volume, counter_volume, ledger, timestamp, observed_at)
       SELECT $1 || g, 'testnet', 'XLM', 'USDC', $2, 'AMM', $3, 1, 0, 0, 1, NOW(), NOW()
         FROM generate_series(1, 1001) AS g`,
      [`${PAIR_PREFIX}fill-`, PAIR_KEY, POOL_PREFIX + 'busy'],
    )

    const rows = await readAmmPools(PAIR_KEY, 'testnet')

    expect(rows.map(r => r.pool_id)).toEqual([POOL_PREFIX + 'busy'])
  })
})
