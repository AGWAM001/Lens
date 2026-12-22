---
'lens': patch
---

Fix the rate-limit exemption for the probe routes (`/status`, `/live`,
`/ready`) so it matches the routed path instead of the raw URL (#662). A
network-aware poller sending `/status?network=mainnet` — or the `/v1/...`
form — missed the allow-list because the query string was compared verbatim,
and was answered 429 once the per-IP limit was spent. Probes are now exempt
with or without a query string, bare or `/v1`-prefixed; every other route is
rate limited exactly as before.
