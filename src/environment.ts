import { z } from 'zod'

/**
 * The one module under `src/` that reads `process.env`.
 *
 * Every variable is declared once in `SETTINGS` with the way it is read, so:
 *
 * - a misspelled name does not compile (`EnvironmentKey` is derived from the
 *   table, `Environment` from the zod schema built out of it);
 * - `checkEnvironment()` can go over all of them at start-up and warn, by name,
 *   about each value that cannot mean what its author wanted;
 * - a number that is not a number never reaches the code as `NaN`: the variable
 *   counts as unset and the reader's default applies.
 *
 * Two rules decide what happens to a bad value:
 *
 * 1. It does not stop the service. Only a missing `DATABASE_URL` in production
 *    does, because without it no route works. The few readers that refuse a bad
 *    value themselves (kind `checkedByReader`) still see it and still refuse it.
 * 2. A value the code can read keeps the meaning it always had, also when it
 *    is oddly written (`10s` is still 10 where it was 10). The warning says so.
 *
 * Values are read from `process.env` at the moment of the call, never cached
 * here, so a reader decides itself whether it reads once or every time. This
 * module logs nothing, never puts a value in a message (it may be a secret) and
 * imports nothing but zod, so that `logger.ts` and `config.ts` can both use it.
 */

type EnvironmentSource = Readonly<Record<string, string | undefined>>

// ── How a variable is read ────────────────────────────────────────────────────

interface Kind {
  /** What is wrong with a value, as the end of the sentence "NAME ...", or undefined. Never contains the value. */
  problem(value: string): string | undefined
  /** True when the value cannot be used at all, so that the variable counts as unset. */
  unusable(value: string): boolean
}

const never = () => false
const isBlank = (value: string | undefined): boolean => value === undefined || value.trim() === ''
const isNumber = (value: string): boolean => !isBlank(value) && Number.isFinite(Number(value))
const isWholeNumber = (value: string): boolean => /^\s*[+-]?\d+\s*$/.test(value)
const isUrl = (value: string): boolean => {
  try {
    new URL(value)
    return true
  } catch {
    return false
  }
}

const NOT_A_NUMBER = 'is not a number, so it is ignored and the default is used'

/** Read with `parseInt`: the digits at the start count and the rest is dropped. */
const wholeNumber: Kind = {
  problem(value) {
    if (isBlank(value) || isWholeNumber(value)) return undefined
    return Number.isNaN(parseInt(value, 10))
      ? NOT_A_NUMBER
      : 'is not a whole number; only the digits at its start are used'
  },
  unusable: value => Number.isNaN(parseInt(value, 10)),
}

const KINDS = {
  /** Free text: ids, lists, hosts, paths, secrets. Whoever reads it judges it. */
  text: { problem: () => undefined, unusable: never },

  /** The reader throws on a bad value, on purpose. Nothing here may soften that. */
  checkedByReader: { problem: () => undefined, unusable: never },

  wholeNumber,

  /** As `wholeNumber`, for a reader with a fallback of its own, which decides. */
  wholeNumberWithFallback: { problem: wholeNumber.problem, unusable: never },

  /** Read with `parseFloat`. */
  decimal: {
    problem(value) {
      if (isBlank(value) || isNumber(value)) return undefined
      return Number.isNaN(parseFloat(value))
        ? NOT_A_NUMBER
        : 'is not a plain number; only the number at its start is used'
    },
    unusable: value => Number.isNaN(parseFloat(value)),
  },

  /** Read with `Number` by a reader that falls back to its default by itself. */
  numberWithFallback: {
    problem: value => (isBlank(value) || isNumber(value) ? undefined : NOT_A_NUMBER),
    unusable: never,
  },

  /** A Postgres time limit: a number of milliseconds, or `off` / `false` for none. */
  timeLimit: {
    problem: value =>
      isBlank(value) || isNumber(value) || /^\s*(off|false)\s*$/i.test(value) ? undefined : NOT_A_NUMBER,
    unusable: never,
  },

  /**
   * A setting of a job that deletes rows. The job refuses to run on a bad
   * value. It is left that way: with the default in its place the job would
   * start deleting, on a guess, rows that are being kept today.
   */
  cleanUpNumber: {
    problem(value) {
      if (isBlank(value)) return 'is set but blank, which is read as 0 and not as the default'
      return isNumber(value) ? undefined : 'is not a number, so the clean-up job that uses it will refuse to run'
    },
    unusable: never,
  },

  /** `true` or `false` in any letter case. */
  onOff: {
    problem: value =>
      isBlank(value) || /^(true|false)$/i.test(value)
        ? undefined
        : 'is neither true nor false, so it may not do what it says',
    unusable: never,
  },

  /** `true` or `false`, compared exactly: `False` is not `false`. */
  exactOnOff: {
    problem: value =>
      isBlank(value) || value === 'true' || value === 'false'
        ? undefined
        : 'must be exactly true or false, in lower case; anything else does not count',
    unusable: never,
  },

  /** The address of a service that is called over HTTP. A blank one is an unset one. */
  url: {
    problem: value =>
      isBlank(value) || isUrl(value) ? undefined : 'is not a valid URL, so it is ignored and the default is used',
    unusable: value => !isUrl(value),
  },

  /** The Redis client also takes a bare host name, so nothing is ignored here. */
  redisUrl: {
    problem: value =>
      isBlank(value) || isUrl(value) ? undefined : 'is not a URL; it is given to the Redis client as it is',
    unusable: never,
  },

  nodeEnv: {
    problem: value =>
      isBlank(value) || ['development', 'test', 'production'].includes(value)
        ? undefined
        : 'is not development, test or production, so it counts as not being production',
    unusable: never,
  },

  network: {
    problem: value =>
      isBlank(value) || ['testnet', 'mainnet'].includes(value.toLowerCase())
        ? undefined
        : 'is neither testnet nor mainnet, so testnet is used',
    unusable: never,
  },
} satisfies Record<string, Kind>

type KindName = keyof typeof KINDS

/** Declares `NAME_TESTNET` and `NAME_MAINNET` for each name. */
function perNetwork<K extends string>(
  kinds: Record<K, KindName>
): Record<`${K}_TESTNET` | `${K}_MAINNET`, KindName> {
  const pairs = (Object.entries(kinds) as [K, KindName][]).flatMap(([name, kind]) => [
    [`${name}_TESTNET`, kind],
    [`${name}_MAINNET`, kind],
  ])
  return Object.fromEntries(pairs)
}

function defineSettings<K extends string>(settings: Record<K, KindName>): Record<K, KindName> {
  return settings
}

// ── Every variable ────────────────────────────────────────────────────────────

/** Read under the bare name and, first, under the name of the network. */
const SHARED_AND_PER_NETWORK = defineSettings({
  HORIZON_URL: 'url',
  RPC_URL: 'url',
  NETWORK_PASSPHRASE: 'text',
  SOROSWAP_FACTORY_ADDRESS: 'text',
  SOROSWAP_TOKEN_LIST_URL: 'url',
  SOROSWAP_POLL_INTERVAL_MS: 'wholeNumber',
  AQUARIUS_API_URL: 'url',
  DEFINDEX_FACTORY_ADDRESS: 'text',
  DEFINDEX_POLL_INTERVAL_MS: 'wholeNumber',
  PHOENIX_FACTORY_ADDRESS: 'text',
  REFLECTOR_CONTRACT_ID: 'text',
  BLEND_POOLS: 'text',
  BLEND_BACKSTOP: 'text',
  BLEND_ENABLED: 'onOff',
  BLEND_POLL_INTERVAL_MS: 'wholeNumber',
  SEP40_CONTRACT_ID: 'text',
  SEP40_PUBLISHER_SECRET_KEY: 'text',
  WATCHED_PAIRS: 'checkedByReader',
  PEGGED_ASSETS: 'checkedByReader',
  ROUTING_MAX_HOPS: 'wholeNumberWithFallback',
  ROUTING_INTERMEDIATES: 'text',
  FACILITATOR_SECRET_KEY: 'text',
  FACILITATOR_FEE_STROOPS: 'wholeNumber',
  ORACLE_PAYMENT_ADDRESS: 'text',
  INGEST_CYCLE_DEADLINE_MS: 'numberWithFallback',
})

/** Read only under the name of a network. */
const ONLY_PER_NETWORK = defineSettings({
  SOROSWAP_ENABLED: 'onOff',
  AQUARIUS_ENABLED: 'onOff',
  DEFINDEX_ENABLED: 'onOff',
  PHOENIX_ENABLED: 'onOff',
  REFLECTOR_ENABLED: 'onOff',
  COINBASE_ENABLED: 'onOff',
  SEP40_ENABLED: 'onOff',
  FACILITATOR_DAILY_CEILING: 'decimal',
})

const SHARED = defineSettings({
  // General and server
  NODE_ENV: 'nodeEnv',
  LOG_LEVEL: 'checkedByReader',
  STELLAR_NETWORK: 'network',
  ENABLED_NETWORKS: 'text',
  PORT: 'wholeNumber',
  HOST: 'text',

  // Database, cache and queues
  DATABASE_URL: 'text',
  DIRECT_DATABASE_URL: 'text',
  DB_POOL_SIZE: 'wholeNumber',
  DB_POOL_TIMEOUT_MS: 'wholeNumber',
  DB_STATEMENT_TIMEOUT_MS: 'timeLimit',
  DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: 'timeLimit',
  DB_LONG_RUNNING_STATEMENT_TIMEOUT_MS: 'timeLimit',
  REDIS_URL: 'redisUrl',
  PRICE_CACHE_TTL: 'wholeNumber',
  SNAPSHOT_CACHE_TTL: 'wholeNumber',
  TVL_CACHE_TTL: 'wholeNumber',
  API_KEY_CACHE_TTL: 'wholeNumber',
  ASSET_CACHE_TTL: 'wholeNumber',
  ASSET_FAILURE_CACHE_TTL: 'numberWithFallback',

  // Prices
  PRICE_STALE_THRESHOLD_SECONDS: 'wholeNumber',
  STALENESS_BOUND_SECONDS: 'wholeNumber',
  PREMIUM_STALENESS_SECONDS: 'wholeNumber',
  PRICE_MIN_PLAUSIBLE: 'decimal',
  PRICE_MAX_PLAUSIBLE: 'decimal',
  FIAT_RATES_JSON: 'text',

  // Outbound requests
  HTTP_TIMEOUT_MS: 'wholeNumber',
  OUTBOUND_ALLOWED_HOSTS: 'text',
  X402_FACILITATOR_URL: 'url',
  COINBASE_EXCHANGE_BASE_URL: 'url',
  KUCOIN_API_KEY: 'text',
  KUCOIN_API_SECRET: 'text',
  GATEIO_API_KEY: 'text',
  GATEIO_API_SECRET: 'text',

  // Ingestion
  POLL_INTERVAL_MS: 'wholeNumber',
  SDEX_PAGE_SIZE: 'wholeNumber',
  AMM_PAGE_SIZE: 'wholeNumber',
  INGEST_INITIAL_LOOKBACK_HOURS: 'wholeNumber',
  INGEST_PLAUSIBILITY_THRESHOLD: 'decimal',
  INGEST_PLAUSIBILITY_WINDOW_MINUTES: 'wholeNumber',
  INGEST_PLAUSIBILITY_MIN_SAMPLES: 'wholeNumber',
  PHOENIX_POLL_INTERVAL_MS: 'wholeNumber',
  PHOENIX_POOL_CACHE_TTL_MS: 'wholeNumber',

  // SEP-40 publisher
  SEP40_DEVIATION_PCT: 'numberWithFallback',
  SEP40_MAX_INTERVAL_MS: 'numberWithFallback',
  SEP40_MIN_WRITE_INTERVAL_MS: 'numberWithFallback',
  SEP40_MAX_AGE_SECONDS: 'numberWithFallback',
  SEP40_POLL_INTERVAL_MS: 'numberWithFallback',

  // Reconciliation and alerts
  RECONCILIATION_INTERVAL_MS: 'wholeNumber',
  RECONCILIATION_FRESHNESS_SECONDS: 'wholeNumber',
  RECONCILIATION_THRESHOLD_PCT: 'decimal',
  RECONCILIATION_ALERT_COOLDOWN_SECONDS: 'wholeNumber',
  RECONCILIATION_PAIR_THRESHOLDS: 'text',
  ALERT_EVALUATION_INTERVAL_MS: 'wholeNumber',
  ALERT_DEAD_BAND_BPS: 'wholeNumber',
  ALERT_COOLDOWN_SECONDS: 'wholeNumber',

  // WebSocket
  WS_PING_INTERVAL_MS: 'wholeNumber',
  WS_MAX_MISSED_PINGS: 'wholeNumber',
  WS_COALESCE_INTERVAL_MS: 'numberWithFallback',
  WS_SLOW_CLIENT_BUFFER_BYTES: 'numberWithFallback',
  WS_MAX_BUFFERED_BYTES: 'numberWithFallback',
  WS_MAX_CONGESTED_MS: 'numberWithFallback',
  WS_BUFFER_SWEEP_INTERVAL_MS: 'numberWithFallback',

  // API, keys and limits
  ADMIN_API_KEY: 'text',
  ADMIN_TOKEN: 'text',
  REQUIRE_API_KEY: 'exactOnOff',
  LEGACY_READ_PRICES_SCOPE: 'exactOnOff',
  KEY_LAST_USED_THROTTLE_SECONDS: 'wholeNumberWithFallback',
  API_KEY_LAST_USED_THROTTLE_SECONDS: 'wholeNumberWithFallback',
  KEY_ROTATION_OVERLAP_HOURS: 'wholeNumberWithFallback',
  API_KEY_DEFAULT_LIFETIME_DAYS: 'checkedByReader',
  RATE_LIMIT_IP_MAX: 'wholeNumber',
  GLOBAL_RATE_LIMIT_MAX: 'checkedByReader',
  CORS_ALLOWED_ORIGINS: 'text',
  CORS_ADMIN_ALLOWED_ORIGINS: 'text',
  CORS_PUBLIC_BLOCKED_ORIGINS: 'text',
  GRAPHQL_MAX_QUERY_DEPTH: 'checkedByReader',
  GRAPHIQL_ENABLED: 'onOff',
  GRAPHQL_INTROSPECTION_ENABLED: 'onOff',
  READINESS_REDIS_CHECK: 'exactOnOff',
  READINESS_TIMEOUT_MS: 'numberWithFallback',
  READINESS_CACHE_MS: 'numberWithFallback',

  // Payments
  BAZAAR_CATALOG_WRITES_PER_MIN: 'numberWithFallback',
  BAZAAR_CATALOG_WRITES_PER_DAY: 'numberWithFallback',
  FACILITATOR_SPEND_CEILING: 'decimal',
  FACILITATOR_CALLER_ALLOWLIST: 'text',

  // Clean-up jobs
  SNAPSHOT_PRUNE_BATCH_SIZE: 'cleanUpNumber',
  RATE_PRUNE_BATCH_SIZE: 'cleanUpNumber',
  ORACLE_COMPARISON_PRUNE_BATCH_SIZE: 'cleanUpNumber',
  POOL_SNAPSHOT_RETENTION_ENABLED: 'exactOnOff',
  POOL_SNAPSHOT_RETENTION_DAYS: 'cleanUpNumber',
  POOL_SNAPSHOT_PRUNE_BATCH_SIZE: 'cleanUpNumber',
  POOL_SNAPSHOT_PRUNE_PAUSE_MS: 'cleanUpNumber',
  POOL_SNAPSHOT_PRUNE_MAX_BATCHES: 'cleanUpNumber',
  PRICE_POINTS_RETENTION_ENABLED: 'exactOnOff',
  PRICE_POINTS_RETENTION_DAYS: 'checkedByReader',
  PRICE_POINTS_PRUNE_BATCH_SIZE: 'cleanUpNumber',
  PRICE_POINTS_PRECREATE_DAYS: 'wholeNumber',
  PRICE_POINTS_DROP_EXPIRED: 'exactOnOff',
  PRICE_AGGREGATES_RETENTION_DAYS: 'cleanUpNumber',
  PRICE_AGGREGATES_PRUNE_BATCH_SIZE: 'cleanUpNumber',
  PRICE_AGGREGATES_PRUNE_MAX_BATCHES: 'cleanUpNumber',
  PRICE_AGGREGATES_KEEP_ROWS: 'cleanUpNumber',
  // These six log an error and use their default by themselves.
  VENUE_DISPERSION_RETENTION_DAYS: 'numberWithFallback',
  QUARANTINED_PRICE_POINT_RETENTION_DAYS: 'numberWithFallback',
  ORACLE_PUBLICATION_RETENTION_DAYS: 'numberWithFallback',
  AUDIT_PRUNE_BATCH_SIZE: 'numberWithFallback',
  AUDIT_PRUNE_MAX_BATCHES: 'numberWithFallback',
  AUDIT_PRUNE_BATCH_PAUSE_MS: 'numberWithFallback',

  // MCP server
  MCP_MAX_RESULT_BYTES: 'wholeNumberWithFallback',
  MCP_MAX_UPSTREAM_BYTES: 'wholeNumberWithFallback',
  MCP_DEFAULT_PAGE_LIMIT: 'wholeNumberWithFallback',
  MCP_MAX_PAGE_LIMIT: 'wholeNumberWithFallback',
  MCP_OPENAPI_PATH: 'text',
  MCP_TRANSPORT: 'checkedByReader',
  MCP_HTTP_AUTH_TOKEN: 'checkedByReader',
  MCP_HTTP_HOST: 'text',
  MCP_HTTP_PORT: 'checkedByReader',
  MCP_HTTP_PATH: 'text',

  // The live OpenAPI check (scripts/validate-live-spec.ts) and what GitHub gives it
  LIVE_API_URL: 'text',
  LENS_URL: 'text',
  GITHUB_ACTIONS: 'text',
  GITHUB_TOKEN: 'text',
  GH_TOKEN: 'text',
  GITHUB_REPOSITORY: 'text',
  GITHUB_STEP_SUMMARY: 'text',
})

/**
 * In .env.example but read by programs of their own, in `scripts/` and
 * `examples/`, which check them themselves. Declared so that every documented
 * name is known here; the service does nothing with them.
 */
const OTHER_PROGRAMS = defineSettings({
  BACKFILL_PAGE_SIZE: 'text',
  BACKFILL_MAX_PAGES: 'text',
  BACKFILL_PAGE_DELAY_MS: 'text',
  BACKFILL_LOOKBACK_LEDGERS: 'text',
  BENCH_MODE: 'text',
  BENCH_SUBSCRIBERS_PER_PAIR: 'text',
  BENCH_EVENTS_PER_PAIR: 'text',
  ORACLE_RELAY_API_URL: 'text',
  ORACLE_RELAY_RPC_URL: 'text',
  ORACLE_RELAY_NETWORK_PASSPHRASE: 'text',
  ORACLE_RELAY_CONTRACT_ID: 'text',
  ORACLE_RELAY_SOURCE_SECRET: 'text',
  ORACLE_RELAY_ASSET_A: 'text',
  ORACLE_RELAY_ASSET_B: 'text',
  ORACLE_RELAY_INTERVAL_MS: 'text',
  ALERT_BOT_WS_URL: 'text',
  ALERT_BOT_ASSET_A: 'text',
  ALERT_BOT_ASSET_B: 'text',
  ALERT_BOT_THRESHOLD: 'text',
  ALERT_BOT_DIRECTION: 'text',
  ALERT_BOT_PAYMENT: 'text',
  ALERT_BOT_NOTIFY_URL: 'text',
  ALERT_BOT_NOTIFY_SECRET: 'text',
  MCP_AGENT_SECRET_KEY_TESTNET: 'text',
  MCP_AGENT_SECRET_KEY_MAINNET: 'text',
  MCP_ENABLE_MAINNET: 'text',
  MCP_ALLOW_MAINNET: 'text',
  MCP_PAID_CALL_ALLOWED_HOSTS: 'text',
  MCP_MAX_PAYMENT_PRICE: 'text',
  MCP_DAILY_SPEND_CEILING: 'text',
  MCP_SPEND_STATE_FILE: 'text',
  MCP_PAYMENT_LEDGER_FILE: 'text',
  MCP_METRIC_HOSTS: 'text',
  MCP_METRIC_NETWORKS: 'text',
})

const SETTINGS = {
  ...SHARED,
  ...SHARED_AND_PER_NETWORK,
  ...perNetwork(SHARED_AND_PER_NETWORK),
  ...perNetwork(ONLY_PER_NETWORK),
  ...OTHER_PROGRAMS,
}

export type EnvironmentKey = keyof typeof SETTINGS

export const ENVIRONMENT_KEYS = Object.keys(SETTINGS) as EnvironmentKey[]

const kindOf = (key: EnvironmentKey): Kind => KINDS[SETTINGS[key]]

// ── Schema ────────────────────────────────────────────────────────────────────

const environmentSchema = z.object(
  Object.fromEntries(
    ENVIRONMENT_KEYS.map(key => [
      key,
      z.string().superRefine((value, ctx) => {
        const message = kindOf(key).problem(value)
        if (message) ctx.addIssue({ code: 'custom', message })
      }).optional(),
    ])
  ) as Record<EnvironmentKey, z.ZodOptional<z.ZodString>>
)

export type Environment = z.infer<typeof environmentSchema>

// ── Reading ───────────────────────────────────────────────────────────────────

/** One variable, now. An unusable value counts as unset, so the caller's default applies. */
export function getEnvironmentValue(key: EnvironmentKey): string | undefined {
  const value = process.env[key]
  return value === undefined || kindOf(key).unusable(value) ? undefined : value
}

const environment = Object.defineProperties(
  {},
  Object.fromEntries(
    ENVIRONMENT_KEYS.map(key => [key, { enumerable: true, get: () => getEnvironmentValue(key) }])
  )
) as Environment

/** All declared variables. Each property is read when it is used, not when this is called. */
export function getEnvironment(): Environment {
  return environment
}

/**
 * Per-venue cycle deadlines are keyed by venue name, which the adapter registry
 * owns and which can grow, so they are read by prefix rather than declared.
 */
const CYCLE_DEADLINE_VENUE_PREFIX = 'INGEST_CYCLE_DEADLINE_MS_'

/** Read a per-venue override under the one prefix that allows it. Any other name is a programming error. */
export function getPrefixedEnvironmentValue(name: string): string | undefined {
  if (!name.startsWith(CYCLE_DEADLINE_VENUE_PREFIX)) {
    throw new Error(`[config] ${name} is not a prefixed environment variable`)
  }
  return process.env[name]
}

/**
 * The raw environment, undeclared names included. Only for the logger, which
 * must scrub every secret that is present, whoever put it there.
 */
export function rawEnvironment(): EnvironmentSource {
  return process.env
}

// ── Start-up ──────────────────────────────────────────────────────────────────

/** Every declared variable whose value has something wrong with it. Never contains a value. */
export function environmentProblems(source: EnvironmentSource = process.env): { name: string; problem: string }[] {
  const result = environmentSchema.safeParse({ ...source })
  if (result.success) return []
  return result.error.issues.map(issue => ({ name: String(issue.path[0]), problem: issue.message }))
}

/**
 * Go over the whole environment once, when the service starts. Warns about
 * every bad value by name. Throws only when `DATABASE_URL` is missing in
 * production: a service that refuses to start is worse than one that serves
 * the routes that do not need the missing piece.
 */
export function checkEnvironment(
  log: { warn(context: object, message: string): void },
  source: EnvironmentSource = process.env
): void {
  for (const { name, problem } of environmentProblems(source)) {
    log.warn({ envVar: name }, `${name} ${problem}`)
  }
  if (source.NODE_ENV === 'production' && isBlank(source.DATABASE_URL)) {
    throw new Error('[config] DATABASE_URL is required in production')
  }
}

/** Prisma's CLI uses DIRECT_DATABASE_URL; fall back to the application URL. */
export function ensureDirectDatabaseUrl(): void {
  if (!process.env.DIRECT_DATABASE_URL && process.env.DATABASE_URL) {
    process.env.DIRECT_DATABASE_URL = process.env.DATABASE_URL
  }
}
