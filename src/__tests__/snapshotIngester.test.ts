import { describe, it, expect, vi, beforeEach } from 'vitest'

const { mockQuery, mockGetActivePairs } = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockGetActivePairs: vi.fn(),
}))

vi.mock('../db', () => ({
  prisma: {},
  pgPool: { query: mockQuery },
}))

vi.mock('../pairsRegistry', () => ({
  getActivePairs: mockGetActivePairs,
}))

import { appendSnapshots, floorToMinute } from '../ingest/snapshot'

describe('floorToMinute', () => {
  it('zeros seconds and milliseconds', () => {
    expect(floorToMinute(new Date('2025-01-01T12:34:56.789Z')).toISOString()).toBe('2025-01-01T12:34:00.000Z')
  })

  it('is a no-op for an already minute-aligned time', () => {
    expect(floorToMinute(new Date('2025-01-01T12:34:00.000Z')).toISOString()).toBe('2025-01-01T12:34:00.000Z')
  })

  it('does not roll over to the next minute at :59.999', () => {
    expect(floorToMinute(new Date('2025-01-01T12:34:59.999Z')).toISOString()).toBe('2025-01-01T12:34:00.000Z')
  })

  it('does not mutate its input', () => {
    const input = new Date('2025-01-01T12:34:56.789Z')
    floorToMinute(input)
    expect(input.toISOString()).toBe('2025-01-01T12:34:56.789Z')
  })
})

describe('appendSnapshots', () => {
  beforeEach(() => {
    mockQuery.mockReset()
    mockGetActivePairs.mockReset()
  })

  it('does nothing and returns 0 when there are no active pairs', async () => {
    mockGetActivePairs.mockReturnValue([])

    const inserted = await appendSnapshots(new Date('2025-01-01T00:00:30Z'))

    expect(inserted).toBe(0)
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it('inserts at the floored minute and reports rows inserted', async () => {
    mockGetActivePairs.mockReturnValue([
      { pairKey: 'XLM/USDC', assetA: {}, assetB: {} },
      { pairKey: 'XLM/yBTC', assetA: {}, assetB: {} },
    ])
    mockQuery.mockResolvedValue({ rowCount: 2 })

    const inserted = await appendSnapshots(new Date('2025-01-01T00:00:42.500Z'))

    expect(inserted).toBe(2)
    const params = mockQuery.mock.calls[0][1]
    expect(params[0]).toEqual(['XLM/USDC', 'XLM/yBTC'])
    // ts param must be floored to the minute boundary.
    expect((params[1] as Date).toISOString()).toBe('2025-01-01T00:00:00.000Z')
  })

  it('returns 0 when the upsert skips all rows (idempotent re-run)', async () => {
    mockGetActivePairs.mockReturnValue([{ pairKey: 'XLM/USDC', assetA: {}, assetB: {} }])
    mockQuery.mockResolvedValue({ rowCount: 0 })

    const inserted = await appendSnapshots(new Date('2025-01-01T00:00:00Z'))

    expect(inserted).toBe(0)
  })

  it('uses ON CONFLICT DO NOTHING so duplicate minutes are skipped', async () => {
    mockGetActivePairs.mockReturnValue([{ pairKey: 'XLM/USDC', assetA: {}, assetB: {} }])
    mockQuery.mockResolvedValue({ rowCount: 1 })

    await appendSnapshots()

    expect(mockQuery.mock.calls[0][0]).toMatch(/ON CONFLICT \(network, pair, ts\) DO NOTHING/)
  })

  // #637: the volume window must be the minute that just closed,
  // [ts - 1 minute, ts), not the minute that just began at ts. There is no
  // real database in this suite, so the fake below interprets the bounds
  // actually present in the SQL text (relative to the $2 ts param) and
  // enforces the (network, pair, ts) primary key with ON CONFLICT DO
  // NOTHING semantics. If the SQL regresses to [ts, ts + 1 minute), the
  // fake sums that window instead and these tests fail.
  describe('volume window (#637)', () => {
    interface Trade { pairKey: string; at: string; volume: string }
    interface Stored { network: string; pair: string; ts: string; volume: bigint }

    const trades: Trade[] = [
      { pairKey: 'XLM/USDC', at: '2025-01-01T23:59:59.999Z', volume: '100' }, // before the window
      { pairKey: 'XLM/USDC', at: '2025-01-02T00:00:00.000Z', volume: '10' }, // lower boundary: included
      { pairKey: 'XLM/USDC', at: '2025-01-02T00:00:30.000Z', volume: '20' },
      { pairKey: 'XLM/USDC', at: '2025-01-02T00:00:59.999Z', volume: '40' },
      { pairKey: 'XLM/USDC', at: '2025-01-02T00:01:00.000Z', volume: '80' }, // upper boundary: next window
      { pairKey: 'XLM/USDC', at: '2025-01-02T00:01:30.000Z', volume: '160' },
    ]

    function installFakeDb(): Stored[] {
      const stored: Stored[] = []
      mockGetActivePairs.mockReturnValue([{ pairKey: 'XLM/USDC', assetA: {}, assetB: {} }])
      mockQuery.mockImplementation(async (sql: string, params: unknown[]) => {
        const [pairKeys, ts, network] = params as [string[], Date, string]
        // Extract the two volume bounds from the SQL, as minute offsets
        // from $2: e.g. ">= $2 - INTERVAL '1 minute'" -> lower = ts - 1min.
        const bound = (op: string): number => {
          const m = sql.match(
            new RegExp(`COALESCE\\(observed_at, timestamp\\) ${op} \\$2(?:::timestamp)?( [+-] INTERVAL '1 minute')?`),
          )
          if (!m) throw new Error(`volume bound "${op} $2..." not found in SQL`)
          return m[1] === undefined ? 0 : m[1].startsWith(' -') ? -60_000 : 60_000
        }
        const lower = ts.getTime() + bound('>=')
        const upper = ts.getTime() + bound('<')
        let rowCount = 0
        for (const pairKey of pairKeys) {
          const key = { network, pair: pairKey, ts: ts.toISOString() }
          if (stored.some(r => r.network === key.network && r.pair === key.pair && r.ts === key.ts)) {
            continue // ON CONFLICT (network, pair, ts) DO NOTHING
          }
          const volume = trades
            .filter(t => t.pairKey === pairKey)
            .filter(t => {
              const at = new Date(t.at).getTime()
              return at >= lower && at < upper
            })
            .reduce((sum, t) => sum + BigInt(t.volume), 0n)
          stored.push({ ...key, volume })
          rowCount++
        }
        return { rowCount }
      })
      return stored
    }

    it('bounds the volume sum to [ts - 1 minute, ts) in SQL', async () => {
      mockGetActivePairs.mockReturnValue([{ pairKey: 'XLM/USDC', assetA: {}, assetB: {} }])
      mockQuery.mockResolvedValue({ rowCount: 1 })

      await appendSnapshots(new Date('2025-01-02T00:01:00.050Z'))

      const sql = mockQuery.mock.calls[0][0] as string
      expect(sql).toMatch(/COALESCE\(observed_at, timestamp\) >= \$2::timestamp - INTERVAL '1 minute'/)
      expect(sql).toMatch(/COALESCE\(observed_at, timestamp\) < \$2(?![\s\S]*INTERVAL)/)
      expect(sql).not.toMatch(/\$2 \+ INTERVAL '1 minute'/)
      // Latest-price selection is unchanged: most recent point, no time bound.
      expect(sql).toMatch(/DISTINCT ON \(pair_key\)/)
      expect(sql).toMatch(/ORDER BY pair_key, COALESCE\(observed_at, timestamp\) DESC/)
    })

    it('run at 00:01:00.050 stores the [00:00, 00:01) volume under ts=00:01', async () => {
      const stored = installFakeDb()

      const inserted = await appendSnapshots(new Date('2025-01-02T00:01:00.050Z'))

      expect(inserted).toBe(1)
      expect(stored).toEqual([
        { network: expect.any(String), pair: 'XLM/USDC', ts: '2025-01-02T00:01:00.000Z', volume: 70n },
      ])
    })

    it('counts a boundary trade exactly once across consecutive minutes', async () => {
      const stored = installFakeDb()

      await appendSnapshots(new Date('2025-01-02T00:01:00.050Z'))
      await appendSnapshots(new Date('2025-01-02T00:02:00.050Z'))

      // [00:00, 00:01) = 10 + 20 + 40; [00:01, 00:02) = 80 + 160. The trade
      // at exactly 00:01:00.000 (80) is in the second window only, and the
      // 23:59:59.999 trade (100) is in neither.
      expect(stored.map(r => [r.ts, r.volume])).toEqual([
        ['2025-01-02T00:01:00.000Z', 70n],
        ['2025-01-02T00:02:00.000Z', 240n],
      ])
    })

    it('double run within the same minute inserts only once', async () => {
      const stored = installFakeDb()

      const first = await appendSnapshots(new Date('2025-01-02T00:01:00.050Z'))
      const second = await appendSnapshots(new Date('2025-01-02T00:01:45.000Z'))

      expect(first).toBe(1)
      expect(second).toBe(0)
      expect(stored).toHaveLength(1)
      expect(stored[0].volume).toBe(70n)
    })
  })
})
