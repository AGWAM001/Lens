import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import fp from 'fastify-plugin'
import { activeNetwork, type NetworkName } from '../config'

import { apiError } from '../errors'
const VALID_NETWORKS: readonly NetworkName[] = ['testnet', 'mainnet']

declare module 'fastify' {
  interface FastifyRequest {
    /**
     * The Stellar network this request targets, resolved from the `network`
     * query param / `x-network` header (see {@link resolveNetworkName}).
     * Defaults to `activeNetwork` when the request specifies nothing.
     */
    network: NetworkName
  }
}

/**
 * Resolves a raw `network` value (query param or header) into a validated
 * {@link NetworkName}. An absent/empty value resolves to `activeNetwork`
 * (this deployment's configured default) rather than being an error — only
 * an explicit, unrecognised value is rejected.
 */
export function resolveNetworkName(
  raw: string | undefined | null
): { ok: true; network: NetworkName } | { ok: false; error: string } {
  if (raw == null || raw === '') return { ok: true, network: activeNetwork }
  const lower = raw.trim().toLowerCase()
  if ((VALID_NETWORKS as string[]).includes(lower)) {
    return { ok: true, network: lower as NetworkName }
  }
  return {
    ok: false,
    error: `Invalid network "${raw}" — expected one of: ${VALID_NETWORKS.join(', ')}`,
  }
}

/** The message for a `network` query parameter that was sent more than once. */
export const REPEATED_NETWORK_ERROR =
  'The network query parameter was sent more than once — send it exactly once'

/**
 * Was `network` sent more than once in the query string?
 *
 * Fastify then gives a list, not a text. A list used to be skipped without a
 * word, so `?network=mainnet&network=mainnet` was answered from the default
 * network with a 200. That happens easily when a client adds its own
 * `network` to a URL that already has one.
 */
function networkRepeatedInQuery(req: FastifyRequest): boolean {
  return Array.isArray((req.query as Record<string, unknown> | undefined)?.network)
}

function rawNetworkFromRequest(req: FastifyRequest): string | undefined {
  const fromQuery = (req.query as Record<string, unknown> | undefined)?.network
  if (typeof fromQuery === 'string') return fromQuery

  const fromHeader = req.headers['x-network']
  if (typeof fromHeader === 'string') return fromHeader

  return undefined
}

/**
 * Fastify plugin that resolves the per-request Stellar network from a
 * `?network=` query param or `x-network` header, validates it, and attaches
 * it to `req.network`. An unrecognised value gets a 400 before any route
 * handler or downstream middleware (x402, WebSocket auth) runs. So does a
 * `network` query param sent more than once, even when the values are equal
 * and even when a valid `x-network` header is sent with it.
 *
 * Must be registered early (`onRequest`) so `req.network` is populated
 * before `middleware/x402.ts`'s `preHandler` hook and any route handler.
 */
async function networkSelectorPlugin(app: FastifyInstance) {
  app.decorateRequest('network', activeNetwork)

  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    if (networkRepeatedInQuery(req)) {
      reply.status(400).send(apiError('bad_network', REPEATED_NETWORK_ERROR))
      return
    }
    const resolved = resolveNetworkName(rawNetworkFromRequest(req))
    if (!resolved.ok) {
      reply.status(400).send(apiError('bad_network', resolved.error))
      return
    }
    req.network = resolved.network
  })
}

export const registerNetworkSelector = fp(networkSelectorPlugin, { name: 'network-selector' })
