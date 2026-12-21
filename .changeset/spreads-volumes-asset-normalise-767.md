---
'lens': patch
---

`GET /spreads/:asset` and `GET /volumes/:asset` (and the GraphQL `spreads`/`volumes` queries that share their computation) now normalise the asset code before querying: it is trimmed, upper-cased, and `native` maps to `XLM`, so `xlm`, `native` and `XLM` all answer for the stored uppercase code instead of returning an empty 200, and the response `asset` field echoes the normalised code. A `CODE:ISSUER` asset — which these routes, aggregating by bare code across every issuer, cannot honour — is refused with a 400 (GraphQL `INVALID_INPUT`, field `asset`) naming the bare code the route takes, as is an asset that is empty after trimming (#767).
