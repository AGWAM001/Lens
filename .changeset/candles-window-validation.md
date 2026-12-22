---
'lens': patch
---

Reject invalid candle windows (#666). `GET /candles` now returns 400 when `from` is after `to`, and rejects a window that would produce more buckets than `MAX_HISTORY_POINTS` for the chosen interval, mirroring the existing `/prices/history` guard. The route also imports `INTERVAL_SECONDS` from `src/candleIntervals.ts` instead of maintaining a local copy.
