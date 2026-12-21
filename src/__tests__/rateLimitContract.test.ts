import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { FastifyInstance } from 'fastify'

// Mock the database the way statusContract.test.ts does: `/status` reads
// `indexer_state`, and these tests must not need a real Postgres. The status
// row answers `/status` (and the `/ready` migration probe); every other query
// gets no rows.
const mockQuery = vi.fn()
vi.mock('../db', () => ({
  pgPool: {
    query: (...args: any[]) => mockQuery(...args),
  },
  prisma: {
    apiKey: {
      findUnique: vi.fn(),
    },
  },
}))

import { buildApp, RATE_LIMITS } from '../app'

describe('Rate Limiting & 429 Contract (#272)', () => {
  let app: FastifyInstance

  beforeEach(async () => {
    mockQuery.mockReset()
    mockQuery.mockImplementation(async (sql: string) =>
      sql.includes('indexer_state') || sql.includes('to_regclass')
        ? {
            rows: [
              {
                last_ledger: 123456,
                last_processed_at: new Date(),
                migrated: true,
              },
            ],
          }
        : { rows: [] }
    )
    process.env.REQUIRE_API_KEY = 'false'
    process.env.RATE_LIMIT_IP_MAX = '5'
    app = await buildApp()
    await app.ready()
  })

  afterEach(async () => {
    delete process.env.REQUIRE_API_KEY
    delete process.env.RATE_LIMIT_IP_MAX
    await app.close()
  })

  it('exports RATE_LIMITS constants with default quotas matching documentation', () => {
    expect(RATE_LIMITS.ipDefault).toBe(100)
    expect(RATE_LIMITS.authenticatedDefault).toBe(1000)
    expect(RATE_LIMITS.monitoring).toBe(1000)
    expect(RATE_LIMITS.timeWindow).toBe('1 minute')
  })

  it('returns 429 with code rate_limited and Retry-After header when limit exceeded', async () => {
    let rateLimitedRes: any = null

    for (let i = 0; i < 7; i++) {
      const res = await app.inject({
        method: 'GET',
        url: '/pairs',
      })
      if (res.statusCode === 429) {
        rateLimitedRes = res
        break
      }
    }

    expect(rateLimitedRes).not.toBeNull()
    expect(rateLimitedRes.statusCode).toBe(429)
    const body = JSON.parse(rateLimitedRes.payload)
    expect(body.code).toBe('rate_limited')
    expect(typeof body.retryAfter).toBe('number')
    expect(rateLimitedRes.headers['retry-after']).toBeDefined()
  })

  it('never rate limits probe routes, with or without a query string, bare or /v1 (#662)', async () => {
    // RATE_LIMIT_IP_MAX is 5 (beforeEach), so 8 polls of each form is well
    // past the per-IP limit: a form that missed the allow-list would 429.
    // The query-string forms are the regression — the exemption compared the
    // raw URL, so `/status?network=testnet` never matched `/status`.
    const probeUrls = [
      '/status',
      '/live',
      '/ready',
      '/status?network=testnet',
      '/live?network=testnet',
      '/ready?network=testnet',
      '/v1/status',
      '/v1/live',
      '/v1/ready',
      '/v1/status?network=testnet',
      '/v1/live?network=testnet',
      '/v1/ready?network=testnet',
    ]

    for (const url of probeUrls) {
      const statuses: number[] = []
      for (let i = 0; i < 8; i++) {
        statuses.push((await app.inject({ method: 'GET', url })).statusCode)
      }
      // `/ready` is 503 until boot completes, which is fine — the contract
      // under test is only that a probe is never answered 429.
      expect(statuses, url).not.toContain(429)
      if (!url.includes('/ready')) {
        expect(statuses, url).toEqual(Array(8).fill(200))
      }
    }
  })

  it('still rate limits ordinary routes after exempt probe polls (#662)', async () => {
    // The exemption must stay narrow: matching the routed path exempts the
    // three probes and nothing else, so an ordinary route still 429s once
    // the per-IP limit is spent — and probe polls do not spend it.
    for (let i = 0; i < 8; i++) {
      const res = await app.inject({ method: 'GET', url: '/status?network=testnet' })
      expect(res.statusCode).toBe(200)
    }

    const statuses: number[] = []
    for (let i = 0; i < 7; i++) {
      statuses.push((await app.inject({ method: 'GET', url: '/pairs' })).statusCode)
    }
    expect(statuses).toContain(429)
    // The first five ordinary requests are within the limit of 5: the eight
    // probe polls above consumed none of it.
    expect(statuses.slice(0, 5)).not.toContain(429)
  })
})
