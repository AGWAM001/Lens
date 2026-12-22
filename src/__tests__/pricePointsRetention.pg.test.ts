import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import { pgPool } from '../db'
import { pruneOldPricePoints, rollupOldPricePoints } from '../jobs/pricePointsRetention'

/**
 * Runs the hourly roll-up and prune SQL against a real, migrated Postgres
 * (#753). The mocked unit suite can only assert the exact cutoff parameter;
 * this one proves what the statements do with it: a bucket split across two
 * runs, a repeated run, a run repeated after a halfway delete, and a row
 * that arrives late.
 *
 * Opt-in, like poolSnapshotRetention.pg.test.ts: set LENS_DB_TESTS=1 and
 * point DATABASE_URL at a THROWAWAY database. CI runs it in the "Migration
 * drift & deploy" job. The prune deletes by network and age, not by fixture
 * id, so the suite refuses to run if price_points holds any row older than
 * its fixtures that it did not insert. Every fixture row has a pair_key
 * starting with PAIR_PREFIX and only those rows are cleaned up.
 */
const runDbTests = process.env.LENS_DB_TESTS === '1'

const PAIR_PREFIX = 'retention-753-'
const HOUR_MS = 60 * 60 * 1_000
const DAY_MS = 24 * HOUR_MS

/**
 * Start of the hour bucket under test, about two days ago. Retention values
 * below are derived from absolute instants around this bucket, so the
 * floored cutoff lands exactly where each run needs it whatever minute the
 * suite starts at.
 */
const BUCKET_MS = Math.floor((Date.now() - 49 * HOUR_MS) / HOUR_MS) * HOUR_MS

/** Retention whose unfloored cutoff is 37 minutes into BUCKET_MS's hour. */
function retentionCuttingBucket(): number {
  return (Date.now() - (BUCKET_MS + 37 * 60 * 1_000)) / DAY_MS
}

/** Retention whose floored cutoff is two hours after BUCKET_MS. */
function retentionPastBucket(): number {
  return retentionCuttingBucket() - (2 * HOUR_MS) / DAY_MS
}

let seq = 0

interface Row {
  pairKey: string
  /** Milliseconds offset from BUCKET_MS. */
  atMs: number
  price: string
  volume: string
  source?: string
}

async function insert(rows: Row[]): Promise<void> {
  for (const r of rows) {
    seq += 1
    await pgPool.query(
      `INSERT INTO price_points
         (id, network, asset_a, asset_b, pair_key, source, price, base_volume, counter_volume, ledger, timestamp)
       VALUES ($1, 'testnet', 'XLM', 'USDC', $2, $3, $4::numeric, $5::numeric, $5::numeric, 1, $6)`,
      [
        `${PAIR_PREFIX}${seq}`,
        r.pairKey,
        r.source ?? 'SDEX',
        r.price,
        r.volume,
        new Date(BUCKET_MS + r.atMs),
      ]
    )
  }
}

async function aggregates(pairKey: string) {
  const { rows } = await pgPool.query(
    `SELECT "window", vwap::text AS vwap, sdex_vwap::text AS sdex_vwap, amm_vwap::text AS amm_vwap,
            volume::text AS volume, sdex_volume::text AS sdex_volume, amm_volume::text AS amm_volume,
            trade_count, open_price::text AS open_price, close_price::text AS close_price,
            high_price::text AS high_price, low_price::text AS low_price
       FROM price_aggregates
      WHERE network = 'testnet' AND pair_key = $1
      ORDER BY bucket`,
    [pairKey]
  )
  return rows
}

async function rawCount(pairKey: string): Promise<number> {
  const { rows } = await pgPool.query<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM price_points WHERE network = 'testnet' AND pair_key = $1`,
    [pairKey]
  )
  return rows[0].n
}

async function clearFixtures(): Promise<void> {
  await pgPool.query(`DELETE FROM price_points WHERE pair_key LIKE $1`, [`${PAIR_PREFIX}%`])
  await pgPool.query(`DELETE FROM price_aggregates WHERE pair_key LIKE $1`, [`${PAIR_PREFIX}%`])
}

describe.skipIf(!runDbTests)('price points hourly roll-up against Postgres (#753)', () => {
  beforeAll(async () => {
    // The prune is scoped by network and age only, so any other old testnet
    // row would be rolled up and deleted by these runs.
    const { rows } = await pgPool.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM price_points
        WHERE network = 'testnet' AND pair_key NOT LIKE $1
          AND timestamp < NOW() - interval '2 days'`,
      [`${PAIR_PREFIX}%`]
    )
    if (rows[0].n > 0) {
      throw new Error(
        `price_points has ${rows[0].n} old testnet rows this suite did not create; refusing to prune. ` +
          'Point DATABASE_URL at a throwaway database.'
      )
    }
  })

  beforeEach(clearFixtures)

  afterAll(async () => {
    await clearFixtures()
    await pgPool.end()
  })

  it('rolls a bucket split across two runs up whole, including a late row and the row exactly at the cutoff', async () => {
    const pairKey = `${PAIR_PREFIX}split`
    await insert([
      // The hour before the bucket: complete, rolls up in the first run.
      { pairKey, atMs: -50 * 60 * 1_000, price: '2', volume: '3' },
      { pairKey, atMs: -10 * 60 * 1_000, price: '4', volume: '1', source: 'AMM' },
      // The bucket hour itself. The first run's unfloored cutoff cuts it at
      // +37m; floored to +0, the whole hour — the row exactly at the cutoff
      // included — must stay raw.
      { pairKey, atMs: 0, price: '1', volume: '1' },
      { pairKey, atMs: 10 * 60 * 1_000, price: '2', volume: '3' },
      { pairKey, atMs: 50 * 60 * 1_000, price: '5', volume: '2', source: 'AMM' },
    ])

    const first = await pruneOldPricePoints(retentionCuttingBucket(), 'testnet', 100, 0)
    expect(first.rolledUp).toBe(2)
    expect(first.pruned).toBe(2)
    expect(await rawCount(pairKey)).toBe(3)
    // Only the previous hour's aggregate exists; no partial bucket aggregate.
    expect(await aggregates(pairKey)).toEqual([
      expect.objectContaining({ window: '1h', volume: '4.0000000', trade_count: 2, open_price: '2.000000000000000000' }),
    ])

    // A row for that hour arrives late, after the first run. It joins the
    // still-raw bucket instead of replacing anything.
    await insert([{ pairKey, atMs: 20 * 60 * 1_000, price: '3', volume: '2', source: 'AMM' }])

    // Repeating the same run changes nothing.
    const repeat = await pruneOldPricePoints(retentionCuttingBucket(), 'testnet', 100, 0)
    expect(repeat).toMatchObject({ rolledUp: 0, pruned: 0 })
    expect(await rawCount(pairKey)).toBe(4)
    expect(await aggregates(pairKey)).toHaveLength(1)

    // Once the cutoff passes the whole hour, it rolls up in one statement
    // with the same totals as if it had been processed in a single run:
    // volume 1+3+2+2, VWAP (1+6+6+10)/8, open from the exact-cutoff row.
    const second = await pruneOldPricePoints(retentionPastBucket(), 'testnet', 100, 0)
    expect(second.rolledUp).toBe(4)
    expect(second.pruned).toBe(4)
    expect(await rawCount(pairKey)).toBe(0)

    const rows = await aggregates(pairKey)
    expect(rows).toHaveLength(2)
    expect(rows[1]).toEqual({
      window: '1h',
      vwap: '2.875000000000000000',
      sdex_vwap: '1.750000000000000000',
      amm_vwap: '4.000000000000000000',
      volume: '8.0000000',
      sdex_volume: '4.0000000',
      amm_volume: '4.0000000',
      trade_count: 4,
      open_price: '1.000000000000000000',
      close_price: '5.000000000000000000',
      high_price: '5.000000000000000000',
      low_price: '1.000000000000000000',
    })

    // Running the job twice in a row changes nothing the second time.
    const again = await pruneOldPricePoints(retentionPastBucket(), 'testnet', 100, 0)
    expect(again).toMatchObject({ rolledUp: 0, pruned: 0 })
    expect(await aggregates(pairKey)).toEqual(rows)
  })

  it('does not lose a bucket when a run is repeated after failing halfway through the delete', async () => {
    const pairKey = `${PAIR_PREFIX}partial`
    const at = -5 * HOUR_MS
    await insert([
      { pairKey, atMs: at + 5 * 60 * 1_000, price: '2', volume: '2' },
      { pairKey, atMs: at + 25 * 60 * 1_000, price: '3', volume: '2' },
      { pairKey, atMs: at + 45 * 60 * 1_000, price: '4', volume: '2', source: 'AMM' },
    ])

    // First run rolls the bucket up, then dies partway through deleting:
    // one raw row is gone, the rest remain.
    const rolled = await rollupOldPricePoints(retentionPastBucket(), 'testnet')
    expect(rolled.rawCount).toBe(3)
    const before = await aggregates(pairKey)
    expect(before).toEqual([
      expect.objectContaining({ volume: '6.0000000', trade_count: 3, vwap: '3.000000000000000000' }),
    ])
    await pgPool.query(
      `DELETE FROM price_points WHERE id = (
         SELECT id FROM price_points WHERE pair_key = $1 ORDER BY timestamp LIMIT 1
       )`,
      [pairKey]
    )

    // The repeated run sees only the undeleted remainder. It must not
    // overwrite the stored bucket with that partial set, and it finishes
    // deleting the remainder.
    const rerun = await pruneOldPricePoints(retentionPastBucket(), 'testnet', 100, 0)
    expect(rerun.pruned).toBe(2)
    expect(await rawCount(pairKey)).toBe(0)
    expect(await aggregates(pairKey)).toEqual(before)

    // A single late row for the already-rolled hour likewise cannot replace
    // the bucket with itself.
    await insert([{ pairKey, atMs: at + 55 * 60 * 1_000, price: '100', volume: '1' }])
    const late = await pruneOldPricePoints(retentionPastBucket(), 'testnet', 100, 0)
    expect(late.pruned).toBe(1)
    expect(await rawCount(pairKey)).toBe(0)
    expect(await aggregates(pairKey)).toEqual(before)
  })

  it('replaces a larger row the refresh job left under the same hour key', async () => {
    const pairKey = `${PAIR_PREFIX}refresh`
    const at = -5 * HOUR_MS
    await pgPool.query(
      `INSERT INTO price_aggregates (network, pair_key, "window", bucket, vwap, volume, trade_count)
       VALUES ('testnet', $1, '1h', $2, 9, 100, 50)`,
      [pairKey, new Date(BUCKET_MS + at)]
    )
    await insert([
      { pairKey, atMs: at + 5 * 60 * 1_000, price: '2', volume: '2' },
      { pairKey, atMs: at + 25 * 60 * 1_000, price: '3', volume: '2', source: 'AMM' },
    ])
    const run = await pruneOldPricePoints(retentionPastBucket(), 'testnet', 100, 0)
    expect(run).toMatchObject({ rolledUp: 2, pruned: 2 })
    expect(await aggregates(pairKey)).toEqual([
      expect.objectContaining({ volume: '4.0000000', trade_count: 2, vwap: '2.500000000000000000' }),
    ])
  })
})
