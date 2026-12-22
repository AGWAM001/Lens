import { fetchWithTimeout } from '../../fetch'
import { horizon_rate_limit_remaining } from '../../metrics'
import type { NetworkName } from '../../config'

export class HorizonRateLimitError extends Error {
  readonly status = 429

  constructor(url: string, message?: string) {
    super(message ?? `Horizon rate limit persisted after retries for ${new URL(url).pathname}`)
    this.name = 'HorizonRateLimitError'
  }
}

/**
 * Whether an error from a Horizon call that did NOT go through
 * `fetchHorizonJson` is a 429 (#635).
 *
 * The Stellar SDK's call builder catches the HTTP error and rethrows its own
 * `NetworkError`: the message is the status *text* ("Too Many Requests", no
 * 429 in it) and the Horizon problem body rides along as `.response`
 * (`{ status: 429, title: 'Rate Limit Exceeded', ... }`). A raw HTTP client
 * error instead carries `.response.status`. Check both shapes, plus the
 * message, so a rate limit is recognised however it arrives — the runner
 * categorises by message, and "Too Many Requests" matches none of its
 * patterns, which is how a 429 used to be retried at full speed.
 */
export function isHorizonRateLimitError(err: unknown): boolean {
  if (err instanceof HorizonRateLimitError) return true
  if (!err || typeof err !== 'object') return false
  const e = err as {
    status?: unknown
    message?: unknown
    response?: { status?: unknown; statusCode?: unknown; data?: { status?: unknown } }
    cause?: unknown
  }
  if (e.status === 429) return true
  if (e.response?.status === 429 || e.response?.statusCode === 429) return true
  if (e.response?.data?.status === 429) return true
  // SDK NetworkError: .response is the Horizon problem body itself.
  const body = e.response as { status?: unknown; title?: unknown } | undefined
  if (body?.status === 429) return true
  if (typeof body?.title === 'string' && /rate.?limit/i.test(body.title)) return true
  if (typeof e.message === 'string' && /429|rate.?limit|too many requests/i.test(e.message)) return true
  return e.cause !== undefined && e.cause !== err && isHorizonRateLimitError(e.cause)
}

/**
 * How long to wait before retrying a 429.
 *
 * Horizon's own `Retry-After` wins when it sends one — it knows when the window
 * resets and we do not. Otherwise exponential with full jitter in the 0.75–1.25
 * band: every ingester polls on the same interval, so a fixed backoff makes
 * four venues retry in lockstep and rate-limit each other again.
 */
function delayForRetry(retryAfter: string | null, attempt: number): number {
  if (retryAfter) {
    const seconds = Number(retryAfter)
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
    const date = Date.parse(retryAfter)
    if (Number.isFinite(date)) return Math.max(0, date - Date.now())
  }
  const exponential = Math.min(1_000 * 2 ** attempt, 30_000)
  return Math.round(exponential * (0.75 + Math.random() * 0.5))
}

function retryDelay(response: Response, attempt: number): number {
  return delayForRetry(response.headers.get('retry-after'), attempt)
}

/** Sleep that gives up as soon as the cycle is abandoned. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done, { once: true })
  })
}

export interface FetchHorizonJsonOptions {
  /** Total attempts, including the first. */
  attempts?: number
  /**
   * The cycle deadline's signal (#351). Passed to every request and to the
   * backoff sleep, so an abandoned cycle does not sit out a 30-second retry
   * wait after it has been told to stop.
   */
  signal?: AbortSignal
}

/**
 * Fetch and validate Horizon JSON, retrying a 429 instead of treating it as
 * empty data (#348).
 *
 * The bug this fixes is quiet: a rate-limited `liquidity_pools` call returned a
 * body with no `_embedded.records`, the caller read that as "this pair has no
 * pools", and the venue silently stopped producing prices until the next cycle
 * happened to land outside the window. A 429 is now either retried or raised.
 *
 * Every request goes through `fetchWithTimeout`, so it carries both the
 * configured HTTP timeout and the caller's abort signal — a bare `fetch` here
 * would be a request with no upper bound on how long it can hang, inside a loop
 * whose whole purpose is to have one.
 */
export async function fetchHorizonJson<T>(
  url: string,
  network: NetworkName,
  options: FetchHorizonJsonOptions = {},
): Promise<T> {
  const attempts = options.attempts ?? 3
  const { signal } = options

  for (let attempt = 0; attempt < attempts; attempt++) {
    const response = await fetchWithTimeout(url, { signal })
    const remaining = response.headers.get('x-ratelimit-remaining')
    if (remaining !== null && Number.isFinite(Number(remaining))) {
      horizon_rate_limit_remaining.set({ network }, Number(remaining))
    }

    if (response.status === 429) {
      if (attempt + 1 === attempts) throw new HorizonRateLimitError(url)
      await sleep(retryDelay(response, attempt), signal)
      // The deadline fired while we were waiting out the window: stop rather
      // than spend another request the cycle no longer wants.
      if (signal?.aborted) throw new HorizonRateLimitError(url)
      continue
    }
    if (!response.ok) {
      throw new Error(`Horizon request failed with HTTP ${response.status} for ${new URL(url).pathname}`)
    }
    return await response.json() as T
  }
  throw new HorizonRateLimitError(url)
}

/**
 * The status and `Retry-After` of a Horizon failure that did not come from
 * `fetch` — the SDK's `CallBuilder.call()` rejects with the underlying axios
 * error, whose response lives on `err.response`.
 */
function errorResponse(err: unknown): { status: number | null; retryAfter: string | null } {
  const anyErr = err as any
  const response = anyErr?.response ?? anyErr
  const status = typeof response?.status === 'number' ? response.status : null
  const headers = response?.headers as Record<string, unknown> | undefined
  const raw = headers?.['retry-after'] ?? headers?.['Retry-After']
  return {
    status,
    retryAfter: typeof raw === 'string' ? raw : raw == null ? null : String(raw),
  }
}

/**
 * Run an SDK-backed Horizon request with the same 429 policy as
 * {@link fetchHorizonJson}.
 *
 * The SDK's builder chain is the only way to ask for an asset-pair page of
 * trades, so callers that need it (the backfill's paging loop) would otherwise
 * get the exact bug #348 removed: a rate-limited page rejects, the caller's
 * `catch` treats it as a failed page, and the walk stops early with the rest of
 * the window silently missing. Here the page is retried with the same backoff,
 * and only after the attempts run out does it reach the caller's error path.
 */
export async function callHorizonWithRetry<T>(
  request: () => Promise<T>,
  url: string,
  options: FetchHorizonJsonOptions = {},
): Promise<T> {
  const attempts = options.attempts ?? 3
  const { signal } = options

  for (let attempt = 0; attempt < attempts; attempt++) {
    if (signal?.aborted) throw new HorizonRateLimitError(url)
    try {
      return await request()
    } catch (err) {
      const { status, retryAfter } = errorResponse(err)
      if (status !== 429) throw err
      if (attempt + 1 === attempts) throw new HorizonRateLimitError(url)
      await sleep(delayForRetry(retryAfter, attempt), signal)
      if (signal?.aborted) throw new HorizonRateLimitError(url)
    }
  }
  throw new HorizonRateLimitError(url)
}
