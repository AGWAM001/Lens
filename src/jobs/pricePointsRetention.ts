import { Queue, Worker } from 'bullmq'
import { DEFAULT_JOB_OPTIONS } from './jobOptions'
// Retention is deliberate long work: longRunningDb runs each statement with
// DB_LONG_RUNNING_STATEMENT_TIMEOUT_MS (default: no limit) instead of the
// pool-wide DB_STATEMENT_TIMEOUT_MS that guards request traffic.
import { longRunningDb } from '../db'
import { activeNetwork, type NetworkName } from '../config'
import { getEnabledNetworks } from '../network/enabledNetworks'
import {
  price_points_pruned_total,
  price_points_rolled_up_total,
} from '../metrics'
import { createLogger } from '../logger'
import { runJob, recordJobRowsDeleted } from './jobMetrics'
import { scheduleRetentionJob } from './scheduleRetentionJob'
import { PRICE_POINTS_RETENTION_DAYS } from '../partitioning/pricePoints'
import { getEnvironment } from '../environment'

export { PRICE_POINTS_RETENTION_DAYS }

const log = createLogger('job:price-points-retention')

const QUEUE_NAME = `${activeNetwork}:price-points-retention`

/**
 * Retention window for raw price_points.
 *
 * Defaults to 30 days.
 *
 * Reasoning:
 * 1. Downstream volume endpoints (e.g. GET /volumes/:asset?window=30d) inspect
 *    raw price_points over windows up to 30 days. Pruning points younger than
 *    30 days would break 30-day volume calculations.
 * 2. 30 days aligns with SNAPSHOT_RETENTION_DAYS (30 days) across the service.
 * 3. Supabase storage limits: ingesters write tick-by-tick across all pairs,
 *    venues, and networks. Without retention, price_points grows without bound,
 *    risking table bloat and writes failing across Lens and sibling services.
 *    Points older than 30 days are rolled into 1-hour price_aggregates before
 *    deletion, preserving historical OHLCV, VWAP, venue volume breakdown, and
 *    trade count permanently while reclaiming >99% of storage.
 */
// The window itself is parsed and validated once, in
// src/partitioning/pricePoints.ts, and shared with the partition job (#754).

/**
 * Opt-in switch for the whole job (#754). Off by default: this job deletes
 * raw rows, so turning it on must be an operator's decision — see
 * docs/RUNBOOK.md for what to check first. `src/index.ts` starts the queue
 * worker (and its in-process fallback) only when this is exactly `true`.
 */
export const PRICE_POINTS_RETENTION_ENABLED =
  getEnvironment().PRICE_POINTS_RETENTION_ENABLED === 'true'

/** Maximum rows removed by one database statement during a retention run. */
export const PRICE_POINTS_PRUNE_BATCH_SIZE = Number(getEnvironment().PRICE_POINTS_PRUNE_BATCH_SIZE ?? 1_000)

/** Default pause in milliseconds between deletion batches to yield database locks. */
export const DEFAULT_PRUNE_PAUSE_MS = 50

export interface PricePointsPruneProgress {
  network: NetworkName
  batch: number
  batchRows: number
  totalPruned: number
}

export interface PricePointsPruneResult {
  network: NetworkName
  rolledUp: number
  pruned: number
  batches: number
}

function redisConnection() {
  const url = getEnvironment().REDIS_URL
  if (url) return { url }
  return { host: 'localhost', port: 6379 }
}

export function createPricePointsRetentionQueue() {
  // DEFAULT_JOB_OPTIONS: one pinned attempt, and finished jobs
  // trimmed to a bounded recent count (#695). See ./jobOptions.ts.
  return new Queue(QUEUE_NAME, {
    connection: redisConnection(),
    defaultJobOptions: DEFAULT_JOB_OPTIONS,
  })
}

const HOUR_MS = 60 * 60 * 1_000
const DAY_MS = 24 * HOUR_MS

/**
 * The one cutoff for a retention run (#753): `retentionDays` before `nowMs`,
 * floored to the start of its (UTC) hour.
 *
 * Flooring is what makes a bucket roll up whole or not at all. With a moving
 * cutoff such as 10:30, the 10:00 bucket's first half is rolled up and
 * deleted in one run and its second half overwrites that aggregate in the
 * next, losing the first half's volume, VWAP, trade count and open price.
 * With the cutoff floored to 10:00, every row in the 10:00 bucket is at or
 * after the cutoff and stays raw until a later run's cutoff passes 11:00,
 * when the whole hour is rolled up in one statement. A row exactly at the
 * cutoff is likewise retained (`timestamp < cutoff`, never `<=`).
 *
 * Computed once per run in code and passed as a bound parameter to both the
 * roll-up and every delete batch, so the deletes can never evaluate a later
 * `NOW()` and remove a row the roll-up never saw.
 */
export function hourFlooredRetentionCutoff(
  retentionDays: number,
  nowMs: number = Date.now()
): Date {
  if (!Number.isFinite(retentionDays) || retentionDays < 0) {
    throw new RangeError('Retention days must be a non-negative number')
  }
  return new Date(Math.floor((nowMs - retentionDays * DAY_MS) / HOUR_MS) * HOUR_MS)
}

/**
 * Rolls up raw price_points older than `retentionDays` into 1-hour buckets in
 * `price_aggregates` before they are pruned.
 *
 * Every query leads with the `network` predicate to leverage indexes and ensure
 * testnet and mainnet points are never blended into the same aggregate bucket.
 * Uses exact numeric arithmetic so decimal precision is never degraded.
 *
 * Returns the count of raw points rolled up and aggregate buckets created/updated.
 */
export async function rollupOldPricePoints(
  retentionDays: number = PRICE_POINTS_RETENTION_DAYS,
  network: NetworkName = activeNetwork
): Promise<{ rawCount: number; aggregateCount: number }> {
  return rollupPricePointsBefore(network, hourFlooredRetentionCutoff(retentionDays))
}

async function rollupPricePointsBefore(
  network: NetworkName,
  cutoff: Date
): Promise<{ rawCount: number; aggregateCount: number }> {
  // Repeat safety (#753): the upsert recomputes a whole bucket from its raw
  // rows rather than incrementing the stored aggregate, so re-running it
  // over the same raw set writes the same values, and re-running after the
  // raw rows are deleted selects nothing and changes nothing. The one case
  // recomputation alone cannot handle is a run that failed halfway through
  // the delete batches: the next run would see only the undeleted remainder
  // of a bucket and overwrite the stored aggregate with that partial set.
  // The WHERE on DO UPDATE therefore refuses to replace a bucket with a
  // smaller set — fewer trades or less volume than it already holds — so a
  // partial remainder (or a late-arriving subset of an already-rolled hour)
  // leaves the stored aggregate standing while its raw rows are pruned. A
  // set at least as large as the stored one still updates, which is what
  // lets a complete hour correct an aggregate another writer left behind.
  // The size check only protects rows this roll-up wrote. aggregateRefresh.ts
  // also writes a '1h' row under the minute hh:00, holding the 60 minutes
  // before it and no venue split (sdex_volume and amm_volume stay 0). Such a
  // row is always replaced, however large it is.
  const result = await longRunningDb.query(
    `WITH points_to_rollup AS (
       SELECT network, pair_key, date_trunc('hour', timestamp) AS bucket,
              price::numeric AS price, base_volume::numeric AS base_volume,
              source, timestamp
       FROM price_points
       WHERE network = $1 AND timestamp < $2
     ),
     inserted AS (
       INSERT INTO price_aggregates (
         network, pair_key, "window", bucket,
         vwap, sdex_vwap, amm_vwap,
         volume, sdex_volume, amm_volume,
         trade_count, open_price, close_price, high_price, low_price
       )
       SELECT
         network,
         pair_key,
         '1h' AS "window",
         bucket,
         COALESCE(
           SUM(price * base_volume) / NULLIF(SUM(base_volume), 0::numeric),
           AVG(price)
         ) AS vwap,
         SUM(CASE WHEN source = 'SDEX' THEN price * base_volume ELSE 0::numeric END) / NULLIF(SUM(CASE WHEN source = 'SDEX' THEN base_volume ELSE 0::numeric END), 0::numeric) AS sdex_vwap,
         SUM(CASE WHEN source != 'SDEX' THEN price * base_volume ELSE 0::numeric END) / NULLIF(SUM(CASE WHEN source != 'SDEX' THEN base_volume ELSE 0::numeric END), 0::numeric) AS amm_vwap,
         COALESCE(SUM(base_volume), 0::numeric) AS volume,
         COALESCE(SUM(CASE WHEN source = 'SDEX' THEN base_volume ELSE 0::numeric END), 0::numeric) AS sdex_volume,
         COALESCE(SUM(CASE WHEN source != 'SDEX' THEN base_volume ELSE 0::numeric END), 0::numeric) AS amm_volume,
         COUNT(*)::int AS trade_count,
         (ARRAY_AGG(price ORDER BY timestamp ASC))[1] AS open_price,
         (ARRAY_AGG(price ORDER BY timestamp DESC))[1] AS close_price,
         MAX(price) AS high_price,
         MIN(price) AS low_price
       FROM points_to_rollup
       GROUP BY network, pair_key, bucket
       ON CONFLICT (network, pair_key, "window", bucket) DO UPDATE SET
         vwap = EXCLUDED.vwap,
         sdex_vwap = COALESCE(EXCLUDED.sdex_vwap, price_aggregates.sdex_vwap),
         amm_vwap = COALESCE(EXCLUDED.amm_vwap, price_aggregates.amm_vwap),
         volume = EXCLUDED.volume,
         sdex_volume = COALESCE(EXCLUDED.sdex_volume, price_aggregates.sdex_volume),
         amm_volume = COALESCE(EXCLUDED.amm_volume, price_aggregates.amm_volume),
         trade_count = EXCLUDED.trade_count,
         open_price = COALESCE(EXCLUDED.open_price, price_aggregates.open_price),
         close_price = COALESCE(EXCLUDED.close_price, price_aggregates.close_price),
         high_price = GREATEST(EXCLUDED.high_price, price_aggregates.high_price),
         low_price = LEAST(EXCLUDED.low_price, price_aggregates.low_price)
       WHERE EXCLUDED.trade_count >= COALESCE(price_aggregates.trade_count, 0)
         AND EXCLUDED.volume >= COALESCE(price_aggregates.volume, 0::numeric)
          OR COALESCE(price_aggregates.sdex_volume, 0::numeric)
               + COALESCE(price_aggregates.amm_volume, 0::numeric)
             <> COALESCE(price_aggregates.volume, 0::numeric)
       RETURNING 1
     )
     SELECT
       (SELECT COUNT(*) FROM points_to_rollup)::int AS raw_count,
       (SELECT COUNT(*) FROM inserted)::int AS aggregate_count`,
    [network, cutoff]
  )

  const row = result.rows[0]
  const rawCount = Number(row?.raw_count ?? 0)
  const aggregateCount = Number(row?.aggregate_count ?? 0)

  if (rawCount > 0) {
    price_points_rolled_up_total.inc({ network }, rawCount)
    log.info(
      { network, rawCount, aggregateCount },
      'rolled up raw price points into aggregate buckets'
    )
  }

  return { rawCount, aggregateCount }
}

/**
 * Prunes raw price_points older than `retentionDays` in bounded batches.
 *
 * CRITICAL: Points are rolled into price_aggregates BEFORE any deletion occurs.
 * If the rollup fails, deletion is aborted immediately to protect history.
 *
 * Deletion is executed in bounded batches using `FOR UPDATE SKIP LOCKED` and
 * yields between batches to prevent holding prolonged locks on the table.
 *
 * Deleted rows and rolled up rows are exported to Prometheus metrics.
 */
export async function pruneOldPricePoints(
  retentionDays: number = PRICE_POINTS_RETENTION_DAYS,
  network: NetworkName = activeNetwork,
  batchSize: number = PRICE_POINTS_PRUNE_BATCH_SIZE,
  pauseMs: number = DEFAULT_PRUNE_PAUSE_MS,
  onProgress?: (progress: PricePointsPruneProgress) => void,
  yieldFn?: () => Promise<void>
): Promise<PricePointsPruneResult> {
  if (!Number.isSafeInteger(batchSize) || batchSize <= 0) {
    throw new RangeError('Price points prune batch size must be a positive integer')
  }
  if (!Number.isFinite(retentionDays) || retentionDays < 0) {
    throw new RangeError('Retention days must be a non-negative number')
  }

  // One hour-floored cutoff for the whole run (#753), shared by the roll-up
  // and every delete batch below: a bucket is rolled up whole, and no batch
  // can delete a row that crossed a later, separately evaluated cutoff
  // without having been rolled up first.
  const cutoff = hourFlooredRetentionCutoff(retentionDays)

  // 1. Roll up raw points before pruning — history is the product!
  const { rawCount } = await rollupPricePointsBefore(network, cutoff)

  // 2. Delete raw points in bounded batches, yielding between batches.
  let totalPruned = 0
  let batchNumber = 0

  while (true) {
    // price_points can be partitioned by day, and a ctid is unique only inside
    // one partition. Without tableoid the delete also removes the rows at the
    // same position in every other partition, today's included.
    const result = await longRunningDb.query(
      `WITH batch AS (
         SELECT tableoid AS part, ctid
         FROM price_points
         WHERE network = $1 AND timestamp < $2
         ORDER BY timestamp
         LIMIT $3
         FOR UPDATE SKIP LOCKED
       )
       DELETE FROM price_points AS points
       USING batch
       WHERE points.tableoid = batch.part AND points.ctid = batch.ctid`,
      [network, cutoff, batchSize]
    )

    const pruned = result.rowCount ?? 0
    if (pruned === 0) break

    totalPruned += pruned
    batchNumber += 1
    price_points_pruned_total.inc({ network }, pruned)
    recordJobRowsDeleted('price-points-retention', network, pruned)

    log.info(
      { network, batch: batchNumber, batchRows: pruned, totalPruned },
      'pruned a batch of raw price points'
    )
    onProgress?.({ network, batch: batchNumber, batchRows: pruned, totalPruned })

    // Yield / pause between database batches to let concurrent queries proceed.
    if (yieldFn) {
      await yieldFn()
    } else if (pauseMs > 0) {
      await new Promise<void>(resolve => setTimeout(resolve, pauseMs))
    } else {
      await new Promise<void>(resolve => setImmediate(resolve))
    }
  }

  return {
    network,
    rolledUp: rawCount,
    pruned: totalPruned,
    batches: batchNumber,
  }
}

/**
 * Prunes every network in `getEnabledNetworks()` and returns the results per network.
 * A failure on one network does not abort pruning on the others; failures are
 * collected and thrown together as an AggregateError once all networks have been tried.
 */
export async function pruneAllNetworks(
  retentionDays: number = PRICE_POINTS_RETENTION_DAYS
): Promise<Partial<Record<NetworkName, PricePointsPruneResult>>> {
  const results: Partial<Record<NetworkName, PricePointsPruneResult>> = {}
  const errors: Error[] = []

  for (const network of getEnabledNetworks()) {
    try {
      // Recorded per network, here, so both the queue worker below and any
      // in-process caller report the same run — wrapping in a caller would
      // double-count it.
      results[network] = await runJob('price-points-retention', network, () =>
        pruneOldPricePoints(retentionDays, network)
      )
    } catch (err) {
      errors.push(new Error(`${network}: ${(err as Error).message}`))
    }
  }

  if (errors.length > 0) {
    throw new AggregateError(errors, errors.map(e => e.message).join('; '))
  }

  return results
}

export function startPricePointsRetentionWorker() {
  const worker = new Worker(
    QUEUE_NAME,
    async () => {
      // No try/catch: runJob() inside pruneAllNetworks() already records
      // the failure per network, and this handler must reject so BullMQ
      // stores the job as failed (worker.on('failed') below can then fire).
      const results = await pruneAllNetworks()
      for (const [network, res] of Object.entries(results)) {
        if (res && (res.pruned > 0 || res.rolledUp > 0)) {
          log.info(
            { network, rolledUp: res.rolledUp, pruned: res.pruned, retentionDays: PRICE_POINTS_RETENTION_DAYS },
            'retention run complete'
          )
        }
      }
    },
    { connection: redisConnection(), concurrency: 1 }
  )

  worker.on('failed', (_job, err) => {
    log.error({ err }, 'retention job failed')
  })

  return worker
}

/** Schedules the retention prune to run hourly (and once on startup). */
export async function schedulePricePointsRetention(queue: Queue) {
  await scheduleRetentionJob(queue, { jobName: 'prune', jobId: 'price-points-retention:prune' })
}
