import { Queue, Worker } from 'bullmq'
import { DEFAULT_JOB_OPTIONS } from './jobOptions'
// Partition DDL waits on table locks; longRunningDb keeps the pool-wide
// statement_timeout from cancelling it (see src/db.ts).
import { longRunningDb } from '../db'
import { activeNetwork } from '../config'
import {
  ensurePricePointsPartitions,
  dropExpiredPricePointsPartitions,
  PRICE_POINTS_RETENTION_DAYS,
  DEFAULT_PRECREATE_DAYS,
  type PartitionCreationResult,
  type PartitionRetentionResult,
} from '../partitioning/pricePoints'

export { PRICE_POINTS_RETENTION_DAYS }
import { createLogger } from '../logger'
import { runJob } from './jobMetrics'
import { scheduleRetentionJob } from './scheduleRetentionJob'
import { getEnvironment } from '../environment'

const log = createLogger('job:price-points-partition')

const QUEUE_NAME = `${activeNetwork}:price-points-partition`

// PRICE_POINTS_RETENTION_DAYS is parsed and validated once, in
// src/partitioning/pricePoints.ts, and shared with the retention job (#754).

const precreateDaysRaw = getEnvironment().PRICE_POINTS_PRECREATE_DAYS
export const PRICE_POINTS_PRECREATE_DAYS = precreateDaysRaw
  ? parseInt(precreateDaysRaw, 10)
  : DEFAULT_PRECREATE_DAYS

export const PRICE_POINTS_DROP_EXPIRED = getEnvironment().PRICE_POINTS_DROP_EXPIRED === 'true'

/**
 * How long startup waits for today's partition before starting ingesters.
 *
 * This is the one maintenance step whose result is needed before any ingester
 * writes, so it is bounded rather than awaited indefinitely: a lock or a wedged
 * database must not keep the whole service out of rotation.
 */
export const BOOT_PARTITION_TIMEOUT_MS = 10_000

function redisConnection() {
  const url = getEnvironment().REDIS_URL
  if (url) return { url }
  return { host: 'localhost', port: 6379 }
}

export function createPricePointsPartitionQueue() {
  // DEFAULT_JOB_OPTIONS: one pinned attempt, and finished jobs
  // trimmed to a bounded recent count (#695). See ./jobOptions.ts.
  return new Queue(QUEUE_NAME, {
    connection: redisConnection(),
    defaultJobOptions: DEFAULT_JOB_OPTIONS,
  })
}

export interface PartitionMaintenanceResult {
  created: string[]
  existing: string[]
  dropped: string[]
  retained: string[]
  /** Expired partitions kept because they still hold un-pruned raw rows. */
  retainedWithRows: string[]
}

/**
 * Creates the partitions ingesters need immediately: today's, plus yesterday's
 * for a sample that lands just after midnight. The rest of the pre-creation
 * window is left to the background maintenance pass.
 *
 * Bounded by `timeoutMs`. On timeout or error it logs and returns null rather
 * than rejecting: startup stays forgiving, the background pass retries, and a
 * missing partition surfaces through ingester restarts and `/status` instead of
 * a process that never becomes ready.
 */
export async function ensureTodaysPricePointsPartition(
  timeoutMs: number = BOOT_PARTITION_TIMEOUT_MS,
): Promise<PartitionCreationResult | null> {
  let timer: NodeJS.Timeout | undefined
  try {
    const result = await Promise.race([
      ensurePricePointsPartitions(longRunningDb, { precreateDays: 0, daysBack: 1 }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`price_points boot partition creation timed out after ${timeoutMs}ms`)),
          timeoutMs,
        )
        timer.unref?.()
      }),
    ])
    if (result.created.length > 0) {
      log.info({ count: result.created.length, partitions: result.created }, 'created boot price_points partitions')
    }
    return result
  } catch (err) {
    log.error({ err }, 'boot price_points partition creation failed; starting ingesters anyway')
    return null
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Runs partition maintenance for price_points:
 * 1. Automatically creates future daily partitions ahead of need (precreateDays).
 * 2. Opt-in drops expired partitions older than the retention threshold using DROP TABLE
 *    when dropExpired is enabled (defaults to PRICE_POINTS_DROP_EXPIRED, which is false by default).
 *    Only empty partitions are dropped: one that still holds raw rows is
 *    retained and logged, because those rows cannot be proven rolled up (#754).
 *
 * Single-flight: the boot pass runs this in the background while the immediate
 * scheduled job starts, so a second caller joins the run in progress rather
 * than issuing the same DDL twice.
 */
let maintenanceInFlight: Promise<PartitionMaintenanceResult> | null = null

export function runPricePointsMaintenance(
  retentionDays: number = PRICE_POINTS_RETENTION_DAYS,
  precreateDays: number = PRICE_POINTS_PRECREATE_DAYS,
  dropExpired: boolean = PRICE_POINTS_DROP_EXPIRED
): Promise<PartitionMaintenanceResult> {
  if (maintenanceInFlight) return maintenanceInFlight

  maintenanceInFlight = runPricePointsMaintenanceOnce(retentionDays, precreateDays, dropExpired).finally(() => {
    maintenanceInFlight = null
  })
  return maintenanceInFlight
}

async function runPricePointsMaintenanceOnce(
  retentionDays: number,
  precreateDays: number,
  dropExpired: boolean,
): Promise<PartitionMaintenanceResult> {
  // Recorded here, so both the queue worker below and the in-process
  // fallback timer in src/index.ts (safeMaintainPartitions) report the
  // same run — wrapping in either caller would double-count it. Partition
  // maintenance is one global run, not one per network (partitions are cut
  // by timestamp across all networks), so it is labelled with the active
  // network its queue is pinned to, matching QUEUE_NAME above.
  return runJob('price-points-partition', activeNetwork, async () => {
    const creationRes: PartitionCreationResult = await ensurePricePointsPartitions(longRunningDb, {
      precreateDays,
      daysBack: 1, // ensure today and yesterday are guaranteed
    })

    let retentionRes: PartitionRetentionResult = {
      dropped: [],
      retained: [],
      retainedWithRows: [],
    }
    if (dropExpired) {
      retentionRes = await dropExpiredPricePointsPartitions(
        longRunningDb,
        retentionDays
      )
      if (retentionRes.retainedWithRows.length > 0) {
        log.warn(
          {
            count: retentionRes.retainedWithRows.length,
            partitions: retentionRes.retainedWithRows,
            retentionDays,
          },
          'refused to drop expired price_points partitions that still hold raw rows; ' +
            'enable PRICE_POINTS_RETENTION_ENABLED so rows are rolled up and pruned first'
        )
      }
    }

    return {
      created: creationRes.created,
      existing: creationRes.existing,
      dropped: retentionRes.dropped,
      retained: retentionRes.retained,
      retainedWithRows: retentionRes.retainedWithRows,
    }
  })
}

export function startPricePointsPartitionWorker() {
  const worker = new Worker(
    QUEUE_NAME,
    async () => {
      // No try/catch: runJob() inside runPricePointsMaintenance() already
      // records the failure, and this handler must reject so BullMQ stores
      // the job as failed (worker.on('failed') below can then fire).
      const result = await runPricePointsMaintenance()
      if (result.created.length > 0) {
        log.info({ count: result.created.length, partitions: result.created }, 'pre-created price_points partitions')
      }
      if (result.dropped.length > 0) {
        log.info(
          { count: result.dropped.length, partitions: result.dropped, retentionDays: PRICE_POINTS_RETENTION_DAYS },
          'dropped expired price_points partitions',
        )
      }
    },
    { connection: redisConnection(), concurrency: 1 }
  )

  worker.on('failed', (_job, err) => {
    log.error({ err }, 'price_points partition job failed')
  })

  return worker
}

/** Schedules partition maintenance to run every hour and once immediately on startup */
export async function schedulePricePointsPartitionMaintenance(queue: Queue) {
  await scheduleRetentionJob(queue, { jobName: 'maintain', jobId: 'price-points-partition:maintain' })
}
