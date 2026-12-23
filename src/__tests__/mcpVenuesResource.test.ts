import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import Fastify from 'fastify'

const { mockQuery } = vi.hoisted(() => ({ mockQuery: vi.fn() }))

vi.mock('../db', () => ({ pgPool: { query: mockQuery } }))

import { defaultResources, snapshotResource } from '../mcp/resources'
import { activeNetwork, config } from '../config'
import { registeredVenues, venueDescriptions } from '../ingest/venues'
import { registerVenueRoutes } from '../routes/venues'
import { registerNetworkSelector } from '../middleware/network'

/**
 * #686 — `lens://venues` was a hand-written list: the classic AMM was labelled
 * an orderbook and four registered venues were missing. It is now built from
 * the database-free venue descriptions the adapters themselves read. These
 * tests are the drift guard: an adapter added to `registeredVenues` without a
 * description (or with a different name/source/kind/enabled rule) fails here,
 * as does any disagreement with the static fields `GET /venues/registry`
 * reports for the venues it lists.
 */

interface ResourceVenue {
  name: string
  source: string
  kind: string
  enabled: boolean
}

function venuesResource(): { network: string; venues: ResourceVenue[] } {
  const descriptor = defaultResources().find((d) => d.uri === 'lens://venues')!
  return JSON.parse(snapshotResource(descriptor).text)
}

describe('lens://venues (#686)', () => {
  beforeEach(() => {
    mockQuery.mockReset().mockResolvedValue({ rows: [] })
  })

  it('lists every registered venue, in registry order, with the adapter kind and enabled flag', () => {
    const body = venuesResource()

    expect(body.network).toBe(activeNetwork)
    expect(body.venues).toEqual(
      registeredVenues.map(({ adapter }) => ({
        name: adapter.name,
        source: adapter.source,
        kind: adapter.kind ?? 'unknown',
        enabled: adapter.isEnabled(activeNetwork),
      })),
    )
  })

  it('describes each venue with its correct kind', () => {
    // Pinned literally, not derived from the adapters: deriving the expected
    // kinds from the code under test would let a wrong kind pass as long as
    // both sides were wrong together, which is how the AMM shipped as an
    // orderbook. Nine venues at this base: Coinbase joined the registry
    // (#644) after #686 was filed against eight.
    expect(venuesResource().venues.map(({ name, source, kind }) => ({ name, source, kind }))).toEqual([
      { name: 'SDEX', source: 'SDEX', kind: 'orderbook' },
      { name: 'AMM', source: 'AMM', kind: 'amm' },
      { name: 'Soroswap', source: 'soroswap_amm', kind: 'amm' },
      { name: 'Aquarius', source: 'aquarius_amm', kind: 'amm' },
      { name: 'DeFindex', source: 'defindex_vault', kind: 'unknown' },
      { name: 'Phoenix', source: 'phoenix_amm', kind: 'amm' },
      { name: 'KuCoin', source: 'KuCoin', kind: 'orderbook' },
      { name: 'Gate.io', source: 'Gate.io', kind: 'orderbook' },
      { name: 'Coinbase', source: 'coinbase_cex', kind: 'orderbook' },
    ])
  })

  it('has a description for every registered venue and no extras', () => {
    expect(venueDescriptions.map((venue) => venue.name)).toEqual(
      registeredVenues.map(({ adapter }) => adapter.name),
    )
  })

  it('reports CEX venues enabled only when their API key is present', () => {
    delete process.env.KUCOIN_API_KEY
    delete process.env.GATEIO_API_KEY
    let venues = venuesResource().venues
    expect(venues.find((v) => v.name === 'KuCoin')!.enabled).toBe(false)
    expect(venues.find((v) => v.name === 'Gate.io')!.enabled).toBe(false)

    process.env.KUCOIN_API_KEY = 'test-key'
    venues = venuesResource().venues
    expect(venues.find((v) => v.name === 'KuCoin')!.enabled).toBe(true)
    expect(venues.find((v) => v.name === 'Gate.io')!.enabled).toBe(false)
  })

  it('carries no database, Horizon or RPC URLs - name, source, kind, enabled only', () => {
    const descriptor = defaultResources().find((d) => d.uri === 'lens://venues')!
    const { text } = snapshotResource(descriptor)

    expect(text).not.toContain(config.horizon.url)
    expect(text).not.toContain(config.rpc.url)
    expect(text).not.toMatch(/https?:\/\//)
    for (const venue of venuesResource().venues) {
      expect(Object.keys(venue).sort()).toEqual(['enabled', 'kind', 'name', 'source'])
    }
  })

  it('keeps resources.ts and the venue descriptions free of database imports', () => {
    const importsOf = (path: string) =>
      readFileSync(path, 'utf8')
        .split('\n')
        .filter((line) => line.startsWith('import'))

    const resourceImports = importsOf(join(__dirname, '..', 'mcp', 'resources.ts'))
    const descriptionImports = importsOf(
      join(__dirname, '..', 'ingest', 'venues', 'descriptions.ts'),
    )

    for (const line of [...resourceImports, ...descriptionImports]) {
      expect(line).not.toMatch(/from '.*(db|prisma|pg)/)
    }
    // The descriptions may read config, the environment and types only; anything else risks
    // pulling an adapter (and with it the database) into the resource.
    expect(descriptionImports).toEqual([
      "import { getNetworkConfig, type NetworkName } from '../../config'",
      "import type { VenueKind } from './types'",
      "import { getEnvironmentValue, type EnvironmentKey } from '../../environment'",
    ])
  })

  it('version hash is stable for identical content and derived from the exact body', () => {
    const descriptor = defaultResources().find((d) => d.uri === 'lens://venues')!
    const first = snapshotResource(descriptor)
    const second = snapshotResource(descriptor)

    expect(first.version).toBe(second.version)
    expect(first.version).toBe(
      'sha256:' + createHash('sha256').update(first.text).digest('hex'),
    )
  })

  it('agrees with GET /venues/registry on id, kind and enabled', async () => {
    const app = Fastify({ logger: false })
    await app.register(registerNetworkSelector)
    await registerVenueRoutes(app)
    await app.ready()

    const response = await app.inject({ method: 'GET', url: '/venues/registry' })
    expect(response.statusCode).toBe(200)
    const rest = response.json()
    expect(rest.network).toBe(activeNetwork)
    expect(rest.venues.length).toBeGreaterThan(0)

    const resourceByName = new Map(venuesResource().venues.map((v) => [v.name, v]))
    for (const venue of rest.venues) {
      const resourceVenue = resourceByName.get(venue.id)
      expect(resourceVenue, `REST venue ${venue.id} missing from lens://venues`).toBeDefined()
      expect(resourceVenue!.kind).toBe(venue.kind)
      expect(resourceVenue!.enabled).toBe(venue.enabled)
    }

    await app.close()
  })
})
