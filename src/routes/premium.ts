import type { FastifyInstance } from 'fastify'
import { prisma } from '../db'
import { config, activeNetwork, type NetworkName } from '../config'
import { getOnChainSources } from '../ingest/venues'
import '../middleware/network'
import { findWatchedPair } from '../utils/watchedPair'
import { getEnvironment } from '../environment'
import { apiError } from '../errors'
import type { AssetId } from '../types'

export const ON_CHAIN_SOURCES: readonly string[] = getOnChainSources()

/**
 * Exact decimal arithmetic for prices.
 *
 * Stored prices are `Decimal(36, 18)` and arrive as Prisma Decimals (or, in
 * tests, plain numbers). Every comparison, inversion and spread below is
 * done on a bigint rational parsed from the value's decimal string, never
 * through a float: inverting `0.105` as `1 / 0.105` in IEEE-754 and then
 * deriving a spread from the result compounds representation error into a
 * number clients branch on. The single narrowing to a JSON number happens
 * at the serialization edge, from the exact decimal string, matching the
 * convention in src/pricing/precision.ts.
 */
interface Rational {
  /** Signed numerator. */
  num: bigint
  /** Denominator, always positive. */
  den: bigint
}

const DECIMAL_RE = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/

/** Parse a stored price (Decimal, number or string) into an exact rational. */
function parsePrice(value: unknown): Rational | null {
  if (value === null || value === undefined) return null
  const text = String(value).trim()
  const match = DECIMAL_RE.exec(text)
  if (!match) return null
  const [, sign, intPart, fracPart = '', expPart] = match
  if (!intPart && !fracPart) return null
  const coeff = BigInt(`${intPart}${fracPart}` || '0')
  const scale = fracPart.length - (expPart ? parseInt(expPart, 10) : 0)
  const signed = sign === '-' ? -coeff : coeff
  if (scale >= 0) return { num: signed, den: 10n ** BigInt(scale) }
  return { num: signed * 10n ** BigInt(-scale), den: 1n }
}

/** The same price quoted the other way round: assetA-per-assetB. */
function invert(price: Rational): Rational {
  // Callers only invert positive prices (checked before use), so the
  // denominator stays positive.
  return { num: price.den, den: price.num }
}

function compare(a: Rational, b: Rational): number {
  const lhs = a.num * b.den
  const rhs = b.num * a.den
  return lhs < rhs ? -1 : lhs > rhs ? 1 : 0
}

/** Round num/den to the nearest integer, halves away from zero. den > 0. */
function roundDiv(num: bigint, den: bigint): bigint {
  const negative = num < 0n
  const abs = negative ? -num : num
  const rounded = (2n * abs + den) / (2n * den)
  return negative ? -rounded : rounded
}

/**
 * Render a rational as a decimal string with 19 significant digits — one
 * more than the price column's scale, so the JSON number it narrows to is
 * the correctly rounded double of the exact value.
 */
function rationalToDecimalString(value: Rational): string {
  if (value.num === 0n) return '0'
  const negative = value.num < 0n
  const num = negative ? -value.num : value.num
  // value lies within a factor of ten of 10^exponent; scaling by
  // 10^(18-exponent) brings it to ~19 significant digits.
  const exponent = num.toString().length - value.den.toString().length
  const scale = 18 - exponent
  const scaled =
    scale >= 0
      ? roundDiv(num * 10n ** BigInt(scale), value.den)
      : roundDiv(num, value.den * 10n ** BigInt(-scale))
  const digits = scaled.toString()
  const point = digits.length - scale
  let rendered: string
  if (point <= 0) {
    rendered = `0.${'0'.repeat(-point)}${digits}`
  } else if (point >= digits.length) {
    rendered = digits + '0'.repeat(point - digits.length)
  } else {
    rendered = `${digits.slice(0, point)}.${digits.slice(point)}`
  }
  if (rendered.includes('.')) {
    rendered = rendered.replace(/0+$/, '').replace(/\.$/, '')
  }
  return negative ? `-${rendered}` : rendered
}

/**
 * spreadBps = (cex - onChain) / onChain * 10000, rounded to 2 decimal
 * places, computed exactly on the oriented rationals so its sign follows
 * the direction the caller asked for.
 */
function spreadBps(onChain: Rational, cex: Rational): number {
  const diffNum = cex.num * onChain.den - onChain.num * cex.den
  const diffDen = cex.den * onChain.den
  // (diff / onChain) * 10000, kept at 100x so the result carries 2dp.
  const scaled = roundDiv(diffNum * onChain.den * 1_000_000n, diffDen * onChain.num)
  return Number(rationalToDecimalString({ num: scaled, den: 100n }))
}

function parseRequestedAsset(asset: string): { code: string; issuer: string | null } {
  if (asset.toLowerCase() === 'native') return { code: 'XLM', issuer: null }
  const [code, issuer] = asset.split(':')
  return { code: (code ?? '').toUpperCase(), issuer: issuer ?? null }
}

function matchesSide(requested: string, side: AssetId): boolean {
  const q = parseRequestedAsset(requested)
  if (q.code !== side.code.toUpperCase()) return false
  if (!q.issuer || !side.issuer) return true
  return q.issuer === side.issuer
}

export async function registerPremiumRoutes(app: FastifyInstance) {
  app.get<{
    Params: { assetA: string; assetB: string }
    Querystring: { network?: string }
  }>('/premium/:assetA/:assetB', { config: { scope: 'read:prices' } }, async (req, reply) => {
    const log = req.log.child({ component: 'route:premium' })
    const { assetA, assetB } = req.params

    const requestedNetwork = req.query.network
    if (requestedNetwork !== undefined && requestedNetwork !== 'testnet' && requestedNetwork !== 'mainnet') {
      return reply.status(400).send({
        error: `Invalid network "${requestedNetwork}" — expected one of: testnet, mainnet`,
        code: 'INVALID_NETWORK',
      })
    }

    const network: NetworkName = req.network ?? (requestedNetwork as NetworkName) ?? activeNetwork

    // Resolve the watched pair once. An unwatched pair is a 404, not stale
    // data: STALE_DATA is reserved for a watched pair whose prices are
    // missing or too old, so a client can tell "fix your request" apart
    // from "retry later". Stored prices are assetB-per-assetA in the
    // pair's configured order; a request in the opposite order is quoted
    // inverted, below.
    const pair = findWatchedPair(assetA, assetB, network)
    if (!pair) {
      return reply
        .status(404)
        .send(apiError('unwatched_pair', `Pair ${assetA}/${assetB} not watched on ${network}`))
    }
    const reversed =
      matchesSide(assetA, pair.assetB) &&
      matchesSide(assetB, pair.assetA) &&
      !(matchesSide(assetA, pair.assetA) && matchesSide(assetB, pair.assetB))
    const orient = (price: Rational): Rational => (reversed ? invert(price) : price)

    const onChainSources = getOnChainSources()

    try {
      // 1. Most recent on-chain price point
      const onChain = await prisma.pricePoint.findFirst({
        where: {
          network,
          pairKey: pair.pairKey,
          source: { in: onChainSources },
        },
        orderBy: { timestamp: 'desc' },
      })

      // 2. Newest CEX price point per source. `distinct` on source with
      // timestamp-desc ordering bounds the read to one row per CEX source
      // instead of loading the pair's whole off-chain history to keep the
      // first row of each source.
      const cexRows = await prisma.pricePoint.findMany({
        where: {
          network,
          pairKey: pair.pairKey,
          source: { notIn: onChainSources },
        },
        distinct: ['source'],
        orderBy: [{ source: 'asc' }, { timestamp: 'desc' }],
      })

      // The distinct read already returns one row per source; keeping the
      // first row per source here too makes the reduction independent of
      // row order if that ever changes.
      const latestByCex = new Map<string, typeof cexRows[0]>()
      for (const row of cexRows) {
        if (!latestByCex.has(row.source)) {
          latestByCex.set(row.source, row)
        }
      }

      // Pick the CEX with the highest price in the requested direction
      // (best bid). In the reversed direction that is the lowest stored
      // price, since its inverse is the highest quoted price — picking the
      // highest stored price and inverting it would quote the worst bid.
      let bestCex: typeof cexRows[0] | null = null
      let bestCexPrice: Rational | null = null
      for (const pt of latestByCex.values()) {
        const parsed = parsePrice(pt.price)
        const oriented = parsed && parsed.num > 0n ? orient(parsed) : null
        if (
          !bestCex ||
          (oriented !== null &&
            (bestCexPrice === null || compare(oriented, bestCexPrice) > 0))
        ) {
          bestCex = pt
          bestCexPrice = oriented
        }
      }

      // 3. Check staleness against configurable bound
      const stalenessBoundSeconds =
        config.premium?.stalenessSeconds ??
        parseInt(getEnvironment().PREMIUM_STALENESS_SECONDS ?? '60', 10)
      const now = Date.now()

      if (!onChain || !bestCex) {
        const staleSide: 'onChain' | 'cex' | 'both' =
          !onChain && !bestCex ? 'both' : !onChain ? 'onChain' : 'cex'
        log.warn(
          { assetA, assetB, network, staleSide, stalenessBoundSeconds },
          'Missing price data rejected as stale',
        )
        return reply.status(400).send({
          error: 'Price data is stale',
          code: 'STALE_DATA',
          stale: staleSide,
          ageSeconds: null,
          onChainAgeSeconds: onChain
            ? Math.max(0, Math.floor((now - new Date(onChain.timestamp).getTime()) / 1000))
            : null,
          cexAgeSeconds: bestCex
            ? Math.max(0, Math.floor((now - new Date(bestCex.timestamp).getTime()) / 1000))
            : null,
        })
      }

      const onChainAgeSeconds = Math.max(
        0,
        Math.floor((now - new Date(onChain.timestamp).getTime()) / 1000),
      )
      const cexAgeSeconds = Math.max(
        0,
        Math.floor((now - new Date(bestCex.timestamp).getTime()) / 1000),
      )

      const onChainStale = onChainAgeSeconds > stalenessBoundSeconds
      const cexStale = cexAgeSeconds > stalenessBoundSeconds

      if (onChainStale || cexStale) {
        const staleSide: 'onChain' | 'cex' | 'both' =
          onChainStale && cexStale ? 'both' : onChainStale ? 'onChain' : 'cex'

        const reportedAge =
          staleSide === 'onChain'
            ? onChainAgeSeconds
            : staleSide === 'cex'
              ? cexAgeSeconds
              : Math.max(onChainAgeSeconds, cexAgeSeconds)

        log.warn(
          {
            assetA,
            assetB,
            network,
            staleSide,
            onChainAgeSeconds,
            cexAgeSeconds,
            stalenessBoundSeconds,
          },
          'Stale price data rejected',
        )

        return reply.status(400).send({
          error: 'Price data is stale',
          code: 'STALE_DATA',
          stale: staleSide,
          ageSeconds: reportedAge,
          onChainAgeSeconds,
          cexAgeSeconds,
        })
      }

      const storedOnChainPrice = parsePrice(onChain.price)
      const onChainPrice =
        storedOnChainPrice && storedOnChainPrice.num > 0n
          ? orient(storedOnChainPrice)
          : null

      if (!onChainPrice || !bestCexPrice) {
        log.error(
          { onChainPrice: String(onChain.price), cexPrice: String(bestCex.price) },
          'Invalid price',
        )
        return reply.status(500).send({
          error: 'Internal server error',
          code: 'INVALID_PRICE',
        })
      }

      return reply.status(200).send({
        assetA,
        assetB,
        pairKey: pair.pairKey,
        network,
        onChain: {
          price: Number(rationalToDecimalString(onChainPrice)),
          source: onChain.source,
          timestamp: new Date(onChain.timestamp).toISOString(),
        },
        cex: {
          price: Number(rationalToDecimalString(bestCexPrice)),
          source: bestCex.source,
          timestamp: new Date(bestCex.timestamp).toISOString(),
        },
        spreadBps: spreadBps(onChainPrice, bestCexPrice),
      })
    } catch (err) {
      log.error({ err, assetA, assetB, network }, 'Premium computation failed')
      return reply.status(500).send({
        error: 'Internal server error',
        code: 'INTERNAL_ERROR',
      })
    }
  })
}
