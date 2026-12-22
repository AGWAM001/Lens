/**
 * Reflector Oracle Adapter
 *
 * Polls Reflector on-chain oracle contract prices via Soroban RPC simulation
 * and provides price data for the /compare/:asset comparison endpoint.
 *
 * Issue: #104, #329, #639
 */

import {
  Contract,
  rpc as SorobanRpc,
  TransactionBuilder,
  BASE_FEE,
  Keypair,
  scValToNative,
  Account,
  xdr,
} from '@stellar/stellar-sdk'
import { activeNetwork, getNetworkConfig, type NetworkName } from '../../config'
import { getRpcServer } from '../../network/clients'
import { createLogger } from '../../logger'
import { fetchOk, fetchFailed, type FetchResult } from '../fetchResult'
import { recordSourceFailure, clearSourceFailure } from '../sourceFailures'
import {
  assetFromScVal,
  assetToScVal,
  toSep40Asset,
  unscalePrice,
  type Sep40Asset,
} from '../../publish/sep40'
import type { OracleAdapter, OracleQuote } from './adapter'

const log = createLogger('oracle:reflector')

/** The oracle's key in the source-failure record. */
export const REFLECTOR_SOURCE = 'reflector'

// Ephemeral fee payer — simulation only, no real funds needed
const FEE_PAYER = Keypair.random()

export interface ReflectorPrice {
  asset: string
  price: number
  timestamp: number
}

/** Reflector implementation of the shared oracle adapter contract. */
export const reflectorOracleAdapter: OracleAdapter = {
  name: 'reflector',
  isConfigured(network) {
    return getNetworkConfig(network).oracle.enabled
  },
  getPrice(asset, network) {
    return getCachedReflectorPrice(asset, network)
  },
}

type NetworkConfig = ReturnType<typeof getNetworkConfig>
type ReflectorAssetKind = 'stellar' | 'other'

interface ReflectorFeedInfo {
  /** Value returned by the contract's SEP-40 `decimals()`. */
  decimals: number
  /** Variant returned by the contract's SEP-40 `base()`. */
  baseKind: ReflectorAssetKind
}

// `decimals()` and `base()` are feed properties, not per-price data: read them
// once per network and reuse the result for every price on that network.
const _feedInfoCache = new Map<NetworkName, Promise<ReflectorFeedInfo>>()

/** Test hook: forget cached feed properties. */
export function _resetReflectorFeedCache(): void {
  _feedInfoCache.clear()
}

async function simulateContractCall(
  rpc: ReturnType<typeof getRpcServer>,
  contract: Contract,
  netConfig: NetworkConfig,
  functionName: string,
  args: xdr.ScVal[] = []
): Promise<xdr.ScVal> {
  const account = new Account(FEE_PAYER.publicKey(), '0')
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: netConfig.network.passphrase,
  })
    .addOperation(contract.call(functionName, ...args))
    .setTimeout(30)
    .build()

  const result = await rpc.simulateTransaction(tx)
  if (!SorobanRpc.Api.isSimulationSuccess(result)) {
    const detail = (result as { error?: unknown }).error
    throw new Error(
      detail === undefined
        ? `Reflector ${functionName} simulation failed`
        : `Reflector ${functionName} simulation failed: ${String(detail)}`
    )
  }

  const retval = (result as any).result?.retval as xdr.ScVal | undefined
  if (!retval) {
    throw new Error(`Reflector ${functionName} returned no value`)
  }
  return retval
}

async function readReflectorFeedInfo(
  rpc: ReturnType<typeof getRpcServer>,
  contract: Contract,
  netConfig: NetworkConfig
): Promise<ReflectorFeedInfo> {
  const decimalsRetval = await simulateContractCall(rpc, contract, netConfig, 'decimals')
  const decimalsNative = scValToNative(decimalsRetval)
  const decimals = typeof decimalsNative === 'number' ? decimalsNative : Number(decimalsNative)
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new Error(
      `Reflector decimals() returned ${String(decimalsNative)}, not an integer between 0 and 36`
    )
  }

  const baseRetval = await simulateContractCall(rpc, contract, netConfig, 'base')
  let baseKind: ReflectorAssetKind
  try {
    baseKind = assetFromScVal(baseRetval).kind
  } catch (err) {
    throw new Error(`Reflector base() did not return a SEP-40 Asset: ${(err as Error).message}`)
  }

  return { decimals, baseKind }
}

function getReflectorFeedInfo(
  rpc: ReturnType<typeof getRpcServer>,
  contract: Contract,
  netConfig: NetworkConfig,
  network: NetworkName
): Promise<ReflectorFeedInfo> {
  const cached = _feedInfoCache.get(network)
  if (cached) return cached

  const pending = readReflectorFeedInfo(rpc, contract, netConfig)
  _feedInfoCache.set(network, pending)
  // A failed read must not poison the cache: the next call retries and reports
  // the failure again instead of replaying the old rejection forever.
  pending.catch(() => {
    if (_feedInfoCache.get(network) === pending) _feedInfoCache.delete(network)
  })
  return pending
}

/**
 * Pick the SEP-40 `Asset` variant for a requested code.
 *
 * Reflector's public interface (https://reflector.network/docs/interface)
 * defines `Asset::Stellar(Address)` "for Stellar Classic and Soroban assets"
 * and `Asset::Other(Symbol)` "for any external currencies/tokens/assets/symbols".
 * `base()` tells us which kind of feed the contract serves: a Stellar-asset
 * feed is denominated in a Stellar asset, while the CEX/DEX ticker feeds report
 * `Other("USD")`. For a Stellar-asset feed, resolve the code through the
 * watched pairs so the issuer-qualified asset contract can be derived. Native
 * XLM and external tickers use `Other(symbol)`.
 */
function reflectorAssetForCode(
  assetCode: string,
  network: NetworkName,
  netConfig: NetworkConfig,
  baseKind: ReflectorAssetKind
): Sep40Asset {
  const code = assetCode.trim().toUpperCase()
  const pairs = (netConfig as Partial<NetworkConfig>).pairs
  if (baseKind === 'stellar' && pairs) {
    for (const pair of pairs) {
      for (const asset of [pair.assetA, pair.assetB]) {
        if (asset.code.toUpperCase() === code && asset.issuer) {
          return toSep40Asset({ code: asset.code, issuer: asset.issuer }, network)
        }
      }
    }
  }
  return toSep40Asset({ code, issuer: null }, network)
}

/**
 * Fetch the latest price for a given asset code from the Reflector oracle on
 * the given network (#329, #639).
 *
 * - `{ ok: true, data: price }` — the oracle answered with a price.
 * - `{ ok: true, data: null }` — there is genuinely nothing to read: no
 *   Reflector deployment on this network, or the oracle has no price for the
 *   asset.
 * - `{ ok: false, error }` — the oracle could not be read (RPC unreachable,
 *   simulation failed, or `decimals()` / `base()` failed). Logged here and
 *   recorded by the cache wrapper, never silently defaulted.
 */
export async function fetchReflectorPrice(
  assetCode: string,
  network: NetworkName = activeNetwork
): Promise<FetchResult<ReflectorPrice | null>> {
  const netConfig = getNetworkConfig(network)
  // `oracle.enabled` already implies a non-empty reflectorContractId (config.ts),
  // so this single check subsumes the contract-id guard.
  if (!netConfig.oracle.enabled) return fetchOk(null)

  try {
    const rpc = getRpcServer(network)
    const contract = new Contract(netConfig.oracle.reflectorContractId)

    const feed = await getReflectorFeedInfo(rpc, contract, netConfig, network)
    const asset = reflectorAssetForCode(assetCode, network, netConfig, feed.baseKind)
    const retval = await simulateContractCall(rpc, contract, netConfig, 'lastprice', [
      assetToScVal(asset),
    ])

    const raw = scValToNative(retval) as {
      price?: bigint
      timestamp?: bigint
    } | null

    if (!raw || raw.price === undefined) return fetchOk(null)

    const scaled = typeof raw.price === 'bigint' ? raw.price : BigInt(raw.price)
    const price = unscalePrice(scaled, feed.decimals)

    return fetchOk({
      asset: assetCode.toUpperCase(),
      price,
      timestamp: Number(raw.timestamp ?? 0),
    })
  } catch (err) {
    log.error({ asset: assetCode, network, err }, 'failed to read reflector price')
    return fetchFailed(err)
  }
}

// In-memory cache (60 s TTL) to avoid hammering RPC on every comparison request
const _cache = new Map<string, { quote: OracleQuote; fetchedAt: number }>()
const CACHE_TTL_MS = 60_000

export async function getCachedReflectorPrice(
  asset: string,
  network: NetworkName = activeNetwork
): Promise<OracleQuote | null> {
  const key = `${network}:${asset.toUpperCase()}`
  const entry = _cache.get(key)
  if (entry && Date.now() - entry.fetchedAt < CACHE_TTL_MS) {
    return entry.quote
  }
  const fetched = await fetchReflectorPrice(asset, network)
  if (!fetched.ok) {
    // #329: the OracleAdapter contract still answers null, but the failure is
    // recorded so it is retrievable (and on /status), not just logged.
    recordSourceFailure(REFLECTOR_SOURCE, network, asset.toUpperCase(), fetched.error)
    return null
  }
  clearSourceFailure(REFLECTOR_SOURCE, network, asset.toUpperCase())
  const fresh = fetched.data
  if (fresh) {
    const quote = { price: fresh.price, timestamp: fresh.timestamp }
    _cache.set(key, { quote, fetchedAt: Date.now() })
    return quote
  }
  return null
}
