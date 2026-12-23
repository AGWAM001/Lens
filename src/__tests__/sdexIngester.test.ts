// ── Mocks ───────────────────────────────────────────────────────────────────
const mocks = vi.hoisted(() => ({
  db: {
    upsertPricePoints: vi.fn().mockImplementation((points: any[]) => ({
      inserted: points,
      duplicate: [],
      quarantined: [],
    })),
    getIndexerState: vi.fn(),
    setIndexerCursor: vi.fn(),
  },
  webhook: {
    dispatchPriceUpdate: vi.fn().mockResolvedValue(undefined),
  },
  horizon: {
    mockCall: vi.fn(),
    mockTradesCall: vi.fn(),
    mockLedgersCall: vi.fn(),
    mockCursor: vi.fn(),
  }
}))

vi.mock('../db', () => mocks.db)
vi.mock('../webhookDispatcher', () => mocks.webhook)

vi.mock('@stellar/stellar-sdk', async (importOriginal) => {
  const actual = await importOriginal() as any
  
  class MockServer {
    constructor() {}
    trades() { return new MockTradesCallBuilder() }
    ledgers() { return new MockLedgersCallBuilder() }
  }

  class MockTradesCallBuilder {
    forAssetPair() { return this }
    cursor(c: string) {
      mocks.horizon.mockCursor(c)
      return this
    }
    limit() { return this }
    order() { return this }
    call() { return mocks.horizon.mockCall() }
  }

  class MockLedgersCallBuilder {
    order() { return this }
    limit() { return this }
    call() { return mocks.horizon.mockLedgersCall() }
  }

  return {
    ...actual,
    Horizon: {
      Server: MockServer,
    },
  }
})

// ── Imports ──────────────────────────────────────────────────────────────────
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ingestPair, fetchSdexTrades } from '../ingest/venues/sdex'
import { HorizonRateLimitError, isHorizonRateLimitError } from '../ingest/venues/horizon'
import { getFailedSources, resetSourceFailures } from '../ingest/sourceFailures'

describe('SDEX Ingester', () => {
  const mockPair = {
    pairKey: 'XLM-USD',
    assetA: { code: 'XLM', issuer: null },
    assetB: { code: 'USD', issuer: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5' },
  }

  beforeEach(() => {
    vi.clearAllMocks()
    resetSourceFailures()
    global.fetch = vi.fn()
  })

  it('ingests SDEX trades correctly', async () => {
    mocks.db.getIndexerState.mockResolvedValue({ cursor: '0', ledger: null })
    
    // Captured verbatim from GET https://horizon.stellar.org/trades?limit=1&order=desc
    // on 2026-09-30 — Horizon sends no `ledger` on a trade, only `ledger_close_time`.
    // If this fixture ever grows a `ledger` field it stops exercising the TOID path.
    const record = {
      id: '277893235979689985-0',
      paging_token: '277893235979689985-0',
      ledger_close_time: '2026-09-30T19:21:27Z',
      trade_type: 'orderbook',
      base_offer_id: '4889579254407077889',
      base_account: 'GCMTO2QLCBF76V4EUMRKFVHKWLQEE27VRQGKV3X2GKLQD3JYUJRNM4JQ',
      base_amount: '150.0000000',
      base_asset_type: 'native',
      counter_offer_id: '1859615459',
      counter_account: 'GBQURNDHW36S23XPHTWBFLEP5NZ5SKKZETHRGOJXI4WXOMDAQ2YHMWBR',
      counter_amount: '150000.0000000',
      counter_asset_type: 'credit_alphanum4',
      counter_asset_code: 'dXLM',
      counter_asset_issuer: 'GDUD43V3GU5SMMG5BDCIYGJAFYOWPOLDQUBPRTWBVQBKATRS7R52WD3W',
      base_is_seller: false,
      price: { n: '1000', d: '1' },
    }
    expect(record).not.toHaveProperty('ledger')

    mocks.horizon.mockCall.mockResolvedValue({ records: [record] })

    await ingestPair(mockPair as any)

    expect(mocks.db.upsertPricePoints).toHaveBeenCalled()

    // The trade's real ledger must reach both the stored price point and the
    // indexer cursor — otherwise `/status`'s lastIndexedLedger stays null, and
    // a missing ledger would make prisma.pricePoint.createMany reject the batch
    // (the column is a required Int).
    const points = mocks.db.upsertPricePoints.mock.calls[0][0]
    expect(points[0].ledger).toBe(64702061)
    expect(mocks.db.setIndexerCursor).toHaveBeenCalledWith(
      'sdex:testnet:XLM-USD',
      '277893235979689985-0',
      'testnet',
      64702061
    )
  })

  it('handles zero trades safely', async () => {
    mocks.db.getIndexerState.mockResolvedValue({ cursor: '0', ledger: null })
    mocks.horizon.mockCall.mockResolvedValue({
      records: []
    })

    await ingestPair(mockPair as any)

    expect(mocks.db.upsertPricePoints).not.toHaveBeenCalled()
  })

  it('falls back to the stored ledger when a trade id cannot be parsed', async () => {
    mocks.db.getIndexerState.mockResolvedValue({ cursor: '0', ledger: 512345 })
    mocks.horizon.mockCall.mockResolvedValue({
      records: [
        {
          id: 'not-a-toid',
          paging_token: 'not-a-toid',
          base_asset_type: 'native',
          base_amount: '10.0',
          counter_amount: '2.0',
          price: { n: 2, d: 10 },
          ledger_close_time: '2026-09-30T00:00:00Z',
        }
      ]
    })

    await ingestPair(mockPair as any)

    const points = mocks.db.upsertPricePoints.mock.calls[0][0]
    expect(points[0].ledger).toBe(512345)
    expect(mocks.db.setIndexerCursor).toHaveBeenCalledWith(
      'sdex:testnet:XLM-USD',
      'not-a-toid',
      'testnet',
      512345
    )
  })

  it('skips the batch when no ledger can be established', async () => {
    mocks.db.getIndexerState.mockResolvedValue({ cursor: '0', ledger: null })
    mocks.horizon.mockCall.mockResolvedValue({
      records: [
        {
          id: 'not-a-toid',
          paging_token: 'not-a-toid',
          base_asset_type: 'native',
          base_amount: '10.0',
          counter_amount: '2.0',
          price: { n: 2, d: 10 },
          ledger_close_time: '2026-09-30T00:00:00Z',
        }
      ]
    })

    await ingestPair(mockPair as any)

    // A price tagged with a fabricated ledger is worse than none, and the
    // column is required — so nothing is written and the cursor is not moved.
    expect(mocks.db.upsertPricePoints).not.toHaveBeenCalled()
    expect(mocks.db.setIndexerCursor).not.toHaveBeenCalled()
  })

  describe('a failed fetch is not an empty page (#635)', () => {
    it('fetchSdexTrades distinguishes a thrown Horizon error from zero trades', async () => {
      mocks.db.getIndexerState.mockResolvedValue({ cursor: '0', ledger: null })

      mocks.horizon.mockCall.mockRejectedValueOnce(new Error('ECONNRESET'))
      const failed = await fetchSdexTrades(mockPair as any)
      expect(failed.ok).toBe(false)

      mocks.horizon.mockCall.mockResolvedValueOnce({ records: [] })
      const empty = await fetchSdexTrades(mockPair as any)
      expect(empty).toEqual({ ok: true, data: null })
      expect(failed).not.toEqual(empty)
    })

    it('records an SDEX source failure and does not move the cursor', async () => {
      mocks.db.getIndexerState.mockResolvedValue({ cursor: '12345', ledger: 512345 })
      mocks.horizon.mockCall.mockRejectedValue(new Error('Horizon unavailable'))

      await ingestPair(mockPair as any)

      expect(getFailedSources('testnet', mockPair.pairKey)).toEqual(['SDEX'])
      expect(mocks.db.upsertPricePoints).not.toHaveBeenCalled()
      expect(mocks.db.setIndexerCursor).not.toHaveBeenCalled()
    })

    it('a successful fetch with zero trades records no failure and clears an old one', async () => {
      mocks.db.getIndexerState.mockResolvedValue({ cursor: '0', ledger: null })

      mocks.horizon.mockCall.mockRejectedValueOnce(new Error('Horizon unavailable'))
      await ingestPair(mockPair as any)
      expect(getFailedSources('testnet', mockPair.pairKey)).toEqual(['SDEX'])

      mocks.horizon.mockCall.mockResolvedValueOnce({ records: [] })
      await ingestPair(mockPair as any)
      expect(getFailedSources('testnet', mockPair.pairKey)).toEqual([])
      expect(mocks.db.upsertPricePoints).not.toHaveBeenCalled()
      expect(mocks.db.setIndexerCursor).not.toHaveBeenCalled()
    })

    it('rethrows a Horizon 429 in the form the runner backs off on, and records the failure', async () => {
      mocks.db.getIndexerState.mockResolvedValue({ cursor: '12345', ledger: 512345 })
      // The SDK's NetworkError shape: message is the status text (no 429 in
      // it), the Horizon problem body rides along as `.response`.
      const sdkError = Object.assign(new Error('Too Many Requests'), {
        response: { status: 429, title: 'Rate Limit Exceeded' },
      })
      mocks.horizon.mockCall.mockRejectedValue(sdkError)

      const err = await ingestPair(mockPair as any).catch((e) => e)
      expect(err).toBeInstanceOf(HorizonRateLimitError)
      // The runner categorises by message: /429|rate.?limit/i -> rate_limit.
      expect(err.message).toMatch(/429|rate.?limit/i)
      expect(getFailedSources('testnet', mockPair.pairKey)).toEqual(['SDEX'])
      expect(mocks.db.setIndexerCursor).not.toHaveBeenCalled()
    })

    it('recognises a 429 in the shapes an SDK/HTTP error can carry', () => {
      expect(isHorizonRateLimitError(new Error('Request failed with status code 429'))).toBe(true)
      expect(isHorizonRateLimitError(Object.assign(new Error('x'), { status: 429 }))).toBe(true)
      expect(
        isHorizonRateLimitError(Object.assign(new Error('x'), { response: { status: 429 } })),
      ).toBe(true)
      expect(
        isHorizonRateLimitError(
          Object.assign(new Error('x'), { response: { data: { status: 429 } } }),
        ),
      ).toBe(true)
      expect(isHorizonRateLimitError(new Error('ECONNRESET'))).toBe(false)
      expect(
        isHorizonRateLimitError(Object.assign(new Error('Not Found'), { response: { status: 404 } })),
      ).toBe(false)
    })
  })

  it('starts fresh ingester from now by default when no saved cursor exists', async () => {
    mocks.db.getIndexerState.mockResolvedValue({ cursor: null, ledger: null })
    // Mock the trades call: first call is for resolving "now" trade token, second call is fetching trades with that cursor
    mocks.horizon.mockCall
      .mockResolvedValueOnce({ records: [{ paging_token: '999999-0' }] })
      .mockResolvedValueOnce({ records: [] })

    await ingestPair(mockPair as any)

    // Verify setIndexerCursor was called with resolved cursor to save starting position
    expect(mocks.db.setIndexerCursor).toHaveBeenCalledWith(
      'sdex:testnet:XLM-USD',
      '999999-0',
      'testnet',
      undefined
    )
    // Verify cursor('999999-0') was passed to Horizon call chain
    expect(mocks.horizon.mockCursor).toHaveBeenCalledWith('999999-0')
  })

  it('does not save literal "now" as cursor when latest trade lookup fails (#636)', async () => {
    mocks.db.getIndexerState.mockResolvedValue({ cursor: null, ledger: null })
    // First call (resolving "now" trade token) fails; second call (fetching trades) returns empty
    mocks.horizon.mockCall
      .mockRejectedValueOnce(new Error('Horizon timeout'))
      .mockResolvedValueOnce({ records: [] })

    await ingestPair(mockPair as any)

    expect(mocks.db.setIndexerCursor).not.toHaveBeenCalled()
    expect(mocks.horizon.mockCursor).toHaveBeenCalledWith('now')
  })
})
