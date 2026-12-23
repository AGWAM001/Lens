/**
 * Database-free descriptions of the registered venues (#686).
 *
 * The MCP `lens://venues` resource used to hand-write its venue list, and it
 * drifted: the classic AMM was labelled an orderbook and four registered
 * venues were missing. The resource cannot import the adapters to fix that -
 * adapter modules import the database (`pg`, Prisma), and `src/mcp/resources.ts`
 * is deliberately free of it so a process that does not opt into Lens's own
 * price data does not pay for those imports just to advertise what it watches.
 *
 * So the facts both sides need - name, source, kind, and how "enabled" is
 * decided for a network - live here instead. This module imports only
 * `config` and `environment` (both database-free) and types, so the resource can read it, and
 * each adapter takes its `name` / `source` / `kind` / `isEnabled` from its
 * description here rather than restating them. Adding an adapter to
 * `registeredVenues` without a description here fails
 * `src/__tests__/mcpVenuesResource.test.ts`, which compares the resource
 * against the registry.
 *
 * Nothing here carries an endpoint: no Horizon or RPC URLs, and no credential
 * values - the CEX descriptions report only whether a key is present.
 */

import { getNetworkConfig, type NetworkName } from '../../config'
import type { VenueKind } from './types'
import { getEnvironmentValue, type EnvironmentKey } from '../../environment'

export interface VenueDescription {
  /** Venue name; also the `id` `GET /venues/registry` reports. */
  readonly name: string
  /** Value written to `price_points.source` for this venue. */
  readonly source: string
  readonly kind: VenueKind
  /** Whether this venue is enabled on the given network. */
  isEnabled(network: NetworkName): boolean
}

/** Whether an API key env var is set to something non-blank. */
function hasApiKey(envVar: EnvironmentKey): boolean {
  const key = getEnvironmentValue(envVar)
  return Boolean(key && key.trim())
}

export const sdexVenueDescription: VenueDescription = {
  name: 'SDEX',
  source: 'SDEX',
  kind: 'orderbook',
  isEnabled: () => true,
}

export const ammVenueDescription: VenueDescription = {
  name: 'AMM',
  source: 'AMM',
  // The classic Stellar AMM is a liquidity pool, not an orderbook (#686).
  kind: 'amm',
  isEnabled: () => true,
}

export const soroswapVenueDescription: VenueDescription = {
  name: 'Soroswap',
  source: 'soroswap_amm',
  kind: 'amm',
  // Optional chaining: tests stub getNetworkConfig with partial blocks.
  isEnabled: (network) => getNetworkConfig(network).soroswap?.enabled ?? false,
}

export const aquariusVenueDescription: VenueDescription = {
  name: 'Aquarius',
  source: 'aquarius_amm',
  kind: 'amm',
  isEnabled: (network) => getNetworkConfig(network).aquarius?.enabled ?? false,
}

export const defindexVenueDescription: VenueDescription = {
  name: 'DeFindex',
  source: 'defindex_vault',
  // Yield vaults priced per share: neither an orderbook nor an AMM, and
  // VenueKind has no 'vault', so 'unknown' is the honest value - the same
  // one GET /venues/registry already reported for it.
  kind: 'unknown',
  isEnabled: (network) => getNetworkConfig(network).defindex?.enabled ?? false,
}

export const phoenixVenueDescription: VenueDescription = {
  name: 'Phoenix',
  source: 'phoenix_amm',
  kind: 'amm',
  isEnabled: (network) => getNetworkConfig(network).phoenix?.enabled ?? false,
}

export const kucoinVenueDescription: VenueDescription = {
  name: 'KuCoin',
  source: 'KuCoin',
  kind: 'orderbook',
  isEnabled: () => hasApiKey('KUCOIN_API_KEY'),
}

export const gateioVenueDescription: VenueDescription = {
  name: 'Gate.io',
  source: 'Gate.io',
  kind: 'orderbook',
  isEnabled: () => hasApiKey('GATEIO_API_KEY'),
}

export const coinbaseVenueDescription: VenueDescription = {
  name: 'Coinbase',
  source: 'coinbase_cex',
  kind: 'orderbook',
  isEnabled: (network) => getNetworkConfig(network).coinbase?.enabled === true,
}

/**
 * Every registered venue, in `registeredVenues` order. Blend is absent on
 * purpose: it is not in `registeredVenues` (it emits lending rates, not price
 * points), so it is not a venue Lens reads prices from.
 */
export const venueDescriptions: readonly VenueDescription[] = [
  sdexVenueDescription,
  ammVenueDescription,
  soroswapVenueDescription,
  aquariusVenueDescription,
  defindexVenueDescription,
  phoenixVenueDescription,
  kucoinVenueDescription,
  gateioVenueDescription,
  coinbaseVenueDescription,
]

/** The venues as a reader-facing list for one network. */
export function describeVenues(network: NetworkName): Array<{
  name: string
  source: string
  kind: VenueKind
  enabled: boolean
}> {
  return venueDescriptions.map((venue) => ({
    name: venue.name,
    source: venue.source,
    kind: venue.kind,
    enabled: venue.isEnabled(network),
  }))
}
