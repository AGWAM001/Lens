import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ENVIRONMENT_KEYS,
  checkEnvironment,
  environmentProblems,
  getEnvironment,
  getEnvironmentValue,
  type EnvironmentKey,
} from '../environment'
import { getMaxGraphQLQueryDepth } from '../api/queryDepth'

// A developer's own .env must not decide what these tests see.
vi.mock('dotenv/config', () => ({}))

/** config.ts with nothing set but `env`. vitest.setup.ts puts process.env back after each test. */
async function loadConfig(env: Partial<Record<EnvironmentKey, string>> = {}) {
  for (const key of ENVIRONMENT_KEYS) if (key !== 'LOG_LEVEL') delete process.env[key]
  Object.assign(process.env, env)
  vi.resetModules()
  return import('../config')
}

/** The settings of `config` that do not belong to one network, with every getter read. */
function sharedSettings({ config }: Awaited<ReturnType<typeof loadConfig>>) {
  const { db, redis, api, indexer, publisher, cache, plausibility, premium, http, reconciliation, alerts, ws, outbound, mcp } = config
  return structuredClone({
    db, redis, api, indexer: { ...indexer }, publisher, cache, plausibility, premium: { ...premium }, http,
    reconciliation, alerts, ws, outbound, mcp,
  })
}

function check(source: Record<string, string | undefined>) {
  const warn = vi.fn()
  checkEnvironment({ warn }, source)
  return warn.mock.calls.map(([context, message]) => ({ name: (context as { envVar: string }).envVar, message: message as string }))
}

const PRODUCTION = { NODE_ENV: 'production', DATABASE_URL: 'postgresql://lens:secret@db.example.com/lens' }

/** What the service runs with when nothing is set. A change here changes a running service. */
const SHARED_DEFAULTS = {
  db: {
    url: 'postgresql://lens:lens@localhost:5432/lens',
    connectionLimit: 10,
    poolTimeoutMs: 5000,
    statementTimeoutMs: 30_000,
    idleInTransactionTimeoutMs: 60_000,
    longRunningStatementTimeoutMs: 0,
  },
  redis: { url: 'redis://localhost:6379' },
  api: { port: 3002, host: '0.0.0.0' },
  indexer: {
    pollIntervalMs: 5000,
    sdexPageSize: 200,
    ammPageSize: 200,
    initialLookbackHours: 0,
    plausibilityThreshold: 0.2,
    plausibilityWindowMinutes: 60,
    plausibilityMinSamples: 1,
  },
  publisher: {
    deviationPct: 0.5,
    maxIntervalMs: 900_000,
    minWriteIntervalMs: 60_000,
    maxAgeSeconds: 120,
    pollIntervalMs: 30_000,
  },
  cache: { priceTtl: 10, snapshotTtl: 15, tvlTtl: 120, apiKeyTtl: 30, assetTtl: 3600, assetFailureTtl: 60 },
  plausibility: { minPrice: 0.0000000001, maxPrice: 10_000_000_000 },
  premium: { stalenessSeconds: 60 },
  http: { timeoutMs: 10_000 },
  reconciliation: {
    intervalMs: 60_000,
    freshnessWindowSeconds: 300,
    thresholdPct: 2,
    cooldownSeconds: 300,
    pairThresholds: {},
  },
  alerts: { evaluationIntervalMs: 15_000, deadBandBps: 10, cooldownSeconds: 300 },
  ws: { pingIntervalMs: 30_000, maxMissedPings: 2 },
  outbound: { allowedHosts: [] },
  mcp: { maxResultBytes: 16_384, maxUpstreamBytes: 262_144, defaultPageLimit: 50, maxPageLimit: 200 },
}

/** Every variable behind a number in SHARED_DEFAULTS. */
const SHARED_NUMBERS: EnvironmentKey[] = [
  'DB_POOL_SIZE', 'DB_POOL_TIMEOUT_MS', 'DB_STATEMENT_TIMEOUT_MS', 'DB_IDLE_IN_TRANSACTION_TIMEOUT_MS',
  'DB_LONG_RUNNING_STATEMENT_TIMEOUT_MS', 'PORT', 'POLL_INTERVAL_MS', 'SDEX_PAGE_SIZE', 'AMM_PAGE_SIZE',
  'INGEST_INITIAL_LOOKBACK_HOURS', 'INGEST_PLAUSIBILITY_THRESHOLD', 'INGEST_PLAUSIBILITY_WINDOW_MINUTES',
  'INGEST_PLAUSIBILITY_MIN_SAMPLES', 'SEP40_DEVIATION_PCT', 'SEP40_MAX_INTERVAL_MS', 'SEP40_MIN_WRITE_INTERVAL_MS',
  'SEP40_MAX_AGE_SECONDS', 'SEP40_POLL_INTERVAL_MS', 'PRICE_CACHE_TTL', 'SNAPSHOT_CACHE_TTL', 'TVL_CACHE_TTL',
  'API_KEY_CACHE_TTL', 'ASSET_CACHE_TTL', 'ASSET_FAILURE_CACHE_TTL', 'PRICE_MIN_PLAUSIBLE', 'PRICE_MAX_PLAUSIBLE',
  'PREMIUM_STALENESS_SECONDS', 'HTTP_TIMEOUT_MS', 'RECONCILIATION_INTERVAL_MS', 'RECONCILIATION_FRESHNESS_SECONDS',
  'RECONCILIATION_THRESHOLD_PCT', 'RECONCILIATION_ALERT_COOLDOWN_SECONDS', 'ALERT_EVALUATION_INTERVAL_MS',
  'ALERT_DEAD_BAND_BPS', 'ALERT_COOLDOWN_SECONDS', 'WS_PING_INTERVAL_MS', 'WS_MAX_MISSED_PINGS',
  'MCP_MAX_RESULT_BYTES', 'MCP_MAX_UPSTREAM_BYTES', 'MCP_DEFAULT_PAGE_LIMIT', 'MCP_MAX_PAGE_LIMIT',
]

describe('environment validation', () => {
  describe('what may stop the start', () => {
    it('requires DATABASE_URL in production', () => {
      expect(() => check({ NODE_ENV: 'production' })).toThrow('[config] DATABASE_URL is required in production')
      expect(() => check({ NODE_ENV: 'production', DATABASE_URL: ' ' })).toThrow('DATABASE_URL')
    })

    it('does not require it anywhere else', () => {
      expect(() => check({})).not.toThrow()
      expect(() => check({ NODE_ENV: 'development' })).not.toThrow()
    })

    it('does not require optional services or admin secrets in production; their routes fail closed on their own', () => {
      expect(check(PRODUCTION)).toEqual([])
    })

    it('never stops for a bad value, whichever variable holds it', () => {
      for (const key of ENVIRONMENT_KEYS) {
        if (key in PRODUCTION) continue
        for (const value of ['', ' ', '%%nonsense%%', '-1', 'False']) {
          expect(() => check({ ...PRODUCTION, [key]: value }), `${key}=${value}`).not.toThrow()
        }
      }
    })

    it('leaves GRAPHQL_MAX_QUERY_DEPTH to its reader, for which a bad value is a start-up error', () => {
      for (const value of ['deep', '0', '-1', '2.5', '']) {
        process.env.GRAPHQL_MAX_QUERY_DEPTH = value
        expect(() => getMaxGraphQLQueryDepth(), value).toThrow('GRAPHQL_MAX_QUERY_DEPTH must be a positive integer.')
      }
      process.env.GRAPHQL_MAX_QUERY_DEPTH = '5'
      expect(getMaxGraphQLQueryDepth()).toBe(5)
      delete process.env.GRAPHQL_MAX_QUERY_DEPTH
      expect(getMaxGraphQLQueryDepth()).toBe(3)
    })

    it('hands the other values that stop the start today to the code that refuses them', () => {
      for (const key of ['GLOBAL_RATE_LIMIT_MAX', 'PRICE_POINTS_RETENTION_DAYS', 'API_KEY_DEFAULT_LIFETIME_DAYS'] as const) {
        process.env[key] = 'nonsense'
        expect(getEnvironmentValue(key)).toBe('nonsense')
      }
    })
  })

  describe('warnings', () => {
    it('names the variable and never shows the value', () => {
      for (const key of ENVIRONMENT_KEYS) {
        for (const { name, message } of check({ [key]: 'hunter2-hunter2-hunter2' })) {
          expect(name).toBe(key)
          expect(message.startsWith(`${key} `)).toBe(true)
          expect(message).not.toContain('hunter2')
        }
      }
    })

    it('says nothing about a complete, well-formed configuration', () => {
      expect(
        check({
          ...PRODUCTION,
          REDIS_URL: 'redis://cache.example.com:6379',
          RATE_LIMIT_IP_MAX: '120',
          REQUIRE_API_KEY: 'true',
          SOROSWAP_ENABLED_MAINNET: 'False',
          RPC_URL_MAINNET: 'https://rpc.example.com/key',
          DB_STATEMENT_TIMEOUT_MS: 'off',
          STELLAR_NETWORK: 'Mainnet',
        })
      ).toEqual([])
    })

    it('reports every bad value at once', () => {
      const names = check({
        PORT: 'web',
        HTTP_TIMEOUT_MS: '10s',
        RPC_URL_MAINNET: 'rpc.example.com',
        REQUIRE_API_KEY: 'False',
        AQUARIUS_ENABLED_MAINNET: 'no',
        STELLAR_NETWORK: 'pubnet',
        NODE_ENV: 'prod',
        RATE_PRUNE_BATCH_SIZE: '',
      }).map(problem => problem.name)
      expect(names.sort()).toEqual([
        'AQUARIUS_ENABLED_MAINNET', 'HTTP_TIMEOUT_MS', 'NODE_ENV', 'PORT', 'RATE_PRUNE_BATCH_SIZE',
        'REQUIRE_API_KEY', 'RPC_URL_MAINNET', 'STELLAR_NETWORK',
      ])
    })

    it('ignores variables that are not ours', () => {
      expect(environmentProblems({ PATH: '/usr/bin', SOME_NUMBER: 'x' })).toEqual([])
    })
  })

  describe('what a value means', () => {
    beforeEach(() => {
      for (const key of ENVIRONMENT_KEYS) if (key !== 'LOG_LEVEL') delete process.env[key]
    })

    it('keeps the default of every setting', async () => {
      const loaded = await loadConfig()
      expect(sharedSettings(loaded)).toEqual(SHARED_DEFAULTS)
      expect(loaded.activeNetwork).toBe('testnet')

      const mainnet = loaded.getNetworkConfig('mainnet')
      expect(mainnet.horizon.url).toBe('https://horizon.stellar.org')
      expect(mainnet.rpc.url).toBe('https://mainnet.sorobanrpc.com')
      expect(mainnet.soroswap).toMatchObject({ enabled: true, pollIntervalMs: 60_000 })
      expect(mainnet.aquarius).toEqual({ enabled: true, apiUrl: 'https://amm.aquarius.network/api/v1/pools/' })
      expect(mainnet.defindex).toMatchObject({ enabled: true, pollIntervalMs: 60_000 })
      expect(mainnet.phoenix).toMatchObject({ enabled: true, pollIntervalMs: 60_000, poolCacheTtlMs: 600_000 })
      expect(mainnet.blend).toMatchObject({ enabled: true, pollIntervalMs: 60_000 })
      expect(mainnet.coinbase.enabled).toBe(false)
      expect(mainnet.oracle.enabled).toBe(false)
      expect(mainnet.publisher.enabled).toBe(false)
      expect(mainnet.routing.maxHops).toBe(3)
      expect(mainnet.facilitator).toEqual({ secretKey: undefined, feeStroops: 50_000 })

      const testnet = loaded.getNetworkConfig('testnet')
      expect(testnet.horizon.url).toBe('https://horizon-testnet.stellar.org')
      expect(testnet.rpc.url).toBe('https://soroban-testnet.stellar.org')
      expect(testnet.aquarius.enabled).toBe(false)
      expect(testnet.phoenix.enabled).toBe(false)
    })

    it.each(['nonsense', ''])('uses the default for a number set to "%s", never NaN', async value => {
      const env = Object.fromEntries(SHARED_NUMBERS.map(key => [key, value]))
      expect(sharedSettings(await loadConfig(env))).toEqual(SHARED_DEFAULTS)
    })

    it('uses the default for a bad number that belongs to one network', async () => {
      const { getNetworkConfig } = await loadConfig({
        SOROSWAP_POLL_INTERVAL_MS_MAINNET: 'often',
        DEFINDEX_POLL_INTERVAL_MS_MAINNET: 'often',
        BLEND_POLL_INTERVAL_MS_MAINNET: 'often',
        PHOENIX_POLL_INTERVAL_MS: 'often',
        PHOENIX_POOL_CACHE_TTL_MS: 'long',
        FACILITATOR_FEE_STROOPS_MAINNET: 'low',
      })
      const mainnet = getNetworkConfig('mainnet')
      expect(mainnet.soroswap.pollIntervalMs).toBe(60_000)
      expect(mainnet.defindex.pollIntervalMs).toBe(60_000)
      expect(mainnet.blend.pollIntervalMs).toBe(60_000)
      expect(mainnet.phoenix).toMatchObject({ pollIntervalMs: 60_000, poolCacheTtlMs: 600_000 })
      expect(mainnet.facilitator.feeStroops).toBe(50_000)
    })

    it('reads an oddly written number as it always was, and warns', async () => {
      const { config } = await loadConfig({ HTTP_TIMEOUT_MS: '2500ms', POLL_INTERVAL_MS: '1500.9', PORT: ' 8080 ' })
      expect(config.http.timeoutMs).toBe(2500)
      expect(config.indexer.pollIntervalMs).toBe(1500)
      expect(config.api.port).toBe(8080)
      expect(environmentProblems().map(problem => problem.name).sort()).toEqual(['HTTP_TIMEOUT_MS', 'POLL_INTERVAL_MS'])
    })

    it('uses the default for a service address that is not a URL', async () => {
      const { getNetworkConfig } = await loadConfig({ RPC_URL_MAINNET: 'rpc.example.com', X402_FACILITATOR_URL: 'x402' })
      expect(getNetworkConfig('mainnet').rpc.url).toBe('https://mainnet.sorobanrpc.com')
      expect(getEnvironment().X402_FACILITATOR_URL).toBeUndefined()
    })

    it('gives the Redis client a bare host name, which it understands', async () => {
      const { config } = await loadConfig({ REDIS_URL: 'cache-address' })
      expect(config.redis.url).toBe('cache-address')
    })

    it.each(['false', 'False', 'FALSE'])('switches a venue off for %s', async value => {
      const { getNetworkConfig } = await loadConfig({
        SOROSWAP_ENABLED_MAINNET: value,
        AQUARIUS_ENABLED_MAINNET: value,
        DEFINDEX_ENABLED_MAINNET: value,
        PHOENIX_ENABLED_MAINNET: value,
        BLEND_ENABLED_MAINNET: value,
      })
      const mainnet = getNetworkConfig('mainnet')
      expect(mainnet.soroswap.enabled).toBe(false)
      expect(mainnet.aquarius.enabled).toBe(false)
      expect(mainnet.defindex.enabled).toBe(false)
      expect(mainnet.phoenix.enabled).toBe(false)
      expect(mainnet.blend.enabled).toBe(false)
      expect(environmentProblems()).toEqual([])
    })

    it.each(['true', 'True', 'TRUE'])('switches a venue on for %s', async value => {
      const { getNetworkConfig } = await loadConfig({
        SOROSWAP_ENABLED_MAINNET: value,
        AQUARIUS_ENABLED_TESTNET: value,
        COINBASE_ENABLED_MAINNET: value,
      })
      expect(getNetworkConfig('mainnet').soroswap.enabled).toBe(true)
      expect(getNetworkConfig('mainnet').coinbase.enabled).toBe(true)
      expect(getNetworkConfig('testnet').aquarius.enabled).toBe(true)
      expect(environmentProblems()).toEqual([])
    })

    it('keeps the difference between unset and blank where there is one', async () => {
      const { getNetworkConfig } = await loadConfig({ PEGGED_ASSETS_MAINNET: '', AQUARIUS_ENABLED_TESTNET: '' })
      expect(getNetworkConfig('mainnet').pegged).toEqual([])
      expect(getNetworkConfig('testnet').aquarius.enabled).toBe(true)
    })

    it('does not start a clean-up job on a guess: its bad settings are not replaced by the default', () => {
      for (const key of ['PRICE_AGGREGATES_RETENTION_DAYS', 'POOL_SNAPSHOT_RETENTION_DAYS', 'RATE_PRUNE_BATCH_SIZE'] as const) {
        process.env[key] = 'nonsense'
        expect(getEnvironmentValue(key)).toBe('nonsense')
      }
    })

    it('passes every other value on untouched', () => {
      for (const key of ENVIRONMENT_KEYS) {
        for (const value of ['12', 'https://example.com/x', 'True', ' padded 1 ']) {
          process.env[key] = value
          const read = getEnvironmentValue(key)
          // Undefined only where main would have worked with NaN or with an address no client can call.
          if (read === undefined) {
            expect(Number.isNaN(parseFloat(value)) || !value.startsWith('https://'), `${key}=${value}`).toBe(true)
          } else {
            expect(read).toBe(value)
          }
        }
        delete process.env[key]
      }
    })

    it('reads a value when it is asked for, not once', () => {
      const environment = getEnvironment()
      process.env.ADMIN_TOKEN = 'first'
      expect(environment.ADMIN_TOKEN).toBe('first')
      process.env.ADMIN_TOKEN = 'second'
      expect(environment.ADMIN_TOKEN).toBe('second')
      delete process.env.ADMIN_TOKEN
      expect(environment.ADMIN_TOKEN).toBeUndefined()
    })
  })
})
