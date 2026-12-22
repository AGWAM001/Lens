import { pgPool } from '../db'
import { activeNetwork, type NetworkName } from '../config'
import { getActivePairs } from '../pairsRegistry'
import { price_snapshots_total } from '../metrics'
import { createLogger } from '../logger'
import { runCycleWithDeadline } from '../ingest/cycleDeadline'

const log = createLogger('ingester:snapshot')

/**
 * Floors a Date down to the start of its minute (seconds/millis zeroed).
 * The snapshot `ts` is always minute-aligned so the (pair, ts) primary key
 * makes the append idempotent — a duplicate run within the same minute (e.g.
 * after a restart) collides on the PK and is skipped rather than double-counted.
 */
export function floorToMinute(date: Date): Date {
  const d = new Date(date)
  d.setSeconds(0, 0)
  return d
}

/**
 * Appends one price_snapshots row per active pair for the minute that just
 * closed.
 *
 * `ts` is the END of that minute: floorToMinute(now), so a run at
 * 00:01:00.050 stores ts=00:01:00 with the volume traded in the half-open
 * window [ts - 1 minute, ts) = [00:00:00, 00:01:00). A trade exactly on a
 * minute boundary belongs to the window starting at that boundary, so it is
 * counted in exactly one snapshot. The label is deliberately not shifted to
 * the window start: ts stays the snapshot instant the (network, pair, ts)
 * primary key and the latest-price series have always used, so a re-run
 * within the same minute still collides on the PK and inserts nothing, and
 * deploying this fix cannot collide with the previous minute's row. Readers
 * (src/api/history.ts) bucket by ts, so a 1m history point at ts carries the
 * volume of the minute ending at ts.
 *
 * For each pair we take the most recent price seen in price_points (unchanged
 * by the volume-window fix) and that window's total base_volume. Pairs with
 * no price history yet are skipped (we don't fabricate a price). Returns the
 * number of rows inserted.
 *
 * Snapshot rows are network-scoped (the `(network, pair, ts)` primary key), so
 * `network` selects both which `price_points` are read and which network the
 * inserted `price_snapshots` rows are tagged with.
 */
export async function appendSnapshots(
  now: Date = new Date(),
  network: NetworkName = activeNetwork,
): Promise<number> {
  const pairs = getActivePairs(network)
  if (pairs.length === 0) return 0

  const ts = floorToMinute(now)
  const pairKeys = pairs.map(p => p.pairKey)

  // One query for all pairs: latest price (most recent point) joined with the
  // volume traded in the [ts-1min, ts) window — the minute that just closed,
  // not the minute that just began at ts. LEFT JOIN so a pair with a known
  // price but no trades in that minute still snapshots with volume 0.
  // $2 is cast because Postgres reads an untyped `$2 - INTERVAL` as interval - interval.
  const result = await pgPool.query(
    `WITH latest AS (
       SELECT DISTINCT ON (pair_key) pair_key, price::numeric AS price
       FROM price_points
       WHERE pair_key = ANY($1) AND network = $3
       ORDER BY pair_key, COALESCE(observed_at, timestamp) DESC
     ),
     vol AS (
       SELECT pair_key, SUM(base_volume::numeric) AS volume
       FROM price_points
       WHERE pair_key = ANY($1) AND network = $3
         AND COALESCE(observed_at, timestamp) >= $2::timestamp - INTERVAL '1 minute'
         AND COALESCE(observed_at, timestamp) < $2
       GROUP BY pair_key
     )
     INSERT INTO price_snapshots (network, pair, ts, price, volume)
     SELECT $3, l.pair_key, $2, l.price, COALESCE(v.volume, 0)
     FROM latest l
     LEFT JOIN vol v ON v.pair_key = l.pair_key
     ON CONFLICT (network, pair, ts) DO NOTHING`,
    [pairKeys, ts, network]
  )

  const inserted = result.rowCount ?? 0
  if (inserted > 0) price_snapshots_total.inc({ network }, inserted)
  return inserted
}

function sleep(ms: number) {
  return new Promise(r => setTimeout(r, ms))
}

/**
 * Background loop: appends snapshots at the top of every minute. Aligns to the
 * wall-clock minute boundary so snapshot timestamps land on :00 seconds and the
 * volume window cleanly covers the minute that just elapsed.
 */
export async function startSnapshotIngester(network: NetworkName = activeNetwork): Promise<void> {
  log.info({ network, pairs: getActivePairs(network).length }, 'starting 1-minute snapshot ingester')

  while (true) {
    // Sleep until the next minute boundary.
    const msToNextMinute = 60_000 - (Date.now() % 60_000)
    await sleep(msToNextMinute)

    try {
      // Sleep to the minute boundary is not part of the cycle — the deadline
      // bounds the append itself, exactly like one venue-adapter round.
      //
      // On expiry (#351) the append is counted as abandoned and the loop
      // resumes. `appendSnapshots` is a single `INSERT … ON CONFLICT … DO
      // NOTHING`, so the worst an abandoned snapshot cycle can leave behind
      // is that fully-committed statement or nothing at all: there is no
      // sequence of writes for a checkpoint to land in the middle of.
      await runCycleWithDeadline({
        venue: 'Snapshot',
        network,
        cycle: async (signal) => {
          if (signal.aborted) return
          const n = await appendSnapshots(new Date(), network)
          if (n > 0) log.info({ network, snapshots: n }, 'appended snapshots')
        },
      })
    } catch (err) {
      log.error({ network, err }, 'error appending snapshots')
    }
  }
}
