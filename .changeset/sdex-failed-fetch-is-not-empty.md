---
'lens': patch
---

A failed SDEX fetch is no longer treated as "no trades" (#635). `fetchSdexTrades` returns the same `{ ok: true, data } | { ok: false, error }` result shape as the other venue fetchers: Horizon answering with zero trades is an empty success, Horizon not answering is a failure. `ingestPair` records an `SDEX` source failure for the pair on a failed fetch (visible on `/status`, excluded from the aggregate) and clears it on the next successful fetch, zero trades included; the indexer cursor does not move on a failure, so the page is retried instead of skipped. A Horizon 429 from the SDK call — which does not go through `fetchHorizonJson` and so was never retried or backed off — is detected from the SDK error shape and rethrown as a rate-limit error, so the runner counts a `rate_limit` ingest error and backs the cycle off instead of retrying at full speed every poll interval.
