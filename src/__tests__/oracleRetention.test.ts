import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const { mockQuery, queues, workers, bullmqBehavior } = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  queues: [] as Array<{ name: string; opts: unknown; add: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }>,
  workers: [] as Array<{ name: string; processor: () => Promise<unknown>; opts: unknown; close: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> }>,
  bullmqBehavior: {
    queueCtorThrows: null as Error | null,
    workerCtorThrows: null as Error | null,
    addImpl: (..._args: unknown[]): Promise<unknown> => Promise.resolve({}),
  },
}))

vi.mock('../db', () => ({
  prisma: {},
  // Retention runs through longRunningDb so the pool-wide statement_timeout
  // cannot cut it off. The request pool throws, so a regression back to
  // pgPool fails every test here.
  longRunningDb: { query: mockQuery },
  pgPool: {
    query: () => {
      throw new Error('retention must use longRunningDb, not pgPool')
    },
  },
}))

vi.mock('bullmq', () => ({
  Queue: class {
    add = vi.fn((...args: unknown[]) => bullmqBehavior.addImpl(...args))
    close = vi.fn(async () => {})
    constructor(public name: string, public opts: unknown) {
      if (bullmqBehavior.queueCtorThrows) throw bullmqBehavior.queueCtorThrows
      queues.push(this as any)
    }
  },
  Worker: class {
    close = vi.fn(async () => {})
    on = vi.fn()
    constructor(public name: string, public processor: () => Promise<unknown>, public opts: unknown) {
      if (bullmqBehavior.workerCtorThrows) throw bullmqBehavior.workerCtorThrows
      workers.push(this as any)
    }
  },
}))

const { retentionLogger } = vi.hoisted(() => ({
  retentionLogger: {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(),
  },
}))

vi.mock('../logger', () => ({
  createLogger: () => retentionLogger,
  logger: retentionLogger,
  loggerOptions: () => ({}),
  createDestination: () => ({ write: () => {} }),
}))

import {
  pruneOldOracleComparisons,
  pruneAllNetworksOracleComparisons,
  startOracleRetention,
  ORACLE_COMPARISON_PRUNE_BATCH_SIZE,
  ORACLE_COMPARISON_RETENTION_DAYS,
  type OraclePruneProgress,
} from '../jobs/oracleRetention'
import { RETENTION_JOB_INTERVAL_MS } from '../jobs/scheduleRetentionJob'
import { activeNetwork } from '../config'

describe('pruneOldOracleComparisons', () => {
  beforeEach(() => {
    mockQuery.mockReset()
  })

  it('defaults to the 30-day retention window', async () => {
    mockQuery.mockResolvedValueOnce({ rowCount: 12 }).mockResolvedValueOnce({ rowCount: 0 })

    const pruned = await pruneOldOracleComparisons()

    expect(ORACLE_COMPARISON_RETENTION_DAYS).toBe(30)
    expect(pruned).toBe(12)
    expect(mockQuery.mock.calls[0][1]).toEqual([activeNetwork, 30, ORACLE_COMPARISON_PRUNE_BATCH_SIZE])
    expect(mockQuery.mock.calls[0][0]).toMatch(/DELETE FROM oracle_comparisons AS oc/)
    expect(mockQuery.mock.calls[0][0]).toMatch(/LIMIT \$3\s+FOR UPDATE SKIP LOCKED/)
    expect(mockQuery.mock.calls[0][0]).toMatch(/timestamp < NOW\(\) - \(\$2 \|\| ' days'\)::interval/)
    expect(mockQuery).toHaveBeenCalledTimes(2)
  })

  it('honors a custom retention window', async () => {
    mockQuery.mockResolvedValue({ rowCount: 0 })

    const pruned = await pruneOldOracleComparisons(14)

    expect(pruned).toBe(0)
    expect(mockQuery.mock.calls[0][1]).toEqual([activeNetwork, 14, ORACLE_COMPARISON_PRUNE_BATCH_SIZE])
  })

  it('returns 0 when rowCount is null', async () => {
    mockQuery.mockResolvedValue({ rowCount: null })

    expect(await pruneOldOracleComparisons()).toBe(0)
  })

  it('binds the requested network instead of the active one', async () => {
    mockQuery
      .mockResolvedValueOnce({ rowCount: 3 })
      .mockResolvedValueOnce({ rowCount: 0 })
      .mockResolvedValueOnce({ rowCount: 4 })
      .mockResolvedValueOnce({ rowCount: 0 })

    await pruneOldOracleComparisons(30, 'mainnet')
    await pruneOldOracleComparisons(30, 'testnet')

    expect(mockQuery.mock.calls[0][1]).toEqual(['mainnet', 30, ORACLE_COMPARISON_PRUNE_BATCH_SIZE])
    expect(mockQuery.mock.calls[2][1]).toEqual(['testnet', 30, ORACLE_COMPARISON_PRUNE_BATCH_SIZE])
  })

  it('drains multiple bounded batches and invokes onProgress', async () => {
    mockQuery
      .mockResolvedValueOnce({ rowCount: 50 })
      .mockResolvedValueOnce({ rowCount: 30 })
      .mockResolvedValueOnce({ rowCount: 0 })

    const progress: OraclePruneProgress[] = []
    const pruned = await pruneOldOracleComparisons(30, 'testnet', 50, p => progress.push({ ...p }))

    expect(pruned).toBe(80)
    expect(progress).toEqual([
      { network: 'testnet', batch: 1, batchRows: 50, totalPruned: 50 },
      { network: 'testnet', batch: 2, batchRows: 30, totalPruned: 80 },
    ])
    expect(mockQuery).toHaveBeenCalledTimes(3)
  })

  it('rejects an invalid batch size', async () => {
    await expect(pruneOldOracleComparisons(30, 'testnet', 0)).rejects.toThrow(RangeError)
    await expect(pruneOldOracleComparisons(30, 'testnet', -5)).rejects.toThrow(RangeError)
    await expect(pruneOldOracleComparisons(30, 'testnet', 1.5)).rejects.toThrow(RangeError)
  })
})

describe('pruneAllNetworksOracleComparisons', () => {
  beforeEach(() => {
    mockQuery.mockReset()
  })

  it('prunes all configured networks and returns summary counts', async () => {
    mockQuery.mockResolvedValue({ rowCount: 0 })

    const result = await pruneAllNetworksOracleComparisons(30)
    expect(result).toHaveProperty('testnet')
  })

  it('joins the prune already running instead of starting a second one', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    mockQuery.mockImplementation(async () => {
      await gate
      return { rowCount: 0 }
    })

    const first = pruneAllNetworksOracleComparisons(30)
    const second = pruneAllNetworksOracleComparisons(30)

    expect(second).toBe(first)
    release()
    await Promise.all([first, second])
    expect(mockQuery).toHaveBeenCalledTimes(1)
  })
})

describe('startOracleRetention wiring', () => {
  beforeEach(() => {
    mockQuery.mockReset()
    queues.length = 0
    workers.length = 0
    bullmqBehavior.queueCtorThrows = null
    bullmqBehavior.workerCtorThrows = null
    bullmqBehavior.addImpl = () => Promise.resolve({})
    for (const fn of Object.values(retentionLogger)) fn.mockClear()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('runs a boot prune and starts the BullMQ queue and worker when Redis is available', async () => {
    mockQuery.mockResolvedValueOnce({ rowCount: 7 }).mockResolvedValueOnce({ rowCount: 0 })

    const handle = await startOracleRetention(retentionLogger as any)
    // Flush the backgrounded boot prune
    await vi.waitFor(() => {
      expect(retentionLogger.info).toHaveBeenCalledWith(
        expect.objectContaining({ pruned: 7, retentionDays: ORACLE_COMPARISON_RETENTION_DAYS }),
        'pruned oracle comparisons older than retention window'
      )
    })

    expect(handle.path).toBe('redis_queue')
    expect(queues).toHaveLength(1)
    expect(workers).toHaveLength(1)
    expect(queues[0].add).toHaveBeenCalledWith(
      'prune',
      {},
      { repeat: { every: RETENTION_JOB_INTERVAL_MS }, jobId: 'oracle-retention:prune' }
    )
    expect(queues[0].add).toHaveBeenCalledWith('prune', {})
    expect(retentionLogger.info).toHaveBeenCalledWith('oracle comparisons retention worker started')

    await handle.stop()
    expect(queues[0].close).toHaveBeenCalled()
    expect(workers[0].close).toHaveBeenCalled()
  })

  it('falls back to an unrefd hourly in-process timer when the queue cannot be created', async () => {
    vi.useFakeTimers()
    const unrefSpy = vi.fn()
    const origSetInterval = globalThis.setInterval
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: (...args: unknown[]) => void, ms?: number) => {
      const handle = origSetInterval(fn, ms)
      const origUnref = handle.unref.bind(handle)
      handle.unref = () => {
        unrefSpy()
        return origUnref()
      }
      return handle
    }) as typeof setInterval)

    bullmqBehavior.queueCtorThrows = new Error('redis connection refused')
    mockQuery.mockResolvedValue({ rowCount: 0 })

    const handle = await startOracleRetention(retentionLogger as any)

    expect(handle.path).toBe('in_process')
    expect(queues).toHaveLength(0)
    expect(workers).toHaveLength(0)
    expect(unrefSpy).toHaveBeenCalledTimes(1)
    expect(retentionLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      'oracle comparisons retention worker unavailable; falling back to hourly in-process prune'
    )

    // Boot prune ran once
    await Promise.resolve()
    const callsAfterBoot = mockQuery.mock.calls.length
    expect(callsAfterBoot).toBeGreaterThanOrEqual(1)

    // Hourly timer fires another prune
    await vi.advanceTimersByTimeAsync(RETENTION_JOB_INTERVAL_MS)
    expect(mockQuery.mock.calls.length).toBeGreaterThan(callsAfterBoot)

    await handle.stop()
  })

  it('closes created queue and worker and falls back to hourly timer when scheduling fails', async () => {
    vi.useFakeTimers()
    bullmqBehavior.addImpl = () => Promise.reject(new Error('ECONNREFUSED'))
    mockQuery.mockResolvedValue({ rowCount: 0 })

    const handle = await startOracleRetention(retentionLogger as any)

    expect(handle.path).toBe('in_process')
    expect(queues).toHaveLength(1)
    expect(workers).toHaveLength(1)
    expect(queues[0].close).toHaveBeenCalledTimes(1)
    expect(workers[0].close).toHaveBeenCalledTimes(1)

    await Promise.resolve()
    const callsAfterBoot = mockQuery.mock.calls.length
    await vi.advanceTimersByTimeAsync(RETENTION_JOB_INTERVAL_MS)
    expect(mockQuery.mock.calls.length).toBeGreaterThan(callsAfterBoot)

    await handle.stop()
  })

  it('logs a failed boot or fallback prune without crashing the process', async () => {
    vi.useFakeTimers()
    bullmqBehavior.addImpl = () => Promise.reject(new Error('ECONNREFUSED'))
    mockQuery.mockRejectedValue(new Error('postgres timeout'))

    const handle = await startOracleRetention(retentionLogger as any)
    await vi.advanceTimersByTimeAsync(0)

    expect(retentionLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(AggregateError) }),
      'oracle comparisons prune failed'
    )

    retentionLogger.error.mockClear()
    await vi.advanceTimersByTimeAsync(RETENTION_JOB_INTERVAL_MS)
    expect(retentionLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(AggregateError) }),
      'oracle comparisons prune failed'
    )

    await handle.stop()
  })

  it('is wired into main() in src/index.ts', () => {
    const indexSource = readFileSync(resolve(__dirname, '../index.ts'), 'utf8')
    expect(indexSource).toMatch(/import\s*\{[^}]*startOracleRetention[^}]*\}\s*from\s*['"]\.\/jobs\/oracleRetention['"]/)
    expect(indexSource).toMatch(/await\s+startOracleRetention\(/)
  })
})
