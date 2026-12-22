/**
 * Trade direction must be decided by an asset's full identity — type, code
 * and issuer — never by its code alone (#656).
 *
 * Anyone can issue an asset with any code, so a watched pair can have the
 * same code on both sides under different issuers. Comparing only the code
 * made Horizon's base asset always look like assetA for such a pair: when
 * Horizon put assetB first, the stored price was inverted and the volumes
 * were swapped. The same code-only shortcut also treated an issued asset
 * called XLM as native XLM when querying Horizon.
 *
 * Every issuer below is generated in the test; none is hand-typed.
 */
const mocks = vi.hoisted(() => {
  const log: any = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  }
  log.child = vi.fn(() => log)
  return {
    log,
    db: {
      prisma: { poolSnapshot: { create: vi.fn() } },
      upsertPricePoints: vi.fn(),
      getIndexerState: vi.fn(),
      setIndexerCursor: vi.fn(),
    },
    horizon: {
      forAssetPair: vi.fn(),
      call: vi.fn(),
    },
  }
})

vi.mock('../db', () => mocks.db)
vi.mock('../logger', async (importOriginal) => {
  const actual = (await importOriginal()) as any
  return { ...actual, createLogger: () => mocks.log }
})
vi.mock('../network/clients', () => ({
  getHorizonServer: () => ({
    trades: () => {
      const chain: any = {
        forAssetPair: (a: any, b: any) => {
          mocks.horizon.forAssetPair(a, b)
          return chain
        },
        cursor: () => chain,
        limit: () => chain,
        order: () => chain,
        call: () => mocks.horizon.call(),
      }
      return chain
    },
  }),
  getRpcServer: () => ({}),
  resetNetworkClients: () => {},
}))
// Where a backfill starts paging is covered in backfillPaging.test.ts; here the
// walk simply begins at '0'.
vi.mock('../backfill/ledgerCursor', () => ({
  DEFAULT_MAX_LEDGER_SEARCH_REQUESTS: 40,
  resolveStartCursor: async () => ({ cursor: '0', ledger: 1, elderLedger: 1, requests: 0 }),
}))

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { StrKey } from '@stellar/stellar-sdk'
import { deriveSdexPricePoints, fetchSdexTrades, ingestPair as ingestSdexPair } from '../ingest/venues/sdex'
import { snapshotPool, ingestPoolTrades } from '../ingest/venues/amm'
import { backfill } from '../backfill/backfillService'
import { isHorizonBaseAssetA, toStellarAsset } from '../utils/horizonAsset'
import type { WatchedPair } from '../types'

/** A valid issuer address generated from a seed byte — never hand-typed. */
const issuer = (seed: number) => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, seed))

const issuerA = issuer(1)
const issuerB = issuer(2)
const otherIssuer = issuer(3)
const issuedXlmIssuer = issuer(4)

// The pair at the heart of #656: one code, two issuers.
const pair: WatchedPair = {
  pairKey: `SAME:${issuerA}/SAME:${issuerB}`,
  assetA: { code: 'SAME', issuer: issuerA },
  assetB: { code: 'SAME', issuer: issuerB },
}

let seq = 0
/**
 * One economic trade — 100 assetA for 250 assetB, so the price in pair terms
 * (assetB per assetA) is 2.5 — spelled the way Horizon spells it with the
 * given side as the base asset.
 */
function trade(baseIssuer: string) {
  seq += 1
  const token = `${(50000n << 32n) + BigInt(seq)}-0`
  const baseIsA = baseIssuer === issuerA
  return {
    id: token,
    paging_token: token,
    ledger_close_time: '2026-10-15T01:00:00Z',
    base_asset_type: 'credit_alphanum4',
    base_asset_code: 'SAME',
    base_asset_issuer: baseIssuer,
    base_amount: baseIsA ? '100' : '250',
    counter_asset_type: 'credit_alphanum4',
    counter_asset_code: 'SAME',
    counter_asset_issuer: baseIsA ? issuerB : issuerA,
    counter_amount: baseIsA ? '250' : '100',
    // Horizon's price fraction is counter per base.
    price: baseIsA ? { n: '5', d: '2' } : { n: '2', d: '5' },
  }
}

function expectPairTerms(point: any) {
  expect(point.price).toBe(2.5)
  expect(point.baseVolume).toBe(100)
  expect(point.counterVolume).toBe(250)
}

function expectNeitherSideLogged() {
  const messages = mocks.log.warn.mock.calls.map((call: any[]) => String(call[1] ?? ''))
  expect(messages.some((m: string) => m.includes('matches neither side'))).toBe(true)
}

function horizonFetch(records: any[]) {
  return vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => ({ _embedded: { records } }),
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.db.upsertPricePoints.mockImplementation(async (points: any[]) => ({
    inserted: points,
    duplicate: [],
    quarantined: [],
  }))
  mocks.db.getIndexerState.mockResolvedValue({ cursor: '0', ledger: null })
  mocks.db.setIndexerCursor.mockResolvedValue(undefined)
  mocks.db.prisma.poolSnapshot.create.mockResolvedValue({})
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('asset identity helper (#656)', () => {
  it('tells native XLM from an issued asset called XLM', () => {
    const nativePair: WatchedPair = {
      pairKey: `XLM/XLM:${issuedXlmIssuer}`,
      assetA: { code: 'XLM', issuer: null },
      assetB: { code: 'XLM', issuer: issuedXlmIssuer },
    }
    expect(isHorizonBaseAssetA({ type: 'native', code: 'XLM', issuer: null }, nativePair)).toBe(true)
    expect(
      isHorizonBaseAssetA(
        { type: 'credit_alphanum4', code: 'XLM', issuer: issuedXlmIssuer },
        nativePair,
      ),
    ).toBe(false)
    expect(
      isHorizonBaseAssetA({ type: 'credit_alphanum4', code: 'XLM', issuer: otherIssuer }, nativePair),
    ).toBeNull()
  })

  it('only a no-issuer asset is native; issued XLM keeps its issuer', () => {
    const issued = toStellarAsset({ code: 'XLM', issuer: issuedXlmIssuer })
    expect(issued.isNative()).toBe(false)
    expect(issued.getCode()).toBe('XLM')
    expect(issued.getIssuer()).toBe(issuedXlmIssuer)

    const native = toStellarAsset({ code: 'XLM', issuer: null })
    expect(native.isNative()).toBe(true)
  })
})

describe('SDEX trade direction (#656)', () => {
  it('prices a same-code pair correctly whichever side Horizon calls the base', () => {
    const derived = deriveSdexPricePoints(
      {
        records: [trade(issuerA), trade(issuerB)],
        cursor: '0',
        stateId: 'sdex:testnet:test',
        lastLedger: null,
      },
      pair,
    )
    expect(derived).not.toBeNull()
    expect(derived!.points).toHaveLength(2)
    // Base-first and counter-first spellings of the same trade must land on
    // the same price and the same pair-terms volumes.
    expectPairTerms(derived!.points[0])
    expectPairTerms(derived!.points[1])
  })

  it('skips and logs a trade whose base matches neither side, keeping the rest', () => {
    const derived = deriveSdexPricePoints(
      {
        records: [trade(otherIssuer), trade(issuerB)],
        cursor: '0',
        stateId: 'sdex:testnet:test',
        lastLedger: null,
      },
      pair,
    )
    expect(derived!.points).toHaveLength(1)
    expectPairTerms(derived!.points[0])
    expectNeitherSideLogged()
  })

  it('advances the cursor past a page whose trades were all skipped', async () => {
    const record = trade(otherIssuer)
    mocks.horizon.call.mockResolvedValue({ records: [record] })

    await ingestSdexPair(pair, 'testnet')

    expect(mocks.db.upsertPricePoints).toHaveBeenCalledWith([], 'testnet')
    expect(mocks.db.setIndexerCursor).toHaveBeenCalledWith(
      `sdex:testnet:${pair.pairKey}`,
      record.paging_token,
      'testnet',
      50000,
    )
    expectNeitherSideLogged()
  })

  it('queries Horizon for issued XLM, not native XLM', async () => {
    mocks.horizon.call.mockResolvedValue({ records: [] })
    const issuedPair: WatchedPair = {
      pairKey: `XLM:${issuedXlmIssuer}/SAME:${issuerA}`,
      assetA: { code: 'XLM', issuer: issuedXlmIssuer },
      assetB: { code: 'SAME', issuer: issuerA },
    }

    await fetchSdexTrades(issuedPair, 'testnet')

    const [assetA] = mocks.horizon.forAssetPair.mock.calls[0]
    expect(assetA.isNative()).toBe(false)
    expect(assetA.getIssuer()).toBe(issuedXlmIssuer)
  })
})

describe('AMM trade direction (#656)', () => {
  it('prices pool trades correctly whichever side Horizon calls the base', async () => {
    vi.stubGlobal('fetch', horizonFetch([trade(issuerA), trade(issuerB)]))

    await ingestPoolTrades({ id: 'pool-1' }, pair, 'testnet')

    const points = mocks.db.upsertPricePoints.mock.calls[0][0]
    expect(points).toHaveLength(2)
    expectPairTerms(points[0])
    expectPairTerms(points[1])
  })

  it('skips and logs a pool trade whose base matches neither side, advancing the cursor', async () => {
    const record = trade(otherIssuer)
    vi.stubGlobal('fetch', horizonFetch([record]))

    await ingestPoolTrades({ id: 'pool-1' }, pair, 'testnet')

    expect(mocks.db.upsertPricePoints).toHaveBeenCalledWith([], 'testnet')
    expect(mocks.db.setIndexerCursor).toHaveBeenCalledWith(
      'amm:testnet:pool-1',
      record.paging_token,
      'testnet',
      50000,
    )
    expectNeitherSideLogged()
  })

  it('reads pool reserves correctly in either order', async () => {
    const reserveA = { asset: `SAME:${issuerA}`, amount: '100' }
    const reserveB = { asset: `SAME:${issuerB}`, amount: '250' }

    await snapshotPool(
      { id: 'pool-1', reserves: [reserveA, reserveB], total_shares: '10', last_modified_ledger: 7 },
      pair,
      'testnet',
    )
    await snapshotPool(
      { id: 'pool-1', reserves: [reserveB, reserveA], total_shares: '10', last_modified_ledger: 8 },
      pair,
      'testnet',
    )

    const snapshots = mocks.db.prisma.poolSnapshot.create.mock.calls.map(
      (call: any[]) => call[0].data,
    )
    expect(snapshots).toHaveLength(2)
    for (const snapshot of snapshots) {
      expect(snapshot.reserveA).toBe(100)
      expect(snapshot.reserveB).toBe(250)
      expect(snapshot.spotPrice).toBe(2.5)
    }
  })

  it('skips and logs a pool whose first reserve matches neither side', async () => {
    await snapshotPool(
      {
        id: 'pool-foreign',
        reserves: [
          { asset: `SAME:${otherIssuer}`, amount: '100' },
          { asset: `SAME:${issuerB}`, amount: '250' },
        ],
        total_shares: '10',
        last_modified_ledger: 7,
      },
      pair,
      'testnet',
    )

    expect(mocks.db.prisma.poolSnapshot.create).not.toHaveBeenCalled()
    expect(mocks.db.upsertPricePoints).not.toHaveBeenCalled()
    expectNeitherSideLogged()
  })
})

describe('backfill trade direction (#656)', () => {
  it('backfills AMM trades in pair terms and skips a neither-side base', async () => {
    const records = [trade(issuerA), trade(issuerB), trade(otherIssuer)]
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).includes('/trades')) {
          const firstPage = String(url).includes('cursor=0')
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => ({ _embedded: { records: firstPage ? records : [] } }),
          }
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({ _embedded: { records: [{ id: 'pool-1' }] } }),
        }
      }),
    )

    const result = await backfill({
      source: 'AMM',
      pair: `SAME:${issuerA}/SAME:${issuerB}`,
      start: new Date('2026-10-15T00:00:00Z'),
      end: new Date('2026-10-15T02:00:00Z'),
      network: 'testnet',
    })

    expect(result.pointsIngested).toBe(2)
    const points = mocks.db.upsertPricePoints.mock.calls[0][0]
    expect(points).toHaveLength(2)
    expectPairTerms(points[0])
    expectPairTerms(points[1])
    expectNeitherSideLogged()
  })

  it('queries Horizon for issued XLM, not native XLM, when backfilling SDEX', async () => {
    mocks.horizon.call.mockResolvedValue({ records: [] })

    await backfill({
      source: 'SDEX',
      pair: `XLM:${issuedXlmIssuer}/SAME:${issuerA}`,
      start: new Date('2026-10-15T00:00:00Z'),
      end: new Date('2026-10-15T02:00:00Z'),
      network: 'testnet',
    })

    const [assetA] = mocks.horizon.forAssetPair.mock.calls[0]
    expect(assetA.isNative()).toBe(false)
    expect(assetA.getIssuer()).toBe(issuedXlmIssuer)
  })
})
