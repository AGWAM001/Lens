import { legacyReadPriceAccess } from '../api/legacyAccess'
import type { FastifyInstance } from 'fastify'
import { activeNetwork, type NetworkName } from '../config'
import { queryDispersionHistory } from '../reconciliation/dispersion'
import '../middleware/network'
import { findWatchedPair } from '../utils/watchedPair'

import { apiError } from '../errors'

/** Largest `limit` the routes accept; matches the cap in `queryDispersionHistory`. */
export const DISPERSION_MAX_LIMIT = 500
/** Rows returned when the request sends no `limit`. */
export const DISPERSION_DEFAULT_LIMIT = 50

/**
 * Read the `limit` query parameter of the dispersion routes. Both routes use
 * this, so the rule is in one place.
 *
 * Only plain digits are accepted. `parseInt` was used here before, and it
 * reads the digits at the start and ignores the rest: `10abc` became 10,
 * `2.9` became 2 and `1e3` became 1, each answered with a 200 and the wrong
 * number of rows.
 *
 * A missing or empty value is the default. 0 is refused, and so is a value
 * above the maximum: these routes refuse it, they do not lower it, which is
 * why `parseLimit` from `src/pagination.ts` is not used.
 */
export function readDispersionLimit(
  raw: unknown
): { ok: true; limit: number } | { ok: false; message: string } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, limit: DISPERSION_DEFAULT_LIMIT }
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    return { ok: false, message: 'limit must be a positive integer' }
  }
  const limit = Number(raw)
  if (limit <= 0) return { ok: false, message: 'limit must be a positive integer' }
  if (limit > DISPERSION_MAX_LIMIT) {
    return { ok: false, message: `limit must not exceed ${DISPERSION_MAX_LIMIT}` }
  }
  return { ok: true, limit }
}

export async function registerDispersionRoutes(app: FastifyInstance) {
  // GET /dispersion/:assetA/:assetB — query dispersion history and outlier attribution for a pair
  app.get<{
    Params: { assetA: string; assetB: string }
    Querystring: { network?: string; from?: string; to?: string; limit?: string }
  }>('/dispersion/:assetA/:assetB', { config: legacyReadPriceAccess() }, async (req, reply) => {
    const { assetA, assetB } = req.params

    if (!assetA || !assetB) {
      return reply.status(400).send(apiError('missing_parameter', 'assetA and assetB are required'))
    }

    const requested = req.query.network
    if (requested !== undefined && requested !== 'testnet' && requested !== 'mainnet') {
      return reply.status(400).send(apiError('bad_network', 'network must be one of: testnet, mainnet'))
    }
    const network: NetworkName = (requested as NetworkName) ?? req.network ?? activeNetwork

    let from: Date | undefined
    let to: Date | undefined

    if (req.query.from) {
      from = new Date(req.query.from)
      if (isNaN(from.getTime())) {
        return reply.status(400).send(apiError('invalid_parameter', 'from must be a valid ISO 8601 date'))
      }
    }

    if (req.query.to) {
      to = new Date(req.query.to)
      if (isNaN(to.getTime())) {
        return reply.status(400).send(apiError('invalid_parameter', 'to must be a valid ISO 8601 date'))
      }
    }

    if (from && to && from.getTime() > to.getTime()) {
      return reply.status(400).send(apiError('invalid_parameter', 'from must not be later than to'))
    }

    const limitResult = readDispersionLimit(req.query.limit)
    if (!limitResult.ok) {
      return reply.status(400).send(apiError('invalid_parameter', limitResult.message))
    }
    const limit = limitResult.limit

    const pair = findWatchedPair(assetA, assetB, network)
    if (!pair) {
      return reply.status(404).send(apiError('unwatched_pair', `Pair ${assetA}/${assetB} not watched on ${network}`))
    }
    const pairKey = pair.pairKey

    try {
      const history = await queryDispersionHistory({
        pairKey,
        network,
        from,
        to,
        limit,
      })

      return {
        pairKey,
        network,
        latest: history[0] ?? null,
        count: history.length,
        history,
      }
    } catch (err) {
      req.log.error({ err }, 'dispersion query failed')
      return reply.status(500).send(apiError('internal_error', 'Dispersion query failed'))
    }
  })

  // GET /dispersion — list dispersion history across pairs or filtered by pair
  app.get<{
    Querystring: { pair?: string; network?: string; from?: string; to?: string; limit?: string }
  }>('/dispersion', { config: legacyReadPriceAccess() }, async (req, reply) => {
    const requested = req.query.network
    if (requested !== undefined && requested !== 'testnet' && requested !== 'mainnet') {
      return reply.status(400).send(apiError('bad_network', 'network must be one of: testnet, mainnet'))
    }
    const network: NetworkName = (requested as NetworkName) ?? req.network ?? activeNetwork

    let from: Date | undefined
    let to: Date | undefined

    if (req.query.from) {
      from = new Date(req.query.from)
      if (isNaN(from.getTime())) {
        return reply.status(400).send(apiError('invalid_parameter', 'from must be a valid ISO 8601 date'))
      }
    }

    if (req.query.to) {
      to = new Date(req.query.to)
      if (isNaN(to.getTime())) {
        return reply.status(400).send(apiError('invalid_parameter', 'to must be a valid ISO 8601 date'))
      }
    }

    if (from && to && from.getTime() > to.getTime()) {
      return reply.status(400).send(apiError('invalid_parameter', 'from must not be later than to'))
    }

    const limitResult = readDispersionLimit(req.query.limit)
    if (!limitResult.ok) {
      return reply.status(400).send(apiError('invalid_parameter', limitResult.message))
    }
    const limit = limitResult.limit

    // `pair` is `assetA/assetB`, each a code, `native` or CODE:ISSUER — the same
    // forms the path route takes — resolved to the watched pair's stored key.
    let pairKey: string | undefined
    if (req.query.pair !== undefined) {
      const parts = req.query.pair.split('/')
      const pair = parts.length === 2 && parts[0] && parts[1]
        ? findWatchedPair(parts[0], parts[1], network)
        : undefined
      if (!pair) {
        return reply.status(404).send(apiError('unwatched_pair', `Pair ${req.query.pair} not watched on ${network}`))
      }
      pairKey = pair.pairKey
    }

    try {
      const history = await queryDispersionHistory({
        pairKey,
        network,
        from,
        to,
        limit,
      })

      return {
        network,
        pair: pairKey ?? null,
        count: history.length,
        history,
      }
    } catch (err) {
      req.log.error({ err }, 'dispersion query failed')
      return reply.status(500).send(apiError('internal_error', 'Dispersion query failed'))
    }
  })
}
