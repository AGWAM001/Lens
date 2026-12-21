import { trades_ingested_total, last_trade_timestamp, markIngestSuccess } from '../../metrics'
import { config, activeNetwork, type NetworkName } from '../../config'
import { getHorizonServer } from '../../network/clients'
import { upsertPricePoints, getIndexerState, setIndexerCursor } from '../../db'
import { resolvePageLedgers } from '../toid'
import { publishPriceUpdate } from '../../events'
import { createLogger } from '../../logger'
import type { WatchedPair } from '../../types'
import {
  horizonAssetLabel,
  horizonTradeBaseAsset,
  isHorizonBaseAssetA,
  toStellarAsset,
} from '../../utils/horizonAsset'
import type { VenueAdapter, VenuePricePoint } from './types'
import {
  getLastPrice,
  resetLastPrice,
  setLastPrice,
  startVenueAdapter,
} from './runner'

const log = createLogger('ingester:sdex')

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

export async function fetchSdexTrades(
  pair: WatchedPair,
  network: NetworkName = activeNetwork,
  signal?: AbortSignal
): Promise<SdexRawTrades | null> {
  const stateId = `sdex:${network}:${pair.pairKey}`
  const state = await getIndexerState(stateId, network)
  const cursor = state.cursor ?? '0'

  try {
    // Cycle-deadline checkpoint (#351): an already-abandoned cycle must not
    // start a fresh round trip. The SDK call below cannot take our signal
    // mid-flight, but it is one bounded HTTP request — we only ever refuse to
    // *begin* one on behalf of an abandoned cycle.
    if (signal?.aborted) return null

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
    if (!records.length) return null

    return {
      records,
      cursor,
      stateId,
      lastLedger: state.ledger,
    }
  } catch (err) {
    log.error({ pair: pair.pairKey, err }, 'error fetching trades')
    return null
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
  const raw = await fetchSdexTrades(pair, network, signal)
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
  name: 'SDEX',
  kind: 'orderbook',
  source: 'SDEX',
  onChain: true,
  sourceTimeCapability: { status: 'provided', semantic: 'ledger_close' },
  classification: 'primary',
  type: 'Order Book',
  description: "Stellar's Classic Order Book (SDEX)",

  isEnabled(_network: NetworkName): boolean {
    return true
  },

  getPollIntervalMs(_network: NetworkName): number {
    return config.indexer.pollIntervalMs
  },

  async discover(pair: WatchedPair, _network: NetworkName): Promise<WatchedPair[]> {
    return [pair]
  },

  async read(target: WatchedPair, _pair: WatchedPair, network: NetworkName): Promise<SdexRawTrades | null> {
    return fetchSdexTrades(target, network)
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
