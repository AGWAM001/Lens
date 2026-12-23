import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * #903: docs/http-metrics.md said that a request over its limit gets a 429
 * with code `PER_KEY_RATE_LIMITED` or `IP_RATE_LIMITED`. Neither text exists
 * anywhere in `src/`; the server sends `rate_limited` for both. A client
 * written from the page waited for a code that never arrives.
 *
 * This reads the page and checks every code it names against the two files
 * that send rate-limit responses.
 */

const ROOT = join(__dirname, '..')
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8')

const DOC = read('docs/http-metrics.md')
const SENDERS = ['src/app.ts', 'src/middleware/globalRateLimit.ts']
const SENDER_SOURCE = SENDERS.map(read).join('\n')

/** Every code written in capitals and ending in `_LIMITED`, once each. */
export function limitedCodesIn(text: string): string[] {
  return [...new Set(text.match(/\b[A-Z][A-Z0-9_]*_LIMITED\b/g) ?? [])].sort()
}

/** The codes of `text` that the given source never sends as a quoted text. */
export function unknownCodes(text: string, source: string): string[] {
  return limitedCodesIn(text).filter(
    code => !source.includes(`'${code}'`) && !source.includes(`"${code}"`)
  )
}

describe('limitedCodesIn', () => {
  it('finds each code once, in capitals only', () => {
    const text = 'code `PER_KEY_RATE_LIMITED` or `IP_RATE_LIMITED`, then `IP_RATE_LIMITED` again, and `rate_limited`.'
    expect(limitedCodesIn(text)).toEqual(['IP_RATE_LIMITED', 'PER_KEY_RATE_LIMITED'])
  })

  it('finds nothing in a text without such a code', () => {
    expect(limitedCodesIn('HTTP 429 with code `rate_limited`. UNLIMITED access.')).toEqual([])
  })
})

describe('unknownCodes', () => {
  const OLD_TEXT =
    'IP limiter. Those requests return HTTP 429 and code `PER_KEY_RATE_LIMITED` or\n' +
    '`IP_RATE_LIMITED`.\n\n' +
    'Those requests return HTTP 503 with code\n`GLOBAL_RATE_LIMITED`.'

  it('fails on the old text of the page: two codes the server never sends', () => {
    expect(unknownCodes(OLD_TEXT, SENDER_SOURCE)).toEqual(['IP_RATE_LIMITED', 'PER_KEY_RATE_LIMITED'])
  })

  it('accepts a code only when the source sends it as a quoted text', () => {
    expect(unknownCodes('`GLOBAL_RATE_LIMITED`', "code: 'GLOBAL_RATE_LIMITED',")).toEqual([])
    // A mention in a comment is not a code the server sends.
    expect(unknownCodes('`GLOBAL_RATE_LIMITED`', '// GLOBAL_RATE_LIMITED is sent here')).toEqual([
      'GLOBAL_RATE_LIMITED',
    ])
  })
})

describe('docs/http-metrics.md', () => {
  it('names no _LIMITED code that the server does not send', () => {
    const unknown = unknownCodes(DOC, SENDER_SOURCE)
    expect(
      unknown,
      `docs/http-metrics.md names ${unknown.join(', ')}, which is in neither ${SENDERS.join(' nor ')}`
    ).toEqual([])
  })

  it('still names GLOBAL_RATE_LIMITED for the 503, which is real', () => {
    expect(limitedCodesIn(DOC)).toEqual(['GLOBAL_RATE_LIMITED'])
    expect(read('src/middleware/globalRateLimit.ts')).toContain("code: 'GLOBAL_RATE_LIMITED'")
    expect(DOC).toMatch(/HTTP 503 with code\s+`GLOBAL_RATE_LIMITED`/)
  })

  it('names rate_limited for the 429, as src/app.ts sends it', () => {
    expect(read('src/app.ts')).toContain("code: 'rate_limited'")
    expect(DOC).toMatch(/HTTP 429 with code\s+`rate_limited`/)
  })

  it('says the scope label tells the two cases apart', () => {
    const section = DOC.slice(DOC.indexOf('### Rate-limit counters'), DOC.indexOf('`global_shed_requests_total`'))
    expect(section).toContain('`scope`')
    expect(section).toContain('`key`')
    expect(section).toContain('`ip`')
    expect(section).toMatch(/response code is the same/)
    // The two values are the ones the code sets.
    expect(read('src/app.ts')).toContain("scope: req.apiKey ? 'key' : 'ip'")
  })

  it('points to src/app.ts for the registration order, not src/index.ts', () => {
    const start = DOC.indexOf('## Registration order')
    const section = DOC.slice(start, DOC.indexOf('\n## ', start + 1))
    expect(section).toContain('(../src/app.ts)')
    expect(section).toContain('buildApp()')
    expect(section).not.toContain('src/index.ts')
  })

  it('gives the order that buildApp() really uses', () => {
    const app = read('src/app.ts')
    const at = (text: string) => {
      const index = app.indexOf(text)
      expect(index, `${text} not found in src/app.ts`).toBeGreaterThan(-1)
      return index
    }
    const metrics = at('app.register(registerHttpMetrics)')

    for (const before of ['app.register(cors', 'app.register(registerCachePolicy)', 'app.register(registerETag)', 'app.register(compress)']) {
      expect(at(before), `${before} should come before the metrics hook`).toBeLessThan(metrics)
    }
    for (const after of [
      'app.register(registerNetworkSelector)',
      'app.register(registerApiKeyAuth)',
      'app.register(registerAdminAuth)',
      'app.register(rateLimit',
      'registerGlobalRateLimit(app',
      'app.register(registerX402)',
    ]) {
      expect(at(after), `${after} should come after the metrics hook`).toBeGreaterThan(metrics)
    }
  })

  it('does not say that every pair subscription is recorded as other', () => {
    expect(DOC).not.toMatch(/pair-specific\s+subscriptions\s+are\s+recorded\s+as\s+`other`/)
    expect(DOC).toMatch(/pair Lens does not watch is recorded as `other`/)
    // The rule the page describes.
    expect(read('src/ws/fanout.ts')).toContain("return WATCHED_PAIR_KEYS.has(pairKey) ? pairKey : 'other'")
  })
})
