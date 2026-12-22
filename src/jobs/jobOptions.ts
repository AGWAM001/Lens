import type { DefaultJobOptions } from 'bullmq'

/**
 * How many finished jobs each queue keeps in Redis for inspection (#695).
 *
 * BullMQ's default is to keep every completed and failed job forever.
 * That is unbounded growth: aggregate-refresh alone finishes once a
 * minute per pair per network, so its completed set grows by thousands
 * of jobs a day and never shrinks. Keeping the most recent 100 of each
 * kind per queue is enough to inspect what just ran (or just failed)
 * while bounding every queue's finished-job storage to a fixed size.
 */
export const FINISHED_JOBS_KEPT_PER_QUEUE = 100

/**
 * The `defaultJobOptions` every BullMQ queue in src/jobs/ is created
 * with. One shared object, so a new job cannot quietly drift back to
 * BullMQ's keep-everything-forever default — the guard in
 * src/__tests__/jobQueueRetention.test.ts reads every file in src/jobs/
 * and fails if a queue is created without these options.
 *
 * - `attempts: 1` is pinned: BullMQ's default is already 1, but a
 *   failed run must be stored as failed, not retried forever — the
 *   next repeat fires on schedule. See src/jobs/jobMetrics.ts.
 * - `removeOnComplete` / `removeOnFail` trim each queue's completed
 *   and failed sets to the most recent
 *   {@link FINISHED_JOBS_KEPT_PER_QUEUE} jobs. This only drops the
 *   stored record of a finished run; it does not change when jobs run
 *   or what they do, and repeatable schedules are unaffected.
 */
export const DEFAULT_JOB_OPTIONS = {
  attempts: 1,
  removeOnComplete: { count: FINISHED_JOBS_KEPT_PER_QUEUE },
  removeOnFail: { count: FINISHED_JOBS_KEPT_PER_QUEUE },
} satisfies DefaultJobOptions
