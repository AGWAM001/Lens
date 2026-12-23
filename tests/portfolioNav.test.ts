import { describe, it, expect, vi } from 'vitest'
import { MAINNET_DEFAULT_PEGGED, TESTNET_DEFAULT_PEGGED } from '../src/config'
import {
  USDC_ISSUERS,
  balancesFromAccount,
  isReferenceUsdc,
  unpricedNote,
  usdPriceFromAnswer,
  valueBalance,
  valuePortfolio,
  type AssetBalance,
} from '../examples/portfolio-nav/lib/valuation'

/**
 * #894: the portfolio example left USDC out of the total (it asked Lens for
 * USDC/USDC, which is not a pair) and could read a price upside down (Lens
 * answers in the order it holds the pair, and names it in assetA and assetB).
 */

const LENS = 'http://lens.test'
const MAINNET_USDC = USDC_ISSUERS.mainnet
const TESTNET_USDC = USDC_ISSUERS.testnet
const OTHER_ISSUER = 'GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2'

const xlm = (balance: string): AssetBalance => ({ asset_code: 'XLM', asset_issuer: null, balance })
const usdc = (balance: string, issuer: string = MAINNET_USDC): AssetBalance => ({
  asset_code: 'USDC',
  asset_issuer: issuer,
  balance,
})
const asset = (code: string, balance: string): AssetBalance => ({
  asset_code: code,
  asset_issuer: OTHER_ISSUER,
  balance,
})

type Answer = { status?: number; body?: unknown } | Error

/**
 * A fake Lens. `answers` maps a pair as it is asked for (`XLM/USDC`) to the
 * answer; a pair that is not listed gets a 404, as an unwatched pair does.
 */
function fakeLens(answers: Record<string, Answer> = {}) {
  const requested: string[] = []
  const fetchImpl = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
    const url = new URL(String(input))
    const pair = url.pathname.replace('/v1/price/', '')
    requested.push(pair)
    const answer = answers[pair]
    if (answer instanceof Error) throw answer
    if (!answer) return new Response(JSON.stringify({ error: 'unwatched_pair' }), { status: 404 })
    return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status ?? 200 })
  })
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls: fetchImpl, requested }
}

const options = (fetchImpl: typeof fetch, network = 'mainnet') => ({
  lensUrl: LENS,
  network,
  headers: { 'x-decimal-format': 'string' },
  fetchImpl,
})

describe('the USDC that is worth one dollar', () => {
  it('is the issuer Lens pegs to USD on each network', () => {
    expect(MAINNET_DEFAULT_PEGGED).toBe(`USDC:${MAINNET_USDC}=USD:1.0`)
    expect(TESTNET_DEFAULT_PEGGED).toBe(`USDC:${TESTNET_USDC}=USD:1.0`)
    expect(MAINNET_USDC).not.toBe(TESTNET_USDC)
  })

  it('is matched by code and issuer, for the chosen network only', () => {
    expect(isReferenceUsdc(usdc('1', MAINNET_USDC), 'mainnet')).toBe(true)
    expect(isReferenceUsdc(usdc('1', TESTNET_USDC), 'testnet')).toBe(true)
    // The testnet issuer is nobody special on mainnet, and the reverse.
    expect(isReferenceUsdc(usdc('1', TESTNET_USDC), 'mainnet')).toBe(false)
    expect(isReferenceUsdc(usdc('1', MAINNET_USDC), 'testnet')).toBe(false)
    expect(isReferenceUsdc(usdc('1', OTHER_ISSUER), 'mainnet')).toBe(false)
    expect(isReferenceUsdc({ asset_code: 'USDT', asset_issuer: MAINNET_USDC, balance: '1' }, 'mainnet')).toBe(false)
    expect(isReferenceUsdc(usdc('1', MAINNET_USDC), 'futurenet')).toBe(false)
  })
})

describe('valuing USDC', () => {
  it('values the real USDC at 1 and never asks Lens for USDC/USDC', async () => {
    const lens = fakeLens()

    const valuation = await valuePortfolio([usdc('100')], options(lens.fetchImpl))

    expect(valuation.rows).toEqual([
      { asset: 'USDC', issuer: MAINNET_USDC, balance: 100, price: 1, value: 100 },
    ])
    expect(valuation.total).toBe(100)
    expect(valuation.unpriced).toBe(0)
    expect(lens.calls).not.toHaveBeenCalled()
  })

  it('values the testnet USDC at 1 on testnet', async () => {
    const lens = fakeLens()

    const valuation = await valuePortfolio([usdc('7.5', TESTNET_USDC)], options(lens.fetchImpl, 'testnet'))

    expect(valuation.total).toBe(7.5)
    expect(lens.calls).not.toHaveBeenCalled()
  })

  it('does not value a USDC from another issuer at 1', async () => {
    const lens = fakeLens()

    const valuation = await valuePortfolio([usdc('100', OTHER_ISSUER)], options(lens.fetchImpl))

    expect(valuation.rows[0].price).toBeNull()
    expect(valuation.rows[0].value).toBeNull()
    expect(valuation.total).toBe(0)
    expect(valuation.unpriced).toBe(1)
  })

  it('does not value another USDC at 1 even when Lens answers for a USDC/USDC pair', async () => {
    // Both sides are called USDC, so the answer cannot say which one is priced.
    const lens = fakeLens({ 'USDC/USDC': { body: { assetA: 'USDC', assetB: 'USDC', price: '1' } } })

    const row = await valueBalance(usdc('100', OTHER_ISSUER), options(lens.fetchImpl))

    expect(row.value).toBeNull()
    expect(row.error).toBe('Cannot tell which way the price is quoted')
  })

  it('counts the real USDC and leaves the other one out, side by side', async () => {
    const lens = fakeLens()

    const valuation = await valuePortfolio([usdc('100'), usdc('5000', OTHER_ISSUER)], options(lens.fetchImpl))

    expect(valuation.total).toBe(100)
    expect(valuation.unpriced).toBe(1)
  })
})

describe('the order of the pair', () => {
  it('gives 100 XLM the same value whether Lens answers XLM/USDC or USDC/XLM', async () => {
    const direct = fakeLens({ 'XLM/USDC': { body: { assetA: 'XLM', assetB: 'USDC', price: '0.125' } } })
    const inverse = fakeLens({ 'XLM/USDC': { body: { assetA: 'USDC', assetB: 'XLM', price: '8' } } })

    const a = await valuePortfolio([xlm('100')], options(direct.fetchImpl))
    const b = await valuePortfolio([xlm('100')], options(inverse.fetchImpl))

    expect(a.rows[0].price).toBe(0.125)
    expect(a.total).toBe(12.5)
    expect(b.rows[0].price).toBe(0.125)
    expect(b.total).toBe(12.5)
    // Both asked the same question; only the answer differed.
    expect(direct.requested).toEqual(['XLM/USDC'])
    expect(inverse.requested).toEqual(['XLM/USDC'])
  })

  it('reads the order from assetA and assetB whatever their letter case', () => {
    expect(usdPriceFromAnswer({ assetA: 'usdc', assetB: 'xlm', price: 8 }, 'XLM')).toEqual({ price: 0.125 })
    expect(usdPriceFromAnswer({ assetA: 'xlm', assetB: 'usdc', price: 0.125 }, 'XLM')).toEqual({ price: 0.125 })
  })

  it('accepts the price as a number or as a decimal string', () => {
    expect(usdPriceFromAnswer({ assetA: 'XLM', assetB: 'USDC', price: 0.125 }, 'XLM')).toEqual({ price: 0.125 })
    expect(usdPriceFromAnswer({ assetA: 'XLM', assetB: 'USDC', price: '0.125' }, 'XLM')).toEqual({ price: 0.125 })
  })

  it('gives no price when the answer does not name the pair that was asked for', () => {
    const error = { error: 'Cannot tell which way the price is quoted' }
    expect(usdPriceFromAnswer({ price: '0.125' }, 'XLM')).toEqual(error)
    expect(usdPriceFromAnswer({ assetA: 'AQUA', assetB: 'USDC', price: '0.125' }, 'XLM')).toEqual(error)
    expect(usdPriceFromAnswer({ assetA: 'XLM', assetB: 'EURC', price: '0.125' }, 'XLM')).toEqual(error)
  })
})

describe('a price that is not a price', () => {
  it.each([
    ['0', 'No price'],
    [0, 'No price'],
    ['-1', 'No price'],
    ['abc', 'Invalid price in response'],
    [null, 'Invalid price in response'],
    [undefined, 'Invalid price in response'],
  ])('treats %j as no price', async (price, error) => {
    const lens = fakeLens({ 'XLM/USDC': { body: { assetA: 'XLM', assetB: 'USDC', price } } })

    const valuation = await valuePortfolio([xlm('100')], options(lens.fetchImpl))

    expect(valuation.rows[0]).toEqual({ asset: 'XLM', issuer: null, balance: 100, price: null, value: null, error })
    expect(valuation.total).toBe(0)
    expect(valuation.unpriced).toBe(1)
  })

  it('treats 0 as no price in the inverse order too, and does not divide by it', async () => {
    const lens = fakeLens({ 'XLM/USDC': { body: { assetA: 'USDC', assetB: 'XLM', price: '0' } } })

    const valuation = await valuePortfolio([xlm('100')], options(lens.fetchImpl))

    expect(valuation.rows[0].value).toBeNull()
    expect(Number.isFinite(valuation.total)).toBe(true)
    expect(valuation.total).toBe(0)
  })

  it('reports the status when Lens does not watch the pair', async () => {
    const lens = fakeLens()

    const row = await valueBalance(asset('AQUA', '50'), options(lens.fetchImpl))

    expect(row).toEqual({ asset: 'AQUA', issuer: OTHER_ISSUER, balance: 50, price: null, value: null, error: 'HTTP 404' })
  })

  it('reports a network failure as a row with no price, without throwing', async () => {
    const lens = fakeLens({ 'XLM/USDC': new Error('connection refused') })

    const row = await valueBalance(xlm('100'), options(lens.fetchImpl))

    expect(row.value).toBeNull()
    expect(row.error).toBe('connection refused')
  })
})

describe('the total', () => {
  it('adds the assets that have a price and counts the ones that do not', async () => {
    const lens = fakeLens({
      'XLM/USDC': { body: { assetA: 'USDC', assetB: 'XLM', price: '8' } },
      'BTC/USDC': { body: { assetA: 'BTC', assetB: 'USDC', price: '60000' } },
      'DUST/USDC': { body: { assetA: 'DUST', assetB: 'USDC', price: '0' } },
    })

    const valuation = await valuePortfolio(
      [usdc('100'), xlm('100'), asset('BTC', '0.5'), asset('AQUA', '50'), asset('DUST', '9')],
      options(lens.fetchImpl)
    )

    expect(valuation.rows.map(row => row.value)).toEqual([100, 12.5, 30000, null, null])
    expect(valuation.total).toBe(30112.5)
    expect(valuation.unpriced).toBe(2)
    // One request for each asset that is not the real USDC.
    expect(lens.requested.sort()).toEqual(['AQUA/USDC', 'BTC/USDC', 'DUST/USDC', 'XLM/USDC'])
  })

  it('is 0 with nothing unpriced for an account with no balance', async () => {
    const lens = fakeLens()
    expect(await valuePortfolio([], options(lens.fetchImpl))).toEqual({ rows: [], total: 0, unpriced: 0 })
  })

  it('says how many assets are not in the total', () => {
    expect(unpricedNote(0)).toBeNull()
    expect(unpricedNote(1)).toBe('1 asset has no price and is not in the total.')
    expect(unpricedNote(3)).toBe('3 assets have no price and are not in the total.')
  })
})

describe('the request to Lens', () => {
  it('goes to /v1/price/<asset>/USDC with the network and the headers it was given', async () => {
    const lens = fakeLens({ 'XLM/USDC': { body: { assetA: 'XLM', assetB: 'USDC', price: '0.125' } } })
    const headers = { 'x-decimal-format': 'string', Authorization: 'Bearer test-key' }

    await valueBalance(xlm('1'), { lensUrl: LENS, network: 'testnet', headers, fetchImpl: lens.fetchImpl })

    expect(lens.calls).toHaveBeenCalledTimes(1)
    const [url, init] = lens.calls.mock.calls[0]
    expect(String(url)).toBe('http://lens.test/v1/price/XLM/USDC?network=testnet')
    expect(init?.headers).toEqual(headers)
  })
})

describe('balancesFromAccount', () => {
  it('keeps the balances above zero and names native XLM', () => {
    const account = {
      balances: [
        { asset_type: 'native', balance: '12.5000000' },
        { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: MAINNET_USDC, balance: '100.0000000' },
        { asset_type: 'credit_alphanum4', asset_code: 'AQUA', asset_issuer: OTHER_ISSUER, balance: '0.0000000' },
      ],
    }

    expect(balancesFromAccount(account)).toEqual([
      { asset_code: 'XLM', asset_issuer: null, balance: '12.5000000' },
      { asset_code: 'USDC', asset_issuer: MAINNET_USDC, balance: '100.0000000' },
    ])
    expect(balancesFromAccount({})).toEqual([])
  })
})
