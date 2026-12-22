import { legacyReadPriceAccess } from '../api/legacyAccess'
import { createLogger } from '../logger'
import type { FastifyInstance } from 'fastify'
import { pgPool } from '../db'
import { activeNetwork, type NetworkName } from '../config'
import { getActivePairs } from '../pairsRegistry'
import type { WatchedPair } from '../types'
import '../middleware/network'

import { apiError } from '../errors'
const log = createLogger('correlation')

/**
 * Supported correlation windows and their duration in minutes.
 */
export const CORRELATION_WINDOWS: Record<string, number> = {
  '5m': 5,
  '15m': 15,
  '1h': 60,
  '24h': 1440,
  '7d': 10080,
  '30d': 43200,
} as const

export type CorrelationWindow = keyof typeof CORRELATION_WINDOWS
export const SUPPORTED_WINDOWS = Object.keys(CORRELATION_WINDOWS) as CorrelationWindow[]

/**
 * Minimum overlapping samples required to compute a meaningful Pearson correlation coefficient.
 * When overlapping samples are fewer than 3, the sample variance or covariance has 0 degrees of freedom,
 * or insufficient statistical significance.
 */
export const MIN_CORRELATION_SAMPLES = 3

/** Quote asset every requested asset is priced in when `quote` is omitted. */
export const DEFAULT_CORRELATION_QUOTE = 'USDC'

/** Maximum number of distinct assets in one request. Over it is a 400 invalid_parameter. */
export const MAX_CORRELATION_ASSETS = 10

/** How the coefficient is computed. Reported in the response as `method`. */
export const CORRELATION_METHOD = 'pearson_simple_returns'

const ASSET_CODE_RE = /^[A-Z0-9]{1,12}$/

export interface PairProvenance {
  sampleCount: number
  venues: string[]
  oldestSample: string | null
  newestSample: string | null
}

export type PairStatus = 'computed' | 'insufficient' | 'zero_variance'

/**
 * Machine-readable reason a cell has no coefficient; `null` on computed cells.
 * Checked in this order, so a cell reports the first that applies:
 * - `ambiguous_asset`: one side's code matches more than one watched pair
 *   against the quote (two issuers share the code, or the quote's code does).
 *   Pooling them would correlate a blend of different assets, so it is refused.
 * - `no_quote_pair`: one side has no watched pair against the quote asset, so
 *   it cannot be priced in that quote. No cross rate is guessed.
 * - `no_data_in_window`: one side has a pair against the quote, but no price
 *   was stored for it in the window.
 * - `insufficient_overlap`: both sides are priced in the quote, but fewer than
 *   {@link MIN_CORRELATION_SAMPLES} returns cover the same bucket intervals.
 * - `zero_variance`: one side's returns never change, so the coefficient is undefined.
 */
export type PairReason =
  | 'ambiguous_asset'
  | 'no_quote_pair'
  | 'no_data_in_window'
  | 'insufficient_overlap'
  | 'zero_variance'

export interface CorrelationCell {
  assetA: string
  assetB: string
  coefficient: number | null
  status: PairStatus
  reason: PairReason | null
  sampleCount: number
  provenance: PairProvenance
}

/** Bucket width in seconds for a window. */
export function bucketSecondsFor(windowMinutes: number): number {
  if (windowMinutes <= 60) return 60
  if (windowMinutes <= 1440) return 300
  if (windowMinutes <= 10080) return 3600
  return 14400
}

/**
 * Computes the Pearson correlation coefficient between two numeric series of equal length.
 * r = Σ((x - x̄)(y - ȳ)) / sqrt(Σ(x - x̄)² * Σ(y - ȳ)²)
 *
 * Returns null when there are too few samples and also when either series has
 * zero variance: the coefficient is undefined there, and 0 would wrongly claim
 * "unrelated". Use {@link hasZeroVariance} to tell the two cases apart.
 */
export function computePearsonCorrelation(x: number[], y: number[]): number | null {
  const n = x.length
  if (n !== y.length || n < MIN_CORRELATION_SAMPLES) return null

  let sumX = 0
  let sumY = 0
  for (let i = 0; i < n; i++) {
    sumX += x[i]
    sumY += y[i]
  }
  const meanX = sumX / n
  const meanY = sumY / n

  let num = 0
  let denX = 0
  let denY = 0

  for (let i = 0; i < n; i++) {
    const dx = x[i] - meanX
    const dy = y[i] - meanY
    num += dx * dy
    denX += dx * dx
    denY += dy * dy
  }

  const den = Math.sqrt(denX * denY)
  // Constant series: the coefficient is undefined, not zero.
  if (den === 0 || !Number.isFinite(den)) return null

  const r = num / den
  // Bound to [-1, 1] against floating point inaccuracies
  return Math.max(-1, Math.min(1, parseFloat(r.toFixed(6))))
}

/** True when every value in the series is identical (no variance). */
export function hasZeroVariance(x: number[]): boolean {
  return x.length > 0 && x.every(v => v === x[0])
}

/**
 * How each requested asset is priced in the quote: the one watched pair
 * between them, or why there is none.
 */
export interface QuoteResolution {
  /** asset code -> pair_key of its only watched pair against the quote. */
  pairKeys: Map<string, string>
  /** Assets with no watched pair against the quote. */
  unquoted: string[]
  /** Assets whose code matches more than one pair against the quote, with those pair keys. */
  ambiguous: Record<string, string[]>
}

/**
 * Match each asset to its pair against the quote by code, case-insensitively
 * on both sides (codes are case-sensitive on Stellar, but requests are
 * upper-cased, so `yxlm` and `yXLM` both find a stored `yXLM`).
 *
 * A code is not an asset: two issuers can share one. When an asset's code, or
 * the quote's, matches more than one pair, the asset is refused rather than
 * pooled across pairs.
 */
export function resolveQuotePairs(
  assets: readonly string[],
  quote: string,
  watched: readonly WatchedPair[]
): QuoteResolution {
  const up = (c: string) => c.toUpperCase()
  const q = up(quote)
  const pairKeys = new Map<string, string>()
  const unquoted: string[] = []
  const ambiguous: Record<string, string[]> = {}
  for (const asset of assets) {
    const a = up(asset)
    const keys = Array.from(
      new Set(
        watched
          .filter(
            p =>
              (up(p.assetA.code) === a && up(p.assetB.code) === q) ||
              (up(p.assetB.code) === a && up(p.assetA.code) === q)
          )
          .map(p => p.pairKey)
      )
    ).sort()
    if (keys.length === 0) unquoted.push(asset)
    else if (keys.length > 1) ambiguous[asset] = keys
    else pairKeys.set(asset, keys[0])
  }
  return { pairKeys, unquoted, ambiguous }
}

/**
 * Returns one row per asset per bucket. Each asset is read only from its
 * resolved pair (see {@link resolveQuotePairs}), so the scan is an index probe
 * on (network, pair_key, timestamp) per asset, not a timestamp range scan.
 *
 * - The stored price is asset_b per asset_a (see src/routes/snapshot.ts). When
 *   the quote is asset_b the price is already quote per asset; when the quote
 *   is asset_a it is inverted. Codes compare case-insensitively.
 * - Rows of the pair whose sides are not exactly (asset, quote) are dropped, so
 *   a mislabelled row can never be read in the wrong direction.
 * - The bucket close is the last trade in the bucket. The return is the change
 *   from the asset's previous bucket close, computed in numeric so no price
 *   leaves the database as a float. `prev_bucket` lets the caller compare only
 *   returns that span the same interval.
 *
 * $1 network, $2 pair keys, $3 asset per pair key (same order), $4 quote
 * (upper-cased), $5 window start, $6 bucket seconds.
 */
export const CORRELATION_SQL = `WITH resolved AS (
  SELECT * FROM unnest($2::text[], $3::text[]) AS r(pair_key, asset)
),
quoted AS (
  SELECT
    r.asset,
    CASE WHEN upper(p.asset_b) = $4 THEN p.price::numeric ELSE 1 / p.price::numeric END AS quote_price,
    p.source,
    p.timestamp
  FROM resolved r
  JOIN price_points p ON p.pair_key = r.pair_key
  WHERE p.network = $1
    AND p.timestamp >= $5
    AND p.price > 0
    AND (
      (upper(p.asset_a) = upper(r.asset) AND upper(p.asset_b) = $4)
      OR (upper(p.asset_b) = upper(r.asset) AND upper(p.asset_a) = $4)
    )
),
bucketed AS (
  SELECT
    asset,
    floor(EXTRACT(EPOCH FROM timestamp) / $6)::bigint AS bucket,
    (array_agg(quote_price ORDER BY timestamp DESC))[1] AS close,
    array_agg(DISTINCT source) AS venues,
    min(timestamp) AS oldest,
    max(timestamp) AS newest
  FROM quoted
  GROUP BY asset, bucket
)
SELECT
  asset,
  bucket,
  LAG(bucket) OVER w AS prev_bucket,
  (close / LAG(close) OVER w - 1)::text AS ret,
  venues,
  oldest,
  newest
FROM bucketed
WINDOW w AS (PARTITION BY asset ORDER BY bucket)
ORDER BY asset, bucket`

interface BucketRow {
  /** Return from the previous bucket close; null on the asset's first bucket. */
  ret: number | null
  prevBucket: number | null
  venues: string[]
  oldest: string
  newest: string
}

function toIso(v: unknown): string {
  return new Date(v as string | Date).toISOString()
}

function parseVenues(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String)
  // node-postgres parses text[] into an array; tolerate the '{a,b}' literal too.
  if (typeof v === 'string') return v.replace(/^{|}$/g, '').split(',').filter(Boolean)
  return []
}

function parseAssetList(raw: string | string[] | undefined): string[] {
  const out: string[] = []
  if (raw) {
    for (const item of Array.isArray(raw) ? raw : [raw]) {
      out.push(...item.split(',').map(s => s.trim()))
    }
  }
  return Array.from(new Set(out.filter(Boolean).map(a => a.toUpperCase())))
}

export interface CorrelationRequest {
  network: NetworkName
  /** Upper-cased, de-duplicated asset codes, 2 to MAX_CORRELATION_ASSETS of them. */
  assets: string[]
  /** Upper-cased quote code, not among `assets`. */
  quote: string
  window: CorrelationWindow
  /** Pairs the assets may be priced from; the route passes the network's watched pairs. */
  watched: readonly WatchedPair[]
  /** End of the window. Defaults to now. */
  now?: Date
}

/**
 * Compute the correlation response for a validated request. Exported so the
 * real-Postgres suite runs the same code path as the route.
 */
export async function computeCorrelation(req: CorrelationRequest) {
  const { network, assets: assetList, quote, window: rawWindow, watched } = req
  const windowMinutes = CORRELATION_WINDOWS[rawWindow]
  const bucketSeconds = bucketSecondsFor(windowMinutes)
  const endTime = req.now ?? new Date()
  const startTime = new Date(endTime.getTime() - windowMinutes * 60 * 1000)

  const resolution = resolveQuotePairs(assetList, quote, watched)
  const resolvedAssets = Array.from(resolution.pairKeys.keys())

  // Nothing to read when no asset resolved to a pair: skip the query.
  const rows: any[] =
    resolvedAssets.length === 0
      ? []
      : (
          await pgPool.query(CORRELATION_SQL, [
            network,
            resolvedAssets.map(a => resolution.pairKeys.get(a)!),
            resolvedAssets,
            quote,
            startTime,
            bucketSeconds,
          ])
        ).rows

  // Per asset: bucket index -> bucket row.
  const assetBuckets = new Map<string, Map<number, BucketRow>>()
  for (const a of assetList) assetBuckets.set(a, new Map())

  for (const row of rows) {
    const buckets = assetBuckets.get(String(row.asset))
    if (!buckets) continue
    // A return is a dimensionless ratio, not a price.
    const ret = row.ret == null ? null : Number(row.ret)
    buckets.set(Number(row.bucket), {
      ret: ret != null && Number.isFinite(ret) ? ret : null,
      prevBucket: row.prev_bucket == null ? null : Number(row.prev_bucket),
      venues: parseVenues(row.venues),
      oldest: toIso(row.oldest),
      newest: toIso(row.newest),
    })
  }

  /** Why an asset alone cannot be correlated, or null when it has data. */
  const assetProblem = (a: string): PairReason | null => {
    if (a in resolution.ambiguous) return 'ambiguous_asset'
    if (!resolution.pairKeys.has(a)) return 'no_quote_pair'
    if (assetBuckets.get(a)!.size === 0) return 'no_data_in_window'
    return null
  }
  const REASON_ORDER: PairReason[] = ['ambiguous_asset', 'no_quote_pair', 'no_data_in_window']

  const evaluate = (assetA: string, assetB: string): Omit<CorrelationCell, 'assetA' | 'assetB'> => {
    const bucketsA = assetBuckets.get(assetA)!
    const bucketsB = assetBuckets.get(assetB)!

    // A pair of returns counts only when both assets moved over the same
    // interval: same bucket and same previous bucket.
    const seriesA: number[] = []
    const seriesB: number[] = []
    const venues = new Set<string>()
    let oldest: string | null = null
    let newest: string | null = null

    const indices = Array.from(bucketsA.keys()).sort((x, y) => x - y)
    for (const idx of indices) {
      const bA = bucketsA.get(idx)!
      const bB = bucketsB.get(idx)
      if (!bB || bA.ret == null || bB.ret == null) continue
      if (bA.prevBucket == null || bA.prevBucket !== bB.prevBucket) continue
      seriesA.push(bA.ret)
      seriesB.push(bB.ret)
      const touched = [bA, bB, bucketsA.get(bA.prevBucket), bucketsB.get(bB.prevBucket)]
      for (const b of touched) {
        if (!b) continue
        b.venues.forEach(v => venues.add(v))
        if (!oldest || b.oldest < oldest) oldest = b.oldest
        if (!newest || b.newest > newest) newest = b.newest
      }
    }

    const sampleCount = seriesA.length
    let coefficient: number | null = null
    let status: PairStatus = 'insufficient'
    let reason: PairReason | null

    const problems = [assetProblem(assetA), assetProblem(assetB)]
    const assetReason = REASON_ORDER.find(r => problems.includes(r))

    if (assetReason) {
      reason = assetReason
    } else if (sampleCount < MIN_CORRELATION_SAMPLES) {
      reason = 'insufficient_overlap'
    } else if (hasZeroVariance(seriesA) || hasZeroVariance(seriesB)) {
      status = 'zero_variance'
      reason = 'zero_variance'
    } else {
      coefficient = assetA === assetB ? 1 : computePearsonCorrelation(seriesA, seriesB)
      if (coefficient == null) {
        status = 'zero_variance'
        reason = 'zero_variance'
      } else {
        status = 'computed'
        reason = null
      }
    }

    return {
      coefficient,
      status,
      reason,
      sampleCount,
      provenance: { sampleCount, venues: Array.from(venues).sort(), oldestSample: oldest, newestSample: newest },
    }
  }

  const matrix: Record<string, Record<string, number | null>> = {}
  const sampleCounts: Record<string, Record<string, number>> = {}
  const cells: CorrelationCell[] = []
  for (const a of assetList) {
    matrix[a] = {}
    sampleCounts[a] = {}
  }

  for (let i = 0; i < assetList.length; i++) {
    for (let j = i; j < assetList.length; j++) {
      const assetA = assetList[i]
      const assetB = assetList[j]
      const result = evaluate(assetA, assetB)
      matrix[assetA][assetB] = result.coefficient
      matrix[assetB][assetA] = result.coefficient
      sampleCounts[assetA][assetB] = result.sampleCount
      sampleCounts[assetB][assetA] = result.sampleCount
      cells.push({ assetA, assetB, ...result })
      if (i !== j) {
        cells.push({ assetA: assetB, assetB: assetA, ...result, provenance: { ...result.provenance } })
      }
    }
  }

  return {
    network,
    window: rawWindow,
    quote,
    method: CORRELATION_METHOD,
    bucketSeconds,
    startTime: startTime.toISOString(),
    endTime: endTime.toISOString(),
    assets: assetList,
    unquotedAssets: resolution.unquoted,
    ambiguousAssets: resolution.ambiguous,
    matrix,
    sampleCounts,
    pairs: cells,
  }
}

export async function registerCorrelationRoutes(app: FastifyInstance) {
  /**
   * GET /correlation?assets=XLM,EURC,AQUA&quote=USDC&window=24h&network=testnet
   * Or: GET /correlation?assets=XLM&assets=EURC
   */
  app.get<{
    Querystring: {
      assets?: string | string[]
      quote?: string
      window?: string
      network?: string
    }
  }>('/correlation', { config: legacyReadPriceAccess() }, async (req, reply) => {
    const assetList = parseAssetList(req.query.assets)

    if (assetList.length === 0) {
      return reply.status(400).send(apiError('missing_parameter', 'assets parameter is required'))
    }
    if (assetList.length < 2) {
      return reply.status(400).send(apiError('invalid_parameter', 'At least 2 assets are required to compute correlation'))
    }
    if (assetList.length > MAX_CORRELATION_ASSETS) {
      return reply
        .status(400)
        .send(apiError('invalid_parameter', `At most ${MAX_CORRELATION_ASSETS} assets are allowed; got ${assetList.length}`))
    }

    const quote = (req.query.quote ?? DEFAULT_CORRELATION_QUOTE).trim().toUpperCase()
    if (!ASSET_CODE_RE.test(quote)) {
      return reply.status(400).send(apiError('invalid_parameter', 'quote must be an asset code of 1 to 12 letters or digits'))
    }
    if (assetList.includes(quote)) {
      return reply
        .status(400)
        .send(apiError('invalid_parameter', `The quote asset ${quote} cannot also be in assets; choose a different quote`))
    }

    const rawWindow = req.query.window ?? '24h'
    if (!(rawWindow in CORRELATION_WINDOWS)) {
      return reply.status(400).send({
        ...apiError('bad_window', `window must be one of: ${SUPPORTED_WINDOWS.join(', ')}`),
      })
    }

    const requestedNetwork = req.query.network
    if (requestedNetwork !== undefined && requestedNetwork !== 'testnet' && requestedNetwork !== 'mainnet') {
      return reply.status(400).send(apiError('bad_network', 'network must be one of: testnet, mainnet'))
    }

    const network: NetworkName = req.network ?? (requestedNetwork as NetworkName) ?? activeNetwork

    try {
      return await computeCorrelation({
        network,
        assets: assetList,
        quote,
        window: rawWindow as CorrelationWindow,
        watched: getActivePairs(network),
      })
    } catch (err) {
      log.error({ err }, 'correlation computation failed')
      return reply.status(500).send(apiError('internal_error', 'Correlation computation failed'))
    }
  })
}
