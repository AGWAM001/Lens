import { afterEach, describe, expect, it } from 'vitest'
import Fastify from 'fastify'
import rateLimit from '@fastify/rate-limit'
import {
  EXPENSIVE_ROUTE_PREFIXES,
  parseGlobalRateLimit,
  registerGlobalRateLimit,
} from '../middleware/globalRateLimit'
import { buildApp as buildRealApp } from '../app'
import { global_shed_requests_total } from '../metrics'

async function buildApp(globalMax: number, perKeyMax = 10) {
  const app = Fastify()
  await app.register(rateLimit, {
    max: perKeyMax,
    timeWindow: '1 minute',
    keyGenerator: () => 'test-key',
    allowList: (req) => ['/status', '/live', '/ready'].includes(req.url),
  })
  registerGlobalRateLimit(app, globalMax)
  app.get('/work', async () => ({ ok: true }))
  app.get('/cheap', async () => ({ ok: true }))
  app.get('/price/test', async () => ({ ok: true }))
  app.get('/tvl', async () => ({ ok: true }))
  app.get('/correlation', async () => ({ ok: true }))
  app.get('/status', async () => ({ ok: true }))
  app.get('/live', async () => ({ ok: true }))
  app.get('/ready', async () => ({ ok: true }))
  await app.ready()
  return app
}

describe('global request ceiling', () => {
  let app: Awaited<ReturnType<typeof buildApp>> | undefined

  afterEach(async () => {
    await app?.close()
    app = undefined
  })

  it('returns a distinct global response while the caller remains within its per-key quota', async () => {
    app = await buildApp(1, 10)
    const before = (await global_shed_requests_total.get()).values[0]?.value ?? 0

    expect((await app.inject({ method: 'GET', url: '/work' })).statusCode).toBe(200)
    const shed = await app.inject({ method: 'GET', url: '/work' })

    expect(shed.statusCode).toBe(503)
    expect(shed.json()).toMatchObject({ code: 'GLOBAL_RATE_LIMITED' })
    expect(shed.headers['retry-after']).toBeDefined()
    expect((await global_shed_requests_total.get()).values[0]?.value).toBe(before + 1)
  })

  it('sheds expensive routes before cheap routes as the ceiling approaches', async () => {
    app = await buildApp(5)

    for (let i = 0; i < 4; i++) {
      expect((await app.inject({ method: 'GET', url: '/cheap' })).statusCode).toBe(200)
    }
    expect((await app.inject({ method: 'GET', url: '/price/test' })).json()).toMatchObject({
      code: 'GLOBAL_RATE_LIMITED',
    })
    expect((await app.inject({ method: 'GET', url: '/cheap' })).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: '/cheap' })).statusCode).toBe(503)
  })

  it('sheds newly covered heavy routes at the expensive threshold (#663)', async () => {
    app = await buildApp(5)

    // 4 accepted = the 80% expensive threshold of a ceiling of 5.
    for (let i = 0; i < 4; i++) {
      expect((await app.inject({ method: 'GET', url: '/cheap' })).statusCode).toBe(200)
    }
    for (const path of ['/tvl', '/correlation']) {
      const shed = await app.inject({ method: 'GET', url: path })
      expect(shed.statusCode, path).toBe(503)
      expect(shed.json()).toMatchObject({ code: 'GLOBAL_RATE_LIMITED' })
    }
    // Cheap routes are still admitted until the ceiling itself.
    expect((await app.inject({ method: 'GET', url: '/cheap' })).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: '/cheap' })).statusCode).toBe(503)
  })

  it('keeps the default ceiling and the 80% expensive threshold exact', async () => {
    // No limit loosened: the unset default stays 1000/minute.
    expect(parseGlobalRateLimit(undefined)).toBe(1000)

    app = await buildApp(5)
    for (let i = 0; i < 3; i++) {
      expect((await app.inject({ method: 'GET', url: '/cheap' })).statusCode).toBe(200)
    }
    // Below the threshold (4 of 5) an expensive route is still admitted...
    expect((await app.inject({ method: 'GET', url: '/tvl' })).statusCode).toBe(200)
    // ...at the threshold it is shed, while cheap routes fill the ceiling.
    expect((await app.inject({ method: 'GET', url: '/correlation' })).statusCode).toBe(503)
    expect((await app.inject({ method: 'GET', url: '/cheap' })).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: '/cheap' })).statusCode).toBe(503)
  })

  it('never sheds health endpoints', async () => {
    app = await buildApp(1)
    expect((await app.inject({ method: 'GET', url: '/work' })).statusCode).toBe(200)

    for (const path of ['/status', '/live', '/ready']) {
      expect((await app.inject({ method: 'GET', url: path })).statusCode).toBe(200)
      expect((await app.inject({ method: 'GET', url: path })).statusCode).toBe(200)
    }
    // Health traffic neither consumed the ceiling nor reset it.
    expect((await app.inject({ method: 'GET', url: '/work' })).statusCode).toBe(503)
  })
})

describe('expensive route prefixes match the real route surface (#663)', () => {
  it('every entry is the first segment of a registered route', async () => {
    process.env.REQUIRE_API_KEY = 'false'
    const registeredFirstSegments = new Set<string>()
    // Boot the real app so the route list is exactly what the process
    // exposes — re-listing routes here would drift and defeat the point.
    const realApp = await buildRealApp({
      onRoute: (route) => {
        const firstSegment = route.url.split('/')[1]
        if (firstSegment) registeredFirstSegments.add(firstSegment)
      },
    })
    try {
      await realApp.ready()
    } finally {
      await realApp.close()
    }

    expect(registeredFirstSegments.size).toBeGreaterThan(20)
    const dead = [...EXPENSIVE_ROUTE_PREFIXES].filter(
      (prefix) => !registeredFirstSegments.has(prefix),
    )
    expect(
      dead,
      `Expensive prefixes matching no registered route: ${dead.join(', ')}`,
    ).toEqual([])

    // The dead entries #663 removed: routing/history/oracle handlers live
    // under /price/..., /prices/history, and /compare/... respectively.
    for (const prefix of ['route', 'history', 'oracle']) {
      expect(EXPENSIVE_ROUTE_PREFIXES.has(prefix), prefix).toBe(false)
    }
    // The heavy routes #663 added to load shedding.
    for (const prefix of [
      'tvl',
      'movers',
      'correlation',
      'pegs',
      'impact',
      'dispersion',
      'snapshot',
      'coverage',
      'rates',
    ]) {
      expect(EXPENSIVE_ROUTE_PREFIXES.has(prefix), prefix).toBe(true)
      expect(registeredFirstSegments.has(prefix), prefix).toBe(true)
    }
  })
})
