import { Queue, Worker } from 'bullmq'
import { DEFAULT_JOB_OPTIONS } from './jobOptions'
// Retention is deliberate long work: longRunningDb runs each statement with
// DB_LONG_RUNNING_STATEMENT_TIMEOUT_MS (default: no limit) instead of the
// pool-wide DB_STATEMENT_TIMEOUT_MS that guards request traffic.
import { longRunningDb } from '../db'
import { activeNetwork, type NetworkName } from '../config'
import { getEnabledNetworks } from '../network/enabledNetworks'
import { createLogger } from '../logger'
import { runJob, recordJobRowsDeleted } from './jobMetrics'
import { RETENTION_JOB_INTERVAL_MS, scheduleRetentionJob } from './scheduleRetentionJob'
import { getEnvironment } from '../environment'

const log = createLogger('job:oracle-retention')

const QUEUE_NAME = `${activeNetwork}:oracle-retention`

function redisConnection() {
  const url = getEnvironment().REDIS_URL
  if (url) return { url }
  return { host: 'localhost', port: 6379 }
}

/** Oracle comparisons older than this many days are pruned by retention. */
export const ORACLE_COMPARISON_RETENTION_DAYS = 30
/** Maximum rows removed by one database statement during a retention run. */
export const ORACLE_COMPARISON_PRUNE_BATCH_SIZE = Number(
  getEnvironment().ORACLE_COMPARISON_PRUNE_BATCH_SIZE ?? 1_000
)

export interface OraclePruneProgress {
  network: NetworkName
  batch: number
  batchRows: number
  totalPruned: number
}

/**
 * Deletes one network's old oracle_comparisons rows in bounded batches.
 * Locked rows are skipped to avoid contending with concurrent writes.
 * Returns the total number of rows pruned.
 */
export async function pruneOldOracleComparisons(
  retentionDays: number = ORACLE_COMPARISON_RETENTION_DAYS,
  network: NetworkName = activeNetwork,
  batchSize: number = ORACLE_COMPARISON_PRUNE_BATCH_SIZE,
  onProgress?: (progress: OraclePruneProgress) => void
): Promise<number> {
  if (!Number.isSafeInteger(batchSize) || batchSize <= 0) {
    throw new RangeError('Oracle comparison prune batch size must be a positive integer')
  }

  let totalPruned = 0
  let batchNumber = 0

  while (true) {
    const result = await longRunningDb.query(
      `WITH batch AS (
         SELECT ctid
         FROM oracle_comparisons
         WHERE network = $1 AND timestamp < NOW() - ($2 || ' days')::interval
         ORDER BY timestamp
         LIMIT $3
         FOR UPDATE SKIP LOCKED
       )
       DELETE FROM oracle_comparisons AS oc
       USING batch
       WHERE oc.ctid = batch.ctid`,
      [network, retentionDays, batchSize]
    )
    const pruned = result.rowCount ?? 0
    if (pruned === 0) break

    totalPruned += pruned
    batchNumber += 1
    recordJobRowsDeleted('oracle-retention', network, pruned)
    log.info(
      { network, batch: batchNumber, rows: pruned, total: totalPruned },
      'pruned oracle comparisons retention batch'
    )
    onProgress?.({ network, batch: batchNumber, batchRows: pruned, totalPruned })

    await new Promise<void>(resolve => setImmediate(resolve))
  }

  return totalPruned
}

/**
 * Prunes oracle comparisons across all enabled networks.
 *
 * Single-flight: the boot pass and the immediate scheduled run would otherwise
 * drain the same table at once. A second caller joins the run in progress.
 */
let pruneInFlight: Promise<Partial<Record<NetworkName, number>>> | null = null

export function pruneAllNetworksOracleComparisons(
  retentionDays: number = ORACLE_COMPARISON_RETENTION_DAYS
): Promise<Partial<Record<NetworkName, number>>> {
  if (pruneInFlight) return pruneInFlight

  pruneInFlight = pruneAllNetworksOracleComparisonsOnce(retentionDays).finally(() => {
    pruneInFlight = null
  })
  return pruneInFlight
}

async function pruneAllNetworksOracleComparisonsOnce(
  retentionDays: number
): Promise<Partial<Record<NetworkName, number>>> {
  const counts: Partial<Record<NetworkName, number>> = {}
  const errors: Error[] = []
  for (const network of getEnabledNetworks()) {
    try {
      // Recorded per network, here, so both the queue worker below and any
      // in-process caller report the same run — wrapping in a caller would
      // double-count it.
      counts[network] = await runJob('oracle-retention', network, () =>
        pruneOldOracleComparisons(retentionDays, network)
      )
    } catch (err) {
      errors.push(new Error(`${network}: ${(err as Error).message}`))
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, errors.map(e => e.message).join('; '))
  }
  return counts
}

export function createOracleRetentionQueue() {
  // DEFAULT_JOB_OPTIONS: one pinned attempt, and finished jobs
  // trimmed to a bounded recent count (#695). See ./jobOptions.ts.
  return new Queue(QUEUE_NAME, {
    connection: redisConnection(),
    defaultJobOptions: DEFAULT_JOB_OPTIONS,
  })
}

export function startOracleRetentionWorker() {
  const worker = new Worker(
    QUEUE_NAME,
    async () => {
      // No try/catch: runJob() inside pruneAllNetworksOracleComparisons()
      // already records the failure per network, and this handler must
      // reject so BullMQ stores the job as failed (worker.on('failed')
      // below can then fire).
      const counts = await pruneAllNetworksOracleComparisons()
      for (const [network, pruned] of Object.entries(counts)) {
        if (pruned && pruned > 0) {
          log.info(
            { network, pruned, retentionDays: ORACLE_COMPARISON_RETENTION_DAYS },
            'pruned oracle comparisons older than retention window'
          )
        }
      }
    },
    { connection: redisConnection(), concurrency: 1 }
  )

  worker.on('failed', (_job, err) => {
    log.error({ err }, 'oracle comparisons retention job failed')
  })

  return worker
}

/** Schedules the oracle comparisons prune to run hourly (and once on startup). */
export async function scheduleOracleRetention(queue: Queue) {
  await scheduleRetentionJob(queue, { jobName: 'prune', jobId: 'oracle-retention:prune' })
}

export interface OracleRetentionHandle {
  path: 'redis_queue' | 'in_process'
  stop: () => Promise<void>
}

/**
 * Starts oracle_comparisons retention: runs one prune at boot (backgrounded,
 * catching and logging failures), then tries to start the BullMQ queue and
 * worker. If Redis is unavailable, closes anything created and falls back to
 * an hourly in-process timer with `.unref()`.
 */
export async function startOracleRetention(
  startupLog: ReturnType<typeof createLogger> = log
): Promise<OracleRetentionHandle> {
  const safeOraclePrune = async () => {
    // Metered per network inside pruneAllNetworksOracleComparisons()
    // (src/jobs/jobMetrics.ts), exactly as for the queue worker — no second
    // wrapper here, it would double-count. The catch stays because a timer
    // has no BullMQ to report the failure to; the run is already counted as
    // a failure.
    try {
      const counts = await pruneAllNetworksOracleComparisons()
      for (const [network, pruned] of Object.entries(counts)) {
        if (pruned && pruned > 0) {
          startupLog.info(
            { network, pruned, retentionDays: ORACLE_COMPARISON_RETENTION_DAYS },
            'pruned oracle comparisons older than retention window'
          )
        }
      }
    } catch (err) {
      startupLog.error({ err }, 'oracle comparisons prune failed')
    }
  }

  // Backgrounded so boot does not wait on draining a large backlog.
  // safeOraclePrune catches and logs its own failures, so it cannot reject unhandled.
  void safeOraclePrune()

  let oracleRetentionQueue: ReturnType<typeof createOracleRetentionQueue> | undefined
  let oracleRetentionWorker: ReturnType<typeof startOracleRetentionWorker> | undefined
  try {
    oracleRetentionQueue = createOracleRetentionQueue()
    oracleRetentionWorker = startOracleRetentionWorker()
    await scheduleOracleRetention(oracleRetentionQueue)
    startupLog.info('oracle comparisons retention worker started')
    const queue = oracleRetentionQueue
    const worker = oracleRetentionWorker
    return {
      path: 'redis_queue',
      stop: async () => {
        await Promise.allSettled([queue.close(), worker.close()])
      },
    }
  } catch (err) {
    startupLog.warn({ err }, 'oracle comparisons retention worker unavailable; falling back to hourly in-process prune')
    await Promise.allSettled([oracleRetentionQueue?.close(), oracleRetentionWorker?.close()])
    const timer = setInterval(() => { void safeOraclePrune() }, RETENTION_JOB_INTERVAL_MS)
    timer.unref()
    return {
      path: 'in_process',
      stop: async () => {
        clearInterval(timer)
      },
    }
  }
}
