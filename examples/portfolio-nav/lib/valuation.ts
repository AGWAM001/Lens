/**
 * What a Stellar account is worth in dollars, from Lens prices.
 *
 * No React in this file, so it can be tested on its own with a fake `fetch`.
 */

/**
 * The USDC that is worth one dollar, per network. These are the issuers Lens
 * itself pegs to USD (`TESTNET_DEFAULT_PEGGED` and `MAINNET_DEFAULT_PEGGED` in
 * `src/config.ts`).
 *
 * The issuer matters: anybody can issue an asset called USDC. Only this one is
 * valued at 1 without asking.
 */
export const USDC_ISSUERS: Readonly<Record<string, string>> = {
  mainnet: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
  testnet: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
}

export interface AssetBalance {
  asset_code: string
  asset_issuer: string | null
  balance: string
}

export interface NavRow {
  asset: string
  issuer: string | null
  balance: number
  /** Dollars for one unit of the asset. Null when there is no price. */
  price: number | null
  /** Dollars for the whole balance. Null when there is no price. */
  value: number | null
  error?: string
}

export interface Valuation {
  rows: NavRow[]
  /** The sum of the rows that have a price. */
  total: number
  /** How many rows have no price, and so are not in the total. */
  unpriced: number
}

export interface ValuationOptions {
  /** Lens base URL, with no slash at the end. */
  lensUrl: string
  /** `mainnet` or `testnet`: sent to Lens, and it decides which USDC is the real one. */
  network: string
  /** Headers for every Lens request. */
  headers?: Record<string, string>
  /** Defaults to the global `fetch`. */
  fetchImpl?: typeof fetch
}

/** The balances above zero of a Horizon account, with native XLM named `XLM`. */
export function balancesFromAccount(account: { balances?: unknown }): AssetBalance[] {
  const raw = Array.isArray(account.balances) ? account.balances : []
  return raw
    .filter((b: any) => parseFloat(b.balance) > 0)
    .map((b: any) => ({
      asset_code: b.asset_type === 'native' ? 'XLM' : b.asset_code,
      asset_issuer: b.asset_type === 'native' ? null : b.asset_issuer,
      balance: b.balance,
    }))
}

/** Is this balance the USDC of `network`, by code and by issuer? */
export function isReferenceUsdc(balance: AssetBalance, network: string): boolean {
  const issuer = USDC_ISSUERS[network]
  return issuer !== undefined && balance.asset_code === 'USDC' && balance.asset_issuer === issuer
}

/**
 * The dollar price of one unit of `assetCode`, from a Lens `/price` answer.
 *
 * Lens answers in the order it holds the pair, and names that order in
 * `assetA` and `assetB`: `price` is how much of `assetB` one `assetA` costs.
 * The built-in mainnet pair is USDC/XLM, so asking for XLM/USDC returns XLM
 * per USDC, and the dollar price of XLM is 1 divided by it.
 *
 * Returns a reason in `error` when there is no usable price: one that is
 * missing, not a number, zero or negative, or an answer that does not say
 * which way round it is.
 */
export function usdPriceFromAnswer(
  data: { assetA?: unknown; assetB?: unknown; price?: unknown },
  assetCode: string
): { price: number } | { error: string } {
  const quoted = typeof data.price === 'number' ? data.price : parseFloat(String(data.price))
  if (!Number.isFinite(quoted)) return { error: 'Invalid price in response' }
  // A price of 0 is "no price", not "worth nothing": dividing by it is not a number either.
  if (quoted <= 0) return { error: 'No price' }

  const a = String(data.assetA ?? '').toUpperCase()
  const b = String(data.assetB ?? '').toUpperCase()
  const code = assetCode.toUpperCase()

  // Both sides USDC (a USDC from another issuer): the codes cannot say which way round.
  if (code !== 'USDC') {
    if (a === code && b === 'USDC') return { price: quoted }
    if (a === 'USDC' && b === code) return { price: 1 / quoted }
  }
  return { error: 'Cannot tell which way the price is quoted' }
}

/** Value one balance. Never throws: a failure is a row with no price. */
export async function valueBalance(balance: AssetBalance, options: ValuationOptions): Promise<NavRow> {
  const amount = parseFloat(balance.balance)
  const base = { asset: balance.asset_code, issuer: balance.asset_issuer, balance: amount }
  const noPrice = (error: string): NavRow => ({ ...base, price: null, value: null, error })

  // The real USDC is the dollar here: no request, and `USDC/USDC` is not a pair.
  if (isReferenceUsdc(balance, options.network)) {
    return { ...base, price: 1, value: amount }
  }

  const doFetch = options.fetchImpl ?? fetch
  const pair = `${balance.asset_code}/USDC`
  try {
    const response = await doFetch(`${options.lensUrl}/v1/price/${pair}?network=${options.network}`, {
      headers: options.headers,
    })
    if (!response.ok) return noPrice(`HTTP ${response.status}`)

    const data = (await response.json()) as { assetA?: unknown; assetB?: unknown; price?: unknown }
    const answer = usdPriceFromAnswer(data ?? {}, balance.asset_code)
    if ('error' in answer) return noPrice(answer.error)
    return { ...base, price: answer.price, value: amount * answer.price }
  } catch (err: unknown) {
    return noPrice(err instanceof Error ? err.message : 'Network error')
  }
}

/** Value every balance, and add up the ones that have a price. */
export async function valuePortfolio(
  balances: readonly AssetBalance[],
  options: ValuationOptions
): Promise<Valuation> {
  const rows = await Promise.all(balances.map((b) => valueBalance(b, options)))
  return {
    rows,
    total: rows.reduce((sum, row) => sum + (row.value ?? 0), 0),
    unpriced: rows.filter((row) => row.value === null).length,
  }
}

/** The sentence under the total, or null when every asset has a price. */
export function unpricedNote(unpriced: number): string | null {
  if (unpriced <= 0) return null
  return unpriced === 1
    ? '1 asset has no price and is not in the total.'
    : `${unpriced} assets have no price and are not in the total.`
}
