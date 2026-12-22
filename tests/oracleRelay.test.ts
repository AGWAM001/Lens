import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  HELP_TEXT,
  UnusablePriceError,
  fetchLensPrice,
  formatOraclePrice,
  runOracleRelay,
  type OracleRelayConfig,
} from '../examples/oracle-relay/relay'

/**
 * #897: for a watched pair without any trade or pool price, Lens answers 200
 * with `price: 0`. The relay only checked the type, so it wrote `0.0000000`
 * into the contract as if it were a price.
 *
 * Every request here goes to a fake `fetch`. No network, and no key.
 */

const API = 'http://lens.test'

type Reply = { status?: number; body?: unknown }

/** Replace the global fetch. Each call takes the next reply; the last one repeats. */
function fakeFetch(...replies: Reply[]) {
  let next = 0
  const calls: Array<{ url: string; headers: Record<string, string> }> = []
  const impl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), headers: { ...((init?.headers ?? {}) as Record<string, string>) } })
    const reply = replies[Math.min(next++, replies.length - 1)]
    return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status ?? 200 })
  })
  vi.stubGlobal('fetch', impl)
  return { calls }
}

const priced = (price: unknown): Reply => ({
  body: { assetA: 'XLM', assetB: 'USDC', price, lastUpdated: '2026-01-02T03:04:05.000Z' },
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('fetchLensPrice', () => {
  it.each([
    ['the number 0', 0],
    ['the text "0"', '0'],
    ['the text "0.000000000000000000"', '0.000000000000000000'],
    ['a negative number', -1.5],
    ['a negative text', '-0.25'],
    ['text that is not a number', 'abc'],
    ['an empty text', ''],
    ['a text of spaces', '   '],
    ['the text "NaN"', 'NaN'],
    ['the text "Infinity"', 'Infinity'],
    ['a number with text after it', '12abc'],
  ])('refuses %s, with an error that names the pair', async (_name, price) => {
    fakeFetch(priced(price))

    const attempt = fetchLensPrice(API, 'XLM', 'USDC')

    await expect(attempt).rejects.toBeInstanceOf(UnusablePriceError)
    await expect(attempt).rejects.toThrow('XLM/USDC')
    await expect(attempt).rejects.toThrow('expected a finite number above 0')
  })

  it('shows the refused value in the error', async () => {
    fakeFetch(priced('0'))
    await expect(fetchLensPrice(API, 'AQUA', 'XLM')).rejects.toThrow(
      'Lens has no usable price for AQUA/XLM: got "0", expected a finite number above 0'
    )
  })

  it('passes "0.00000001" on unchanged', async () => {
    fakeFetch(priced('0.00000001'))

    const snapshot = await fetchLensPrice(API, 'XLM', 'USDC', { stringDecimals: true })

    expect(snapshot.price).toBe('0.00000001')
    // What is written on chain: the text as it came, not 0.0000000.
    expect(formatOraclePrice(snapshot.price)).toBe('0.00000001')
  })

  it.each([
    ['0.125', '0.125'],
    ['0.125000000000000000', '0.125000000000000000'],
    [0.125, 0.125],
    ['1563.5', '1563.5'],
  ])('passes the price %j on unchanged', async (price, expected) => {
    fakeFetch(priced(price))

    const snapshot = await fetchLensPrice(API, 'XLM', 'USDC')

    expect(snapshot).toEqual({
      assetA: 'XLM',
      assetB: 'USDC',
      price: expected,
      timestamp: '2026-01-02T03:04:05.000Z',
    })
  })

  it('still refuses a payload with no price, or a price of the wrong type', async () => {
    fakeFetch({ body: { assetA: 'XLM', assetB: 'USDC' } })
    await expect(fetchLensPrice(API, 'XLM', 'USDC')).rejects.toThrow(
      'Lens price payload did not include a valid price'
    )

    fakeFetch(priced(null))
    await expect(fetchLensPrice(API, 'XLM', 'USDC')).rejects.toThrow(
      'Lens price payload did not include a valid price'
    )
  })

  it('still reports an HTTP failure, and that is not a refused price', async () => {
    fakeFetch({ status: 404 })

    const attempt = fetchLensPrice(API, 'XLM', 'USDC')

    await expect(attempt).rejects.toThrow('Lens price request failed with HTTP 404')
    await expect(attempt).rejects.not.toBeInstanceOf(UnusablePriceError)
  })

  it('asks for exact decimals only when told to', async () => {
    const plain = fakeFetch(priced('0.125'))
    await fetchLensPrice(`${API}/`, 'XLM', 'USDC')
    expect(plain.calls[0].url).toBe('http://lens.test/price/XLM/USDC')
    expect(plain.calls[0].headers).toEqual({})

    const exact = fakeFetch(priced('0.125'))
    await fetchLensPrice(API, 'XLM', 'USDC', { stringDecimals: true })
    expect(exact.calls[0].headers).toEqual({ 'X-Decimal-Format': 'string' })
  })
})

describe('runOracleRelay', () => {
  // Made up. The relay stops at the price, so none of these is ever used.
  const config: OracleRelayConfig = {
    apiUrl: API,
    contractId: 'not-a-real-contract',
    sourceSecret: 'not-a-real-secret',
    assetA: 'XLM',
    assetB: 'USDC',
    intervalMs: 1,
    networkPassphrase: 'Test SDF Network ; September 2015',
    rpcUrl: 'http://rpc.test',
  }

  it('ends with an error with --once when Lens has no price', async () => {
    const lens = fakeFetch(priced(0))

    const attempt = runOracleRelay(config, true)

    await expect(attempt).rejects.toBeInstanceOf(UnusablePriceError)
    await expect(attempt).rejects.toThrow('XLM/USDC')
    // Only Lens was asked: nothing went to the RPC server, so nothing was written.
    expect(lens.calls.map(call => call.url)).toEqual(['http://lens.test/price/XLM/USDC'])
  })

  it('asks Lens for exact decimals', async () => {
    const lens = fakeFetch(priced('0'))

    await expect(runOracleRelay(config, true)).rejects.toBeInstanceOf(UnusablePriceError)

    expect(lens.calls[0].headers).toEqual({ 'X-Decimal-Format': 'string' })
  })

  it('logs a refused price in the loop and tries again at the next interval', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    // Refused twice, then a failure of another kind, which ends the loop.
    const lens = fakeFetch(priced('0'), priced(0), { status: 503 })

    await expect(runOracleRelay(config, false)).rejects.toThrow('Lens price request failed with HTTP 503')

    expect(lens.calls).toHaveLength(3)
    expect(lens.calls.every(call => call.url === 'http://lens.test/price/XLM/USDC')).toBe(true)
    expect(warn).toHaveBeenCalledTimes(2)
    expect(String(warn.mock.calls[0][0])).toBe(
      '[oracle-relay] Lens has no usable price for XLM/USDC: got "0", expected a finite number above 0; ' +
      'nothing written, trying again in 1 ms'
    )
  })
})

describe('the documented settings', () => {
  const SETTINGS = [
    'ORACLE_RELAY_API_URL',
    'ORACLE_RELAY_CONTRACT_ID',
    'ORACLE_RELAY_SOURCE_SECRET',
    'ORACLE_RELAY_ASSET_A',
    'ORACLE_RELAY_ASSET_B',
    'ORACLE_RELAY_INTERVAL_MS',
    'ORACLE_RELAY_RPC_URL',
    'ORACLE_RELAY_NETWORK_PASSPHRASE',
  ]
  const relaySource = readFileSync(join(__dirname, '../examples/oracle-relay/relay.ts'), 'utf8')
  const readme = readFileSync(join(__dirname, '../examples/oracle-relay/README.md'), 'utf8')

  it('are the eight the relay reads', () => {
    const read = [...new Set(relaySource.match(/process\.env\.(ORACLE_RELAY_[A-Z_]+)/g))].map(m =>
      m.replace('process.env.', '')
    )
    expect(read.sort()).toEqual([...SETTINGS].sort())
  })

  it.each(SETTINGS)('%s is in --help and in the README', setting => {
    expect(HELP_TEXT).toContain(`${setting}=`)
    expect(readme).toContain(`\`${setting}\``)
  })

  it('gives the two testnet defaults in --help and in the README', () => {
    for (const text of [HELP_TEXT, readme]) {
      expect(text).toContain('https://soroban-testnet.stellar.org')
      expect(text).toContain('Test SDF Network ; September 2015')
    }
  })
})
