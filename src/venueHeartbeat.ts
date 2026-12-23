/**
 * Per-venue heartbeat registry (#219).
 *
 * Tracks the last successful read, the last new row and the number of failed
 * polls in a row for every (venue, network) pair. A venue that is down and a
 * venue with no news both stop producing rows; this is what tells them apart.
 *
 * It reports, it does not price. What leaves a price is decided per pair by
 * `ingest/sourceFailures.ts`, which the aggregate reads: one failed read is
 * enough there, without waiting for a bound to pass.
 *
 * `venue` is always the value written to `price_points.source`.
 */

import type { NetworkName } from './config'
import { describeVenues } from './ingest/venues/descriptions'
import {
  venue_last_success_timestamp,
  venue_last_write_timestamp,
  venue_consecutive_failures,
} from './metrics'

/** Default staleness bound: 5 minutes without a successful read. */
export const DEFAULT_STALENESS_MS = 5 * 60 * 1000

export interface VenueHeartbeat {
  /** ISO timestamp of the last successful upstream read, with or without news. */
  lastSuccess: string | null
  /** ISO timestamp of the last time a new row was stored in price_points. */
  lastWrite: string | null
  /** How many polls in a row failed (reset to 0 by a successful read). */
  consecutiveFailures: number
}

export interface VenueHeartbeatReport extends VenueHeartbeat {
  venue: string
  network: NetworkName
  /** The venue is stale once its last successful read is older than this. */
  stalenessThresholdMs: number
  stale: boolean
}

/**
 * In-process registry, keyed by `${venue}:${network}`.
 *
 * Heartbeats are intentionally not persisted: they say what this process has
 * read itself. After a start a venue has none until its first poll cycle ends,
 * and `/status` shows that as `lastSuccess: null`.
 */
const registry = new Map<string, VenueHeartbeat>()

/** Bounds that differ from the default, under the same key. */
const thresholds = new Map<string, number>()

function key(venue: string, network: NetworkName): string {
  return `${venue}:${network}`
}

function update(venue: string, network: NetworkName, change: Partial<VenueHeartbeat>): VenueHeartbeat {
  const next = { ...getHeartbeat(venue, network), ...change }
  registry.set(key(venue, network), next)
  return next
}

/**
 * Return a copy of the current heartbeat for a venue, or a zero-state if it
 * has never been polled.
 */
export function getHeartbeat(venue: string, network: NetworkName): VenueHeartbeat {
  return { lastSuccess: null, lastWrite: null, consecutiveFailures: 0, ...registry.get(key(venue, network)) }
}

/**
 * The heartbeats of one network, for `/status`: every enabled venue, polled yet
 * or not, plus any other venue that has reported.
 */
export function listVenueHeartbeats(network: NetworkName): VenueHeartbeatReport[] {
  const venues = new Set(describeVenues(network).filter((v) => v.enabled).map((v) => v.source))
  for (const k of registry.keys()) {
    const [venue, hbNetwork] = k.split(':')
    if (hbNetwork === network) venues.add(venue)
  }
  return [...venues].map((venue) => ({
    venue,
    network,
    ...getHeartbeat(venue, network),
    stalenessThresholdMs: getVenueStalenessThreshold(venue, network),
    stale: isVenueStale(venue, network),
  }))
}

/** Set the staleness bound of one venue; the runner derives it from the poll interval. */
export function setVenueStalenessThreshold(venue: string, network: NetworkName, ms: number): void {
  thresholds.set(key(venue, network), ms)
}

export function getVenueStalenessThreshold(venue: string, network: NetworkName): number {
  return thresholds.get(key(venue, network)) ?? DEFAULT_STALENESS_MS
}

/**
 * Record a successful upstream read.
 *
 * A poll that reaches the upstream and gets a well-formed answer is a success
 * even when there is nothing new to write: an unchanged pool stores no row.
 * `lastWrite` is left where it was.
 */
export function recordVenueReadSuccess(venue: string, network: NetworkName): void {
  update(venue, network, { lastSuccess: new Date().toISOString(), consecutiveFailures: 0 })
  venue_last_success_timestamp.set({ venue, network }, Date.now() / 1000)
  venue_consecutive_failures.set({ venue, network }, 0)
}

/** Record that at least one new price_points row was stored. */
export function recordVenueWrite(venue: string, network: NetworkName): void {
  update(venue, network, { lastWrite: new Date().toISOString() })
  venue_last_write_timestamp.set({ venue, network }, Date.now() / 1000)
}

/** Record a successful read that also stored new rows. */
export function recordVenueSuccess(venue: string, network: NetworkName): void {
  recordVenueReadSuccess(venue, network)
  recordVenueWrite(venue, network)
}

/**
 * Record a failed poll. `lastSuccess` and `lastWrite` stay as they were, so a
 * reader sees how long ago the last good data arrived.
 */
export function recordVenueFailure(venue: string, network: NetworkName): void {
  const { consecutiveFailures } = update(venue, network, {
    consecutiveFailures: getHeartbeat(venue, network).consecutiveFailures + 1,
  })
  venue_consecutive_failures.set({ venue, network }, consecutiveFailures)
}

/**
 * Record a poll cycle that Lens gave up on. It counts no failure, but a venue
 * that was never read is then no longer "not polled yet": it is stale.
 */
export function recordVenueAbandoned(venue: string, network: NetworkName): void {
  update(venue, network, {})
}

/**
 * True when the venue's last successful READ is older than its bound.
 *
 * Not the last write: an unchanged pool writes no row, so by that measure a
 * healthy venue with a quiet market would look dead. A venue that has only
 * ever failed or hung is stale; one that has not been polled yet is not.
 */
export function isVenueStale(venue: string, network: NetworkName): boolean {
  const hb = registry.get(key(venue, network))
  if (!hb) return false
  if (hb.lastSuccess === null) return true
  return Date.now() - new Date(hb.lastSuccess).getTime() > getVenueStalenessThreshold(venue, network)
}

/**
 * Clear all heartbeat state.  Used in tests to reset between cases.
 */
export function _resetHeartbeats(): void {
  registry.clear()
  thresholds.clear()
}
