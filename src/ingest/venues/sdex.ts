import { trades_ingested_total, last_trade_timestamp, markIngestSuccess } from '../../metrics'
import { config, activeNetwork, getNetworkConfig, type NetworkName } from '../../config'
import { fetchOk, fetchFailed, type FetchResult } from '../fetchResult'
import { recordSourceFailure, clearSourceFailure } from '../sourceFailures'
import { HorizonRateLimitError, isHorizonRateLimitError } from './horizon'
import { getHorizonServer } from '../../network/clients'
import { upsertPricePoints, getIndexerState, setIndexerCursor } from '../../db'
import { calculateStartingCursor, resolvePageLedgers } from '../toid'
import { publishPriceUpdate } from '../../events'
import { createLogger } from '../../logger'
import { recordVenueReadSuccess, recordVenueWrite, recordVenueFailure } from '../../venueHeartbeat'
import type { WatchedPair } from '../../types'
import {
  horizonAssetLabel,
  horizonTradeBaseAsset,
  isHorizonBaseAssetA,
  toStellarAsset,
} from '../../utils/horizonAsset'
import type { VenueAdapter, VenuePricePoint } from './types'
import { sdexVenueDescription } from './descriptions'
import {
  getLastPrice,
  resetLastPrice,
  setLastPrice,
  startVenueAdapter,
} from './runner'

const log = createLogger('ingester:sdex')

/** `price_points.source` for SDEX, and its key in the source-failure record. */
export const SDEX_SOURCE = 'SDEX'

export function _resetLastPrice(): void {
  resetLastPrice('SDEX')
}

export function _getLastPrice(network: NetworkName, pairKey: string): number | undefined {
  return getLastPrice('SDEX', network, pairKey)
}

export interface SdexRawTrades {
  records: any[]
  cursor: string
  stateId: string
  lastLedger: number | null
}

/**
 * Fetch one page of SDEX trades for a pair (#635).
 *
 * `{ ok: true, data: null }` means Horizon answered with zero trades — a real
 * "nothing here". `{ ok: false }` means it did not answer (or the cycle was
 * abandoned before the request went out) and must never be read as an empty
 * page: the caller records the source failure and the cursor stays put.
 *
 * A 429 is thrown as `HorizonRateLimitError`, not returned as a failure: the
 * SDK call does not go through `fetchHorizonJson`, so nothing retries it, and
 * raising it is what lets the runner count a `rate_limit` error and back the
 * whole cycle off (#348) instead of retrying at full speed every poll.
 */
export async function fetchSdexTrades(
  pair: WatchedPair,
  network: NetworkName = activeNetwork,
  signal?: AbortSignal
): Promise<FetchResult<SdexRawTrades | null>> {
  const stateId = `sdex:${network}:${pair.pairKey}`
  const state = await getIndexerState(stateId, network)
  let cursor = state.cursor
  let initialLedger: number | null = state.ledger

  if (!cursor) {
    if (config.indexer.initialLookbackHours > 0) {
      try {
        const latestLedgers = await getHorizonServer(network).ledgers().order('desc').limit(1).call()
        const curLedger = latestLedgers.records[0]?.sequence ?? null
        cursor = calculateStartingCursor(config.indexer.initialLookbackHours, curLedger)
      } catch (err) {
        log.warn({ pair: pair.pairKey, network, err }, 'failed to fetch latest ledger for lookback, falling back to now')
        cursor = 'now'
      }
    } else {
      cursor = 'now'
    }

    if (cursor === 'now') {
      try {
        const latestTrade = await getHorizonServer(network).trades().order('desc').limit(1).call()
        if (latestTrade.records.length > 0 && latestTrade.records[0]?.paging_token) {
          cursor = latestTrade.records[0].paging_token
        }
      } catch (err) {
        log.warn({ pair: pair.pairKey, network, err }, 'failed to resolve "now" trade paging_token, using "now"')
      }
    }

    if (cursor !== 'now') {
      await setIndexerCursor(stateId, cursor, network, initialLedger ?? undefined)
      log.info({ pair: pair.pairKey, network, cursor, lookbackHours: config.indexer.initialLookbackHours }, 'fresh SDEX ingester started')
    }
  }

  try {
    // Cycle-deadline checkpoint (#351): an already-abandoned cycle must not
    // start a fresh round trip. The SDK call below cannot take our signal
    // mid-flight, but it is one bounded HTTP request — we only ever refuse to
    // *begin* one on behalf of an abandoned cycle.
    if (signal?.aborted) {
      return fetchFailed(new Error('cycle aborted before the Horizon trades request was sent'))
    }

    const assetA = toStellarAsset(pair.assetA)
    const assetB = toStellarAsset(pair.assetB)

    const trades = await getHorizonServer(network)
      .trades()
      .forAssetPair(assetA, assetB)
      .cursor(cursor)
      .limit(config.indexer.sdexPageSize)
      .order('asc')
      .call()

    const records = trades.records
    if (!records.length) return fetchOk(null)

    return fetchOk({
      records,
      cursor,
      stateId,
      lastLedger: state.ledger,
    })
  } catch (err) {
    if (isHorizonRateLimitError(err)) {
      throw new HorizonRateLimitError(
        `${getNetworkConfig(network).horizon.url}/trades`,
        'Horizon rate limit (429) on the SDEX trades request',
      )
    }
    log.error({ pair: pair.pairKey, err }, 'error fetching trades')
    return fetchFailed(err)
  }
}

export interface DeriveSdexOptions {
  observedAtSource?: 'now' | 'ledger_close'
}

export function deriveSdexPricePoints(
  raw: SdexRawTrades,
  pair: WatchedPair,
  options: DeriveSdexOptions = {}
): { points: VenuePricePoint[]; finalLedger: number; lastPagingToken: string } | null {
  const { records, stateId, lastLedger } = raw

  // Horizon returns no `ledger` on a trade; it lives in the TOID prefix.
  const ledgers = resolvePageLedgers(
    records.map((t: any) => t.paging_token ?? t.id),
    lastLedger,
  )
  if (ledgers === null) {
    log.error(
      { pair: pair.pairKey, trades: records.length },
      'no ledger derivable from trades; skipping batch'
    )
    return null
  }

  const points: VenuePricePoint[] = []
  records.forEach((t: any, i: number) => {
    // Direction is decided by the base asset's full identity (type, code and
    // issuer), never by its code alone (#656): the two sides of a pair can
    // share a code under different issuers. A base asset matching neither
    // side is skipped and logged — guessing would store an inverted price.
    const baseAsset = horizonTradeBaseAsset(t)
    const isForward = isHorizonBaseAssetA(baseAsset, pair)
    if (isForward === null) {
      log.warn(
        { pair: pair.pairKey, eventId: t.id, baseAsset: horizonAssetLabel(baseAsset) },
        'skipping SDEX trade whose base asset matches neither side of the pair'
      )
      return
    }

    const price = isForward
      ? parseFloat(t.price.n) / parseFloat(t.price.d)
      : parseFloat(t.price.d) / parseFloat(t.price.n)

    const sourceTime = new Date(t.ledger_close_time)
    const observedAt = options.observedAtSource === 'ledger_close' ? sourceTime : new Date()

    points.push({
      assetA: pair.assetA.code,
      assetB: pair.assetB.code,
      pairKey: pair.pairKey,
      source: 'SDEX',
      price,
      // Volumes are stated in pair terms: baseVolume is the assetA amount
      // (the VWAP weight for a price quoted as assetB per assetA), whichever
      // side Horizon happened to call the base.
      baseVolume: parseFloat(isForward ? t.base_amount : t.counter_amount),
      counterVolume: parseFloat(isForward ? t.counter_amount : t.base_amount),
      ledger: ledgers[i],
      observedAt,
      sourceTime,
      timestamp: observedAt,
      eventId: t.id,
    })
  })

  const lastRecord = records[records.length - 1]
  return {
    points,
    finalLedger: ledgers[ledgers.length - 1],
    lastPagingToken: lastRecord.paging_token,
  }
}

export async function writeSdexPricePoints(
  derived: { points: VenuePricePoint[]; finalLedger: number; lastPagingToken: string },
  pair: WatchedPair,
  network: NetworkName = activeNetwork
): Promise<void> {
  const { points, finalLedger, lastPagingToken } = derived

  const stateId = `sdex:${network}:${pair.pairKey}`
  const { inserted } = await upsertPricePoints(points, network)

  // The page was fetched successfully even when every row was a replay. That
  // is liveness, not new data: only `inserted` rows move counters or events.
  markIngestSuccess('SDEX', network)

  await setIndexerCursor(stateId, lastPagingToken, network, finalLedger)
  if (inserted.length === 0) return
  recordVenueWrite(SDEX_SOURCE, network)

  const latest = inserted[inserted.length - 1]
  const trackerKey = pair.pairKey
  const { currentPrice } = setLastPrice('SDEX', network, trackerKey, latest.price)

  trades_ingested_total.inc({ pair: pair.pairKey, network }, inserted.length)
  last_trade_timestamp.set(
    { pair: pair.pairKey, network },
    Math.floor(
      (latest.sourceTime ?? latest.observedAt ?? latest.timestamp ?? new Date()).getTime() / 1000
    )
  )
  log.info({ pair: pair.pairKey, trades: inserted.length }, 'ingested trades')

  publishPriceUpdate({
    pair: pair.pairKey,
    price: currentPrice,
    ts: (latest.sourceTime ?? latest.observedAt ?? latest.timestamp ?? new Date()).toISOString(),
    network,
  })

}

export async function ingestPair(pair: WatchedPair, network: NetworkName = activeNetwork, signal?: AbortSignal): Promise<void> {
  // An abandoned cycle (#351) never asked Horizon anything, so it is neither a
  // failure nor a success and leaves the recorded state alone.
  if (signal?.aborted) return

  let fetched: FetchResult<SdexRawTrades | null>
  try {
    fetched = await fetchSdexTrades(pair, network, signal)
  } catch (err) {
    // The rate-limit path (#635) still throws to back the cycle off, but SDEX
    // did fail for this pair and the aggregate has to know (#329).
    recordSourceFailure(SDEX_SOURCE, network, pair.pairKey, err)
    recordVenueFailure(SDEX_SOURCE, network)
    throw err
  }
  if (!fetched.ok) {
    // Horizon did not answer: record it and stop. The cursor does not move,
    // so the same page is retried next cycle instead of being skipped as
    // though it had been read and found empty.
    recordSourceFailure(SDEX_SOURCE, network, pair.pairKey, fetched.error)
    // A cycle abandoned on its own deadline (#351) is our timeout, not a poll
    // the venue failed; lastSuccess keeps ageing, so a hang still shows (#219).
    if (!signal?.aborted) recordVenueFailure(SDEX_SOURCE, network)
    return
  }
  // Horizon answered — even with zero trades — so any earlier failure is over.
  clearSourceFailure(SDEX_SOURCE, network, pair.pairKey)
  // Read, not write: a page with no new trades is a quiet venue, not a dead one (#219).
  recordVenueReadSuccess(SDEX_SOURCE, network)

  const raw = fetched.data
  if (!raw) return

  const derived = deriveSdexPricePoints(raw, pair)
  if (!derived) return
  // A page whose records were all skipped (#656) still goes through the
  // write below, so the cursor advances past it instead of re-reading the
  // same unusable page on every cycle.

  // Cycle-deadline checkpoint (#351), placed before the write SEQUENCE as a
  // whole: `writeSdexPricePoints` commits the page upsert and the cursor
  // advance together, so a cycle abandoned here skips both — never one
  // without the other. Skipping merely re-reads the same page next cycle;
  // `upsertPricePoints` uses `ON CONFLICT DO NOTHING`, so the replay is idempotent.
  if (signal?.aborted) return

  await writeSdexPricePoints(derived, pair, network)
}

export const sdexAdapter: VenueAdapter<WatchedPair, SdexRawTrades> = {
  name: sdexVenueDescription.name,
  kind: sdexVenueDescription.kind,
  source: sdexVenueDescription.source,
  onChain: true,
  sourceTimeCapability: { status: 'provided', semantic: 'ledger_close' },
  classification: 'primary',
  type: 'Order Book',
  description: "Stellar's Classic Order Book (SDEX)",

  isEnabled: sdexVenueDescription.isEnabled,

  getPollIntervalMs(_network: NetworkName): number {
    return config.indexer.pollIntervalMs
  },

  async discover(pair: WatchedPair, _network: NetworkName): Promise<WatchedPair[]> {
    return [pair]
  },

  async read(target: WatchedPair, _pair: WatchedPair, network: NetworkName): Promise<SdexRawTrades | null> {
    // Keep the adapter contract (`null` = Horizon answered, no trades); a
    // failed fetch throws instead of masquerading as an empty page (#635).
    const fetched = await fetchSdexTrades(target, network)
    if (!fetched.ok) throw fetched.error
    return fetched.data
  },

  derive(raw: SdexRawTrades, _target: WatchedPair, pair: WatchedPair, _network: NetworkName): VenuePricePoint[] {
    const derived = deriveSdexPricePoints(raw, pair)
    return derived ? derived.points : []
  },

  async write(_points: VenuePricePoint[], _target: WatchedPair, pair: WatchedPair, network: NetworkName): Promise<void> {
    await ingestPair(pair, network)
  },

  async ingestPair(pair: WatchedPair, network: NetworkName, signal?: AbortSignal): Promise<void> {
    await ingestPair(pair, network, signal)
  },

  _resetLastPrice,
  _getLastPrice,
}

export async function startSDEXIngester(network: NetworkName = activeNetwork): Promise<void> {
  await startVenueAdapter(sdexAdapter, network)
}
