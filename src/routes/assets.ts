import type { FastifyInstance } from 'fastify'
import { StrKey } from '@stellar/stellar-sdk'
import { activeNetwork, type NetworkName } from '../config'
import '../middleware/network'
import {
  getTrackedAssets,
  resolveAssetMetadata,
  normalizeAsset,
} from '../services/assetMetadata'
import {
  assetsResponseSchema,
  assetDetailResponseSchema,
} from '../api/schemas'

import { apiError } from '../errors'

const INVALID_ISSUER_MESSAGE =
  'issuer must be a valid Stellar account id: a 56-character G... address'

function parseVerifiedFilter(raw: unknown): boolean | null {
  if (typeof raw === 'boolean') return raw
  if (typeof raw !== 'string') return null
  const value = raw.trim().toLowerCase()
  if (value === 'true' || value === '1') return true
  if (value === 'false' || value === '0') return false
  return null
}

export async function registerAssetRoutes(app: FastifyInstance): Promise<void> {
  // GET /assets — list tracked assets with metadata and verification status
  app.get<{
    Querystring: {
      network?: string
      code?: string
      verified?: string | boolean
    }
  }>(
    '/assets',
    { config: { public: true }, schema: { response: { 200: assetsResponseSchema } } },
    async (req, reply) => {
      const network = (req.network ?? activeNetwork) as NetworkName
      const { code: codeFilter, verified: verifiedFilter } = req.query

      let wantVerified: boolean | undefined
      if (verifiedFilter !== undefined) {
        const parsedVerified = parseVerifiedFilter(verifiedFilter)
        if (parsedVerified === null) {
          return reply.status(400).send(apiError(
            'invalid_parameter',
            'verified must be one of true, false, 1, or 0',
          ))
        }
        wantVerified = parsedVerified
      }

      const tracked = await getTrackedAssets(network)

      let filtered = tracked
      if (codeFilter && typeof codeFilter === 'string' && codeFilter.trim().length > 0) {
        const targetCode = codeFilter.trim().toUpperCase()
        filtered = filtered.filter(a => a.code.toUpperCase() === targetCode)
      }

      const resolved = await Promise.all(
        filtered.map(asset => resolveAssetMetadata(asset, network)),
      )

      const finalAssets = wantVerified === undefined
        ? resolved
        : resolved.filter(a => a.verified === wantVerified)

      return {
        network,
        assets: finalAssets,
      }
    },
  )

  // GET /assets/:code — get metadata and verification status for a specific asset
  app.get<{
    Params: { code: string }
    Querystring: {
      network?: string
      issuer?: string
    }
  }>(
    '/assets/:code',
    { config: { public: true }, schema: { response: { 200: assetDetailResponseSchema } } },
    async (req, reply) => {
      const network = (req.network ?? activeNetwork) as NetworkName
      const rawCode = req.params.code
      if (!rawCode || rawCode.trim().length === 0) {
        return reply.status(400).send(apiError('missing_parameter', 'Asset code is required'))
      }

      let parsedCode = rawCode.trim()
      if (parsedCode.split(':').length > 2) {
        return reply.status(400).send(apiError(
          'invalid_parameter',
          'Asset code must be CODE or CODE:ISSUER with a single colon',
        ))
      }

      let parsedIssuer: string | null = req.query.issuer?.trim() ?? null

      if (parsedCode.includes(':')) {
        const [c, iss] = parsedCode.split(':')
        parsedCode = c.trim()
        if (!parsedIssuer) {
          parsedIssuer = iss.trim()
        }
      }

      if (parsedCode.length === 0) {
        return reply.status(400).send(apiError('missing_parameter', 'Asset code is required'))
      }

      if (parsedIssuer !== null) {
        if (parsedIssuer.toLowerCase() === 'native') {
          parsedIssuer = null
        } else if (!StrKey.isValidEd25519PublicKey(parsedIssuer)) {
          return reply.status(400).send(apiError('invalid_parameter', INVALID_ISSUER_MESSAGE))
        }
      }

      const isXlm =
        parsedCode.toUpperCase() === 'XLM' ||
        parsedCode.toUpperCase() === 'NATIVE'

      if (isXlm) {
        const meta = await resolveAssetMetadata({ code: 'XLM', issuer: null }, network)
        return {
          network,
          ...meta,
        }
      }

      const tracked = await getTrackedAssets(network)
      let matched = tracked.find(a => {
        if (a.code.toUpperCase() !== parsedCode.toUpperCase()) return false
        if (parsedIssuer) {
          return a.issuer === parsedIssuer
        }
        return true
      })

      // If not in tracked assets, but caller gave an explicit valid issuer address
      if (!matched && parsedIssuer) {
        matched = normalizeAsset(parsedCode, parsedIssuer)
      }

      if (!matched) {
        return reply.status(404).send({
          ...apiError('not_found', `Asset "${rawCode}" not found on ${network}`),
        })
      }

      const meta = await resolveAssetMetadata(matched, network)
      return {
        network,
        ...meta,
      }
    },
  )
}
