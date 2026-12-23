/**
 * Soroswap AMM Pool Price Ingester & Venue Adapter
 *
 * Polls Soroswap Soroban pool reserves via Soroban RPC simulation,
 * calculates constant-product spot prices, and stores them in price_points
 * with source = 'soroswap_amm'. Runs independently of the SDEX and Horizon
 * AMM ingesters — a crash here cannot affect them.
 *
 * Issue: #48, #218, #329
 */

import {
  Contract,
  rpc as SorobanRpc,
  TransactionBuilder,
  Networks,
  BASE_FEE,
  Keypair,
  scValToNative,
  Account,
} from '@stellar/stellar-sdk'
import { config, activeNetwork, getNetworkConfig, type NetworkName } from '../../config'
import { price_rejected_total } from '../../metrics'
import { getRpcServer } from '../../network/clients'
import { upsertPricePoints } from '../../db'
import { markIngestSuccess } from '../../metrics'
import { publishPriceUpdate } from '../../events'
import { createLogger } from '../../logger'
import { fetchWithTimeout } from '../../fetch'
import { fetchOk, fetchFailed, type FetchResult } from '../fetchResult'
import { recordSourceFailure, clearSourceFailure } from '../sourceFailures'
import { recordVenueReadSuccess, recordVenueWrite, recordVenueFailure } from '../../venueHeartbeat'
import type { WatchedPair } from '../../types'
import type { VenueAdapter, VenuePricePoint } from './types'
import { soroswapVenueDescription } from './descriptions'
import {
  getLastPrice,
  resetLastPrice,
  setLastPrice,
  startVenueAdapter,
} from './runner'

const log = createLogger('ingester:soroswap')

// ── Constants ─────────────────────────────────────────────────────────────────

// Ephemeral fee-payer account (no real funds needed for simulation)
const FEE_PAYER_KEYPAIR = Keypair.random()

export function _resetLastPrice(): void {
  resetLastPrice('Soroswap')
}

export function _getLastPrice(network: NetworkName, pairKey: string): number | undefined {
  return getLastPrice('Soroswap', network, pairKey)
}

// ── Types ─────────────────────────────────────────────────────────────────────

export interface SoroswapToken {
  address: string
  symbol: string
  name: string
  decimals: number
}

export interface SoroswapTokenList {
  tokens: SoroswapToken[]
}

export interface PoolEntry {
  poolAddress: string
  tokenA: SoroswapToken
  tokenB: SoroswapToken
}

// ── Token-list helpers ────────────────────────────────────────────────────────

/** `price_points.source` for Soroswap, and its key in the source-failure record. */
export const SOROSWAP_SOURCE = 'soroswap_amm'

/**
 * Fetch the Soroswap token list (#329).
 *
 * `{ ok: true, data: [] }` means the list was fetched and is empty.
 * `{ ok: false }` means it could not be fetched (network error, timeout,
 * non-2xx, or a body without a `tokens` array) — the caller must not read that
 * as "Soroswap lists no tokens". It is still a value rather than a throw, so a
 * Soroswap outage stays isolated from the other ingesters.
 */
export async function fetchSoroswapTokenList(
  tokenListUrl: string = getNetworkConfig(activeNetwork).soroswap.tokenListUrl,
  signal?: AbortSignal
): Promise<FetchResult<SoroswapToken[]>> {
  try {
    const res = await fetchWithTimeout(tokenListUrl, { signal })
    if (!res.ok) throw new Error(`Soroswap token list returned HTTP ${res.status}`)
    const data = (await res.json()) as SoroswapTokenList
    if (!Array.isArray(data?.tokens)) throw new Error('Soroswap token list response has no tokens array')
    return fetchOk(data.tokens)
  } catch (err) {
    log.error({ err }, 'failed to fetch token list')
    return fetchFailed(err)
  }
}

// ── Pool discovery ────────────────────────────────────────────────────────────

/**
 * Ask the Soroswap factory for the pair contract of a token pair.
 *
 * The factory exposes `get_pair(token_a, token_b) -> Result<Address,
 * FactoryError>` (contracts/factory/src/lib.rs in soroswap/core, commit
 * bb90a655); it has no `get_pools`. A pair that has not been created comes
 * back as a contract error (FactoryError::PairDoesNotExist = 205). That is a
 * real, reportable "no pair here" answer — zero pools, no recorded failure —
 * not an outage. An RPC/transport failure, or any other simulation error,
 * is a real failure.
 */
export async function fetchPoolsFromFactory(
  factoryAddress: string,
  tokenA: string,
  tokenB: string,
  network: NetworkName = activeNetwork
): Promise<FetchResult<string[]>> {
  try {
    const rpc = getRpcServer(network)
    const factory = new Contract(factoryAddress)
    const account = new Account(FEE_PAYER_KEYPAIR.publicKey(), '0')
    const networkPassphrase =
      getNetworkConfig(network).network.passphrase ?? Networks.PUBLIC

    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase,
    })
      .addOperation(
        factory.call(
          'get_pair',
          new Contract(tokenA).address().toScVal(),
          new Contract(tokenB).address().toScVal()
        )
      )
      .setTimeout(30)
      .build()

    const sim = await rpc.simulateTransaction(tx)

    if (SorobanRpc.Api.isSimulationError(sim)) {
      // Soroswap's `get_pair` returns `Result<Address, FactoryError>`: a
      // missing pair surfaces as Error(Contract, #205). That is the contract answering "no pair for
      // this token pair" — zero pools, no recorded failure.
      if (isPairMissingSimulationError(sim.error)) {
        log.debug({ tokenA, tokenB, error: sim.error }, 'get_pair: pair does not exist')
        return fetchOk([])
      }
      log.warn({ tokenA, tokenB, error: sim.error }, 'get_pair simulation failed')
      return fetchFailed(new Error(`get_pair simulation failed: ${sim.error}`))
    }

    if (!sim.result?.retval) return fetchOk([])

    const pair = scValToNative(sim.result.retval) as unknown
    return typeof pair === 'string' && pair.length > 0 ? fetchOk([pair]) : fetchOk([])
  } catch (err) {
    log.error({ err, tokenA, tokenB }, 'fetchPoolsFromFactory error')
    return fetchFailed(err)
  }
}

/**
 * FactoryError::PairDoesNotExist (205) is the factory answering "no such pair".
 * Any other contract error, such as NotInitialized (201), is a real failure.
 */
function isPairMissingSimulationError(error: unknown): boolean {
  return typeof error === 'string' && /Error\(Contract,\s*#205\)/.test(error)
}

// ── Reserve reading ───────────────────────────────────────────────────────────

/**
 * Read a Soroswap pool's reserves via Soroban RPC simulation.
 * Returns [reserveA, reserveB] where A is `tokenAAddress`.
 * Returns null on any RPC error.
 */
export async function fetchPoolReserves(
  poolAddress: string,
  network: NetworkName = activeNetwork
): Promise<[bigint, bigint] | null> {
  try {
    const rpc = getRpcServer(network)
    const pool = new Contract(poolAddress)
    const account = new Account(FEE_PAYER_KEYPAIR.publicKey(), '0')
    const networkPassphrase =
      getNetworkConfig(network).network.passphrase ?? Networks.PUBLIC

    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase,
    })
      .addOperation(pool.call('get_reserves'))
      .setTimeout(30)
      .build()

    const sim = await rpc.simulateTransaction(tx)

    if (SorobanRpc.Api.isSimulationError(sim)) {
      log.debug({ pool: poolAddress, error: sim.error }, 'get_reserves simulation error')
      return null
    }

    if (!sim.result?.retval) return null

    const reserves = scValToNative(sim.result.retval) as [bigint | number, bigint | number]
    if (!Array.isArray(reserves) || reserves.length < 2) return null

    return [BigInt(reserves[0]), BigInt(reserves[1])]
  } catch (err) {
    log.debug({ pool: poolAddress, err }, 'fetchPoolReserves error')
    return null
  }
}

// ── Token 0 reading & caching ────────────────────────────────────────────────

const poolToken0Cache = new Map<string, string>()

export function _resetPoolToken0Cache(): void {
  poolToken0Cache.clear()
}

export function getCachedPoolToken0(poolAddress: string): string | undefined {
  return poolToken0Cache.get(poolAddress)
}

export function setCachedPoolToken0(poolAddress: string, token0Address: string): void {
  poolToken0Cache.set(poolAddress, token0Address)
}

/**
 * Read a Soroswap pool's token_0 contract address via Soroban RPC simulation, with caching.
 * A pool's token_0 address is immutable on-chain.
 */
export async function fetchPoolToken0(
  poolAddress: string,
  network: NetworkName = activeNetwork
): Promise<string | null> {
  const cached = getCachedPoolToken0(poolAddress)
  if (cached !== undefined) return cached

  try {
    if (typeof getRpcServer !== 'function') return null
    const rpc = getRpcServer(network)
    if (!rpc) return null
    const pool = new Contract(poolAddress)
    const account = new Account(FEE_PAYER_KEYPAIR.publicKey(), '0')
    const networkPassphrase =
      getNetworkConfig(network).network.passphrase ?? Networks.PUBLIC

    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase,
    })
      .addOperation(pool.call('token_0'))
      .setTimeout(30)
      .build()

    const sim = await rpc.simulateTransaction(tx)

    if (SorobanRpc.Api.isSimulationError(sim)) {
      log.debug(
        { pool: poolAddress, error: sim.error },
        'token_0 simulation error'
      )
      return null
    }

    if (!sim.result?.retval) return null

    const token0Val = scValToNative(sim.result.retval)
    if (typeof token0Val !== 'string') return null

    setCachedPoolToken0(poolAddress, token0Val)
    return token0Val
  } catch (err) {
    log.debug(
      { pool: poolAddress, err },
      'fetchPoolToken0 error'
    )
    return null
  }
}

// ── Token decimals reading & caching ──────────────────────────────────────────

const tokenDecimalsCache = new Map<string, number>()

export function _resetTokenDecimalsCache(): void {
  tokenDecimalsCache.clear()
}

export function getCachedTokenDecimals(tokenAddress: string): number | undefined {
  return tokenDecimalsCache.get(tokenAddress)
}

export function setCachedTokenDecimals(tokenAddress: string, decimals: number): void {
  tokenDecimalsCache.set(tokenAddress, decimals)
}

/**
 * Read a token's decimals via Soroban RPC simulation, with caching.
 * A token's decimals never change on-chain.
 */
export async function fetchTokenDecimals(
  tokenAddress: string,
  network: NetworkName = activeNetwork
): Promise<number | null> {
  const cached = getCachedTokenDecimals(tokenAddress)
  if (cached !== undefined) return cached

  try {
    if (typeof getRpcServer !== 'function') return null
    const rpc = getRpcServer(network)
    if (!rpc) return null
    const token = new Contract(tokenAddress)
    const account = new Account(FEE_PAYER_KEYPAIR.publicKey(), '0')
    const networkPassphrase =
      getNetworkConfig(network).network.passphrase ?? Networks.PUBLIC

    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase,
    })
      .addOperation(token.call('decimals'))
      .setTimeout(30)
      .build()

    const sim = await rpc.simulateTransaction(tx)

    if (SorobanRpc.Api.isSimulationError(sim)) {
      log.debug(
        { token: tokenAddress, error: sim.error },
        'decimals simulation error'
      )
      return null
    }

    if (!sim.result?.retval) return null

    const decimalsVal = scValToNative(sim.result.retval)
    const decimals = typeof decimalsVal === 'number' ? decimalsVal : Number(decimalsVal)
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
      return null
    }

    setCachedTokenDecimals(tokenAddress, decimals)
    return decimals
  } catch (err) {
    log.debug(
      { token: tokenAddress, err },
      'fetchTokenDecimals error'
    )
    return null
  }
}

// ── Spot price ────────────────────────────────────────────────────────────────

/**
 * Pure function: calculate spot price from constant-product reserves scaled by token decimals.
 * Returns 0 if either reserve is zero (empty pool guard).
 *
 * Follows the standard Lens convention: units of assetB per 1 unit of assetA.
 * price = (reserveB / 10^decimalsB) / (reserveA / 10^decimalsA)
 *       = (reserveB / reserveA) * 10^(decimalsA - decimalsB)
 */
export function calcSpotPrice(
  reserveA: bigint,
  reserveB: bigint,
  decimalsA: number = 7,
  decimalsB: number = 7
): number {
  if (reserveA <= 0n || reserveB <= 0n) return 0

  let num = reserveB
  let den = reserveA

  if (decimalsA > decimalsB) {
    num = num * (10n ** BigInt(decimalsA - decimalsB))
  } else if (decimalsB > decimalsA) {
    den = den * (10n ** BigInt(decimalsB - decimalsA))
  }

  // Exact division scaled by 10^18 to prevent precision loss before the ratio is taken
  const scaled = (num * 10n ** 18n) / den
  if (scaled > 0n) {
    return Number(scaled) / 1e18
  }
  return Number(num) / Number(den)
}

/**
 * Checks whether a derived spot price falls within the configurable sanity range.
 */
export function isPricePlausible(
  price: number,
  min: number = config.plausibility.minPrice,
  max: number = config.plausibility.maxPrice
): boolean {
  return price >= min && price <= max && Number.isFinite(price) && !Number.isNaN(price)
}

// ── Per-pool ingestion ────────────────────────────────────────────────────────

/**
 * Fetch reserves for a single pool, map them by token identity, compute spot price, and store a price point.
 * Skips silently on empty pool, unmatchable tokens, or RPC failure — does not throw.
 */
export async function ingestPool(
  poolEntry: PoolEntry,
  pair: WatchedPair,
  _fetchReserves: (poolAddress: string, network?: NetworkName) => Promise<[bigint, bigint] | null> = fetchPoolReserves,
  network: NetworkName = activeNetwork,
  _fetchDecimals: (tokenAddress: string, network?: NetworkName) => Promise<number | null> = fetchTokenDecimals,
  signal?: AbortSignal,
  _fetchToken0: (poolAddress: string, network?: NetworkName) => Promise<string | null> = fetchPoolToken0
): Promise<void> {
  try {
    // Cycle-deadline checkpoint (#351): an abandoned cycle does not start
    // another RPC simulation for a pool whose unit has not begun.
    if (signal?.aborted) return

    const reserves = await _fetchReserves(poolEntry.poolAddress, network)
    if (!reserves) {
      if (!signal?.aborted) recordVenueFailure(SOROSWAP_SOURCE, network)
      return
    }

    const [reserve0, reserve1] = reserves

    let token0Address = getCachedPoolToken0(poolEntry.poolAddress)
    if (!token0Address) {
      const fetched = await _fetchToken0(poolEntry.poolAddress, network)
      if (fetched) {
        setCachedPoolToken0(poolEntry.poolAddress, fetched)
        token0Address = fetched
      }
    }
    if (!token0Address) {
      log.debug({ pool: poolEntry.poolAddress }, 'could not determine token_0; skipping')
      if (!signal?.aborted) recordVenueFailure(SOROSWAP_SOURCE, network)
      return
    }
    // The pool was read. Whether it is empty, implausible or unchanged is
    // decided below and writes no row; the venue is alive either way (#219).
    recordVenueReadSuccess(SOROSWAP_SOURCE, network)

    let reserveA: bigint
    let reserveB: bigint
    let tokenAAddress: string
    let tokenBAddress: string
    let tokenADecimalsHint: number
    let tokenBDecimalsHint: number

    if (token0Address === poolEntry.tokenA.address) {
      reserveA = reserve0
      reserveB = reserve1
      tokenAAddress = poolEntry.tokenA.address
      tokenBAddress = poolEntry.tokenB.address
      tokenADecimalsHint = poolEntry.tokenA.decimals ?? 7
      tokenBDecimalsHint = poolEntry.tokenB.decimals ?? 7
    } else if (token0Address === poolEntry.tokenB.address) {
      reserveA = reserve1
      reserveB = reserve0
      tokenAAddress = poolEntry.tokenA.address
      tokenBAddress = poolEntry.tokenB.address
      tokenADecimalsHint = poolEntry.tokenA.decimals ?? 7
      tokenBDecimalsHint = poolEntry.tokenB.decimals ?? 7
    } else {
      log.debug(
        { pool: poolEntry.poolAddress, token0: token0Address, pair: pair.pairKey },
        'pool token_0 does not match pair tokens; skipping'
      )
      return
    }

    const decimalsA =
      (await _fetchDecimals(tokenAAddress, network)) ??
      tokenADecimalsHint
    const decimalsB =
      (await _fetchDecimals(tokenBAddress, network)) ??
      tokenBDecimalsHint

    const spotPrice = calcSpotPrice(reserveA, reserveB, decimalsA, decimalsB)

    if (spotPrice === 0) {
      log.debug({ pool: poolEntry.poolAddress, pair: pair.pairKey }, 'skipping empty pool')
      return
    }

    if (!isPricePlausible(spotPrice)) {
      log.warn(
        { pair: pair.pairKey, pool: poolEntry.poolAddress, spotPrice },
        `Derived price ${spotPrice} for ${pair.pairKey} (${poolEntry.poolAddress}) outside plausible range [${config.plausibility.minPrice}, ${config.plausibility.maxPrice}] — rejecting`
      )
      price_rejected_total.inc({
        pair: pair.pairKey,
        network,
        venue: 'soroswap',
        reason: 'out_of_bounds',
      })
      return
    }

    // Cycle-deadline checkpoint (#351), ahead of the write: nothing has been
    // written yet, so skipping leaves no partial state — the reserves are
    // re-read next cycle. The write itself is one upsert, so it commits whole
    // or not at all, and Soroswap keeps no cursor whose advance could be
    // separated from it.
    if (signal?.aborted) return

    const now = new Date()
    const { inserted } = await upsertPricePoints(
      [
        {
          assetA: pair.assetA.code,
          assetB: pair.assetB.code,
          pairKey: pair.pairKey,
          source: 'soroswap_amm' as const,
          poolId: poolEntry.poolAddress,
          price: spotPrice,
          baseVolume: 0,
          counterVolume: 0,
          ledger: 0,
          observedAt: now,
          sourceTime: null,
          timestamp: now,
          // #237: Soroswap snapshots are read via RPC simulation, so there is
          // no trade id to key on. The reserves ARE the pool state — identical
          // reserves yield the identical price, so deriving the id from them
          // makes a replayed batch (or an overlapping second instance reading
          // the same state) collide on the unique index instead of inserting
          // a duplicate. Must never be Date.now()/random.
          eventId: `soroswap-${poolEntry.poolAddress}-${reserve0}-${reserve1}`,
        },
      ],
        network
      )

    // The RPC poll succeeded even when the reserves were unchanged. Announce
    // a price update only when a new observation was actually stored.
    markIngestSuccess('Soroswap', network)
    if (inserted.length === 0) return
    recordVenueWrite(SOROSWAP_SOURCE, network)

    const trackerKey = pair.pairKey
    setLastPrice('Soroswap', network, trackerKey, spotPrice)

    publishPriceUpdate({
      pair: pair.pairKey,
      price: spotPrice,
      ts: (
        inserted[inserted.length - 1].sourceTime ??
        inserted[inserted.length - 1].observedAt ??
        inserted[inserted.length - 1].timestamp ??
        new Date()
      ).toISOString(),
      network,
    })


    log.info(
      { pair: pair.pairKey, pool: poolEntry.poolAddress, price: spotPrice },
      'ingested pool price'
    )
  } catch (err) {
    log.error({ pool: poolEntry.poolAddress, err }, 'ingestPool error')
    if (!signal?.aborted) recordVenueFailure(SOROSWAP_SOURCE, network)
  }
}

// ── Main per-pair logic ───────────────────────────────────────────────────────

/**
 * Discover Soroswap pools for a watched pair, then snapshot each pool's price.
 * Matches pair assets to token list by symbol; filters to watched pairs only.
 */
export async function ingestPair(
  pair: WatchedPair,
  tokens: SoroswapToken[],
  factoryAddress: string,
  _fetchPools: (
    factoryAddress: string,
    tokenA: string,
    tokenB: string,
    network?: NetworkName
  ) => Promise<FetchResult<string[]>> = fetchPoolsFromFactory,
  network: NetworkName = activeNetwork,
  signal?: AbortSignal
): Promise<void> {
  const tokenA = tokens.find(
    (t) => t.symbol.toUpperCase() === pair.assetA.code.toUpperCase()
  )
  const tokenB = tokens.find(
    (t) => t.symbol.toUpperCase() === pair.assetB.code.toUpperCase()
  )

  if (!tokenA || !tokenB) {
    log.debug({ pair: pair.pairKey }, 'no Soroswap token found; skipping')
    // The token list was read and does not hold this pair: an answer, not a failure (#219).
    recordVenueReadSuccess(SOROSWAP_SOURCE, network)
    return
  }

  const fetched = await _fetchPools(
    factoryAddress,
    tokenA.address,
    tokenB.address,
    network
  )

  if (!fetched.ok) {
    log.warn({ pair: pair.pairKey, err: fetched.error }, 'fetchPoolsFromFactory failed')
    recordSourceFailure(SOROSWAP_SOURCE, network, pair.pairKey, fetched.error)
    if (!signal?.aborted) recordVenueFailure(SOROSWAP_SOURCE, network)
    return
  }
  clearSourceFailure(SOROSWAP_SOURCE, network, pair.pairKey)

  const poolAddresses = fetched.data

  if (!poolAddresses.length) {
    log.debug({ pair: pair.pairKey }, 'no pools found; skipping')
    recordVenueReadSuccess(SOROSWAP_SOURCE, network)
    return
  }

  // Cycle-deadline checkpoint (#351): discovery above is one bounded RPC call
  // we cannot interrupt mid-flight; this is where an abandoned cycle stops
  // instead of scheduling a reserves read per pool after its deadline.
  if (signal?.aborted) return

  await Promise.all(
    poolAddresses.map((addr) =>
      ingestPool(
        { poolAddress: addr, tokenA, tokenB },
        pair,
        fetchPoolReserves,
        network,
        // `_fetchDecimals` sits between `network` and `signal` in the
        // signature, so pass the real implementation explicitly — omitting it
        // puts the AbortSignal in its place.
        fetchTokenDecimals,
        signal
      )
    )
  )
}

export const soroswapAdapter: VenueAdapter<PoolEntry, [bigint, bigint]> = {
  name: soroswapVenueDescription.name,
  kind: soroswapVenueDescription.kind,
  source: soroswapVenueDescription.source,
  onChain: true,
  sourceTimeCapability: { status: 'unavailable' },
  classification: 'primary',
  type: 'AMM DEX',
  description: 'Soroswap constant-product automated market maker on Soroban',

  isEnabled: soroswapVenueDescription.isEnabled,

  getPollIntervalMs(network: NetworkName): number {
    return getNetworkConfig(network).soroswap.pollIntervalMs
  },

  async discover(pair: WatchedPair, network: NetworkName): Promise<PoolEntry[]> {
    const netConfig = getNetworkConfig(network)
    const fetched = await fetchSoroswapTokenList(netConfig.soroswap.tokenListUrl)
    if (!fetched.ok) throw fetched.error
    const tokens = fetched.data
    const tokenA = tokens.find((t) => t.symbol.toUpperCase() === pair.assetA.code.toUpperCase())
    const tokenB = tokens.find((t) => t.symbol.toUpperCase() === pair.assetB.code.toUpperCase())
    if (!tokenA || !tokenB) return []

    const poolFetched = await fetchPoolsFromFactory(
      netConfig.soroswap.factoryAddress,
      tokenA.address,
      tokenB.address,
      network
    )
    if (!poolFetched.ok) throw poolFetched.error
    return poolFetched.data.map((addr) => ({ poolAddress: addr, tokenA, tokenB }))
  },

  async read(target: PoolEntry, _pair: WatchedPair, network: NetworkName): Promise<[bigint, bigint] | null> {
    await fetchPoolToken0(target.poolAddress, network)
    return fetchPoolReserves(target.poolAddress, network)
  },

  derive(raw: [bigint, bigint], target: PoolEntry, pair: WatchedPair, _network: NetworkName): VenuePricePoint[] {
    const [reserve0, reserve1] = raw
    // Without token_0 the order of the reserves is unknown, and a guess can invert the price (#632).
    const token0Address = getCachedPoolToken0(target.poolAddress)
    if (!token0Address) return []

    let reserveA: bigint
    let reserveB: bigint
    let decimalsA: number
    let decimalsB: number

    if (token0Address === target.tokenA.address) {
      reserveA = reserve0
      reserveB = reserve1
      decimalsA = target.tokenA.decimals ?? 7
      decimalsB = target.tokenB.decimals ?? 7
    } else if (token0Address === target.tokenB.address) {
      reserveA = reserve1
      reserveB = reserve0
      decimalsA = target.tokenA.decimals ?? 7
      decimalsB = target.tokenB.decimals ?? 7
    } else {
      return []
    }

    const spotPrice = calcSpotPrice(
      reserveA,
      reserveB,
      decimalsA,
      decimalsB
    )
    if (spotPrice === 0) return []

    if (!isPricePlausible(spotPrice)) {
      log.warn(
        { pair: pair.pairKey, pool: target.poolAddress, spotPrice },
        `Derived price ${spotPrice} for ${pair.pairKey} (${target.poolAddress}) outside plausible range [${config.plausibility.minPrice}, ${config.plausibility.maxPrice}] — rejecting`
      )
      price_rejected_total.inc({
        pair: pair.pairKey,
        network: _network,
        venue: 'soroswap',
        reason: 'out_of_bounds',
      })
      return []
    }

    const now = new Date()
    return [
      {
        assetA: pair.assetA.code,
        assetB: pair.assetB.code,
        pairKey: pair.pairKey,
        source: 'soroswap_amm',
        poolId: target.poolAddress,
        price: spotPrice,
        baseVolume: 0,
        counterVolume: 0,
        ledger: 0,
        observedAt: now,
        sourceTime: null,
        timestamp: now,
        // Same content-derived key as ingestPool above (#237): reserves, not
        // the clock, so the adapter path and the legacy path agree on identity.
        eventId: `soroswap-${target.poolAddress}-${reserve0}-${reserve1}`,
      },
    ]
  },

  async write(_points: VenuePricePoint[], target: PoolEntry, pair: WatchedPair, network: NetworkName): Promise<void> {
    await ingestPool(target, pair, fetchPoolReserves, network)
  },

  async ingestPair(pair: WatchedPair, network: NetworkName, signal?: AbortSignal): Promise<void> {
    // An abandoned cycle (#351) never asked Soroswap anything, so it is
    // neither a failure nor a success and leaves the recorded state alone.
    if (signal?.aborted) return
    const netConfig = getNetworkConfig(network)
    const fetched = await fetchSoroswapTokenList(netConfig.soroswap.tokenListUrl, signal)
    if (!fetched.ok) {
      // #329: without the token list no Soroswap pool can be priced, so the
      // venue has failed for this pair — not answered with nothing.
      recordSourceFailure(SOROSWAP_SOURCE, network, pair.pairKey, fetched.error)
      if (!signal?.aborted) recordVenueFailure(SOROSWAP_SOURCE, network)
      return
    }
    clearSourceFailure(SOROSWAP_SOURCE, network, pair.pairKey)
    const tokens = fetched.data
    if (tokens.length === 0) {
      recordVenueReadSuccess(SOROSWAP_SOURCE, network)
      return
    }
    await ingestPair(pair, tokens, netConfig.soroswap.factoryAddress, fetchPoolsFromFactory, network, signal)
  },

  _resetLastPrice,
  _getLastPrice,
}

export async function startSoroswapIngester(network: NetworkName = activeNetwork): Promise<void> {
  await startVenueAdapter(soroswapAdapter, network)
}
