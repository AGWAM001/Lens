import { Asset } from '@stellar/stellar-sdk'
import type { AssetId, WatchedPair } from '../types'

/**
 * Asset identity for Horizon records (#656).
 *
 * A Stellar asset is identified by its type, code AND issuer — the code alone
 * identifies nothing, because anyone can issue an asset called "USDC" (or
 * "XLM"). Trade direction used to be decided by comparing only the base
 * asset's code with the watched pair's assetA code, so for a pair whose two
 * sides share a code under different issuers the base always looked like
 * assetA: the price came out inverted and the volumes swapped whenever
 * Horizon put assetB first.
 */

/** A Horizon asset as it appears on a trade or in a pool reserve. */
export interface HorizonAssetRef {
  /** Horizon's asset type: 'native', 'credit_alphanum4' or 'credit_alphanum12'. */
  type?: string | null
  code?: string | null
  issuer?: string | null
}

/** The base asset of a Horizon trade record. */
export function horizonTradeBaseAsset(trade: any): HorizonAssetRef {
  return {
    type: trade?.base_asset_type ?? null,
    code: trade?.base_asset_code ?? null,
    issuer: trade?.base_asset_issuer ?? null,
  }
}

/**
 * One reserve of a Horizon liquidity pool, whose asset is spelled 'native'
 * or 'CODE:ISSUER'. The type is implied by the code length, exactly as
 * Horizon itself classifies it.
 */
export function horizonReserveAsset(reserve: any): HorizonAssetRef {
  const asset = typeof reserve?.asset === 'string' ? reserve.asset : ''
  if (asset === 'native') return { type: 'native', code: 'XLM', issuer: null }
  const colon = asset.indexOf(':')
  if (colon <= 0) return { type: null, code: asset || null, issuer: null }
  const code = asset.slice(0, colon)
  return {
    type: code.length <= 4 ? 'credit_alphanum4' : 'credit_alphanum12',
    code,
    issuer: asset.slice(colon + 1) || null,
  }
}

/** Short label for log lines: 'native', 'CODE:ISSUER', or 'unknown'. */
export function horizonAssetLabel(ref: HorizonAssetRef): string {
  if (ref.type === 'native') return 'native'
  if (ref.code && ref.issuer) return `${ref.code}:${ref.issuer}`
  return 'unknown'
}

function matchesSide(ref: HorizonAssetRef, side: AssetId): boolean {
  if (ref.type === 'native') {
    // Native XLM is the one asset with no issuer. An issued asset that
    // happens to be called XLM is a different asset and must not match here.
    return side.issuer === null && side.code.toUpperCase() === 'XLM'
  }
  if (ref.type !== 'credit_alphanum4' && ref.type !== 'credit_alphanum12') return false
  if (!ref.code || !ref.issuer) return false
  // The type Horizon reports must agree with the code it reports; a record
  // that contradicts itself is not evidence for either side of the pair.
  const expectedType = ref.code.length <= 4 ? 'credit_alphanum4' : 'credit_alphanum12'
  if (ref.type !== expectedType) return false
  return side.code === ref.code && side.issuer === ref.issuer
}

/**
 * Is Horizon's base asset the watched pair's assetA?
 *
 * Returns true when the base asset is assetA, false when it is assetB, and
 * null when it is neither — in which case the caller must skip the record
 * rather than guess a direction, because a guessed direction is a confident
 * wrong price.
 */
export function isHorizonBaseAssetA(ref: HorizonAssetRef, pair: WatchedPair): boolean | null {
  if (matchesSide(ref, pair.assetA)) return true
  if (matchesSide(ref, pair.assetB)) return false
  return null
}

/**
 * The SDK asset for a watched-pair side. Only an asset with no issuer is
 * native; an issued asset called XLM stays the issued asset it is, instead
 * of silently querying Horizon's native-XLM order book.
 */
export function toStellarAsset(asset: AssetId): Asset {
  if (!asset.issuer) return Asset.native()
  return new Asset(asset.code, asset.issuer)
}
