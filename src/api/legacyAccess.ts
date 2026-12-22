import type { FastifyContextConfig } from 'fastify'

/**
 * #626: Keep the current API-key-only policy until operators grant approved
 * existing keys read:prices. The scope is selected at route registration, not
 * from request input, and enabling it requires the API-key hook to be active.
 */
export function legacyReadPriceAccess(env: NodeJS.ProcessEnv = process.env): FastifyContextConfig {
  if (env.LEGACY_READ_PRICES_SCOPE !== 'true') return { auth: 'api-key' }
  if (env.REQUIRE_API_KEY === 'false') {
    throw new Error('LEGACY_READ_PRICES_SCOPE=true requires REQUIRE_API_KEY to remain enabled')
  }
  return { auth: 'api-key', scope: 'read:prices' }
}
