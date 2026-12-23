# Changelog

## 0.3.0

### Minor Changes

- Add pagination and a revoked filter to `GET /admin/keys`. `limit` (default 50, max 100) and `offset` page the listing, `revoked=true|false` (default `false`) selects live or revoked keys, and the response adds `pagination` metadata with the total matching count. Invalid values return 400.
- 38ae880: Named admin credentials. `POST /admin/credentials` mints an `admin_…` credential (shown once, stored hashed) that is accepted anywhere `ADMIN_TOKEN` is, in `X-Admin-Token` or as a bearer token, so each API key records the admin who minted it (`created_by_admin_id`) and one admin can be revoked with `DELETE /admin/credentials/:id`. The shared `ADMIN_TOKEN` keeps working (attributed as `legacy-admin`) and remains the bootstrap secret for the first credential. Adds migration `20261028000000_add_admin_credentials`.
- ad9152e: Add a network-aware aggregated `/book/:assetA/:assetB` endpoint with live SDEX levels, synthetic AMM reserve steps, cumulative depth, and source provenance.
- Add a single enumerated set of stable, machine-readable error codes. Every JSON
  error response now carries a `code` beside its existing `error` string: `error`
  stays human-readable and may be reworded at any time, while `code` is a contract
  a client can branch on instead of matching on sentences.

  The codes are declared once in `src/errors.ts`, emitted through a shared
  `apiError` helper, and mirrored in `openapi.yaml`. A guard test fails the build
  if the spec and the enum drift apart, or if any route emits a code outside the
  set — so a typo cannot ship as a new code.

- Record when an API key was last used to authenticate (#500). `api_keys.last_used_at` is stamped on each successful authentication, throttled to one write per key per `KEY_LAST_USED_THROTTLE_SECONDS` (default 60) so authentication stays a read for busy keys, and surfaced on `GET /admin/keys` — null meaning the key has not authenticated since the column existed, which is what makes an abandoned key visible. A failed write never refuses a valid request, but is logged once per key rather than swallowed.
- Cache API-key lookups in-process so authentication is no longer a Postgres round-trip per request (#495). Positive and negative lookups are held for `API_KEY_CACHE_TTL` seconds (default 30), the cache is bounded at 10,000 entries so invalid keys cannot grow it without limit, hit/miss is exported as `api_key_cache_lookups_total`, and a key's own `expiresAt` is re-checked on every hit so the TTL can never outlive the key. Revoking or rotating a key drops its cached entry immediately on the instance handling the request; another instance picks it up within the TTL. Rotation now also carries the old key's scopes to the replacement.
- c8e96b3: Serve every public route under a `/v1` version segment, keeping the
  unversioned paths as deprecated aliases that answer identically.

  `src/api/versioning.ts` strips the segment in a Fastify `rewriteUrl` hook before
  the request is routed, so `/v1/price/XLM/USDC` and `/price/XLM/USDC` resolve to
  the same route definition — same handler, same auth, same x402 gating and rate
  limits — rather than being mounted twice and drifting. Existing callers are not
  broken: the unversioned form keeps working, and every response to it now carries
  `Deprecation: true` and a `Link: </v1/...>; rel="successor-version"` header
  pointing at the versioned path. The versioned response carries neither.

  `openapi.yaml` (and the generated `openapi.json`) now document the `/v1` paths;
  `tests/openapi.test.ts` asserts that every documented versioned path maps onto a
  registered route, that the unversioned alias exists for each, and that the two
  forms answer identically. Operator-only and non-HTTP routes (`/metrics`, `/ws`,
  `/admin/*`, `/graphiql*`) are excluded and remain unversioned.

  The warning contract and the alias-retirement window — at least two minor
  releases, no more than twelve months — are written down in
  [`docs/api-versioning.md`](docs/api-versioning.md).

- 36eb950: Automatic cataloging of resources from discovery extension upon settlement (#130)
- 81d8e59: Add seller-side Bazaar discovery helpers (`src/bazaar/declare.ts`): `param.*`
  constructors that make per-parameter descriptions a required positional
  argument, `declareHttpResource` / `declareMcpTool` builders that assemble the
  `extensions.bazaar` declaration and its JSON Schema, and
  `validateDeclaration` / `assertDeclaration` which run the catalog's own
  `validateListing` plus seller-side metadata-quality rules so malformed listings
  fail at development time rather than in production. Lens's own gated routes
  (`/price`, `/candles`, `/pools`, `/price/twap`, and the MCP price tool) are
  declared with them in `src/bazaar/lensListings.ts`.
- 4dc40a3: Ingest Blend lending pool state (#212). A dedicated ingester reads pool reserves over Soroban, derives utilisation and supply/borrow APR, and stores them in `lending_rates` — not `price_points`, because a lending rate is not a spot price. `GET /rates/:asset` serves them, a retention job prunes old rows, and the cycle is bounded by the same per-ingester deadline every other loop uses.
- a1c5637: Ship the first real centralized-exchange adapter in `src/ingest/cex/` (issue #215). The directory previously held only the `CexAdapter` interface and a mock, so every cross-venue comparison compared Stellar venues against nothing. `CoinbaseAdapter` implements `CexAdapter` in full — `fetchTicker` and `fetchOrderBook` against Coinbase Exchange's public market-data endpoints — and is built and registered through a new exchange-agnostic `createCexAdapter(name)` factory (`registerCexAdapterFactory` wires concrete exchanges in).

  It normalises pairs in both directions, mapping the Lens canonical form (`XLM/USD`) to the identifier the exchange actually uses (`XLM-USD`) and back, since a slash-form request 404s. Requests are throttled to Coinbase's published public limit (10 req/s per IP, burst up to 15) with a token bucket; a `429` honours `Retry-After` when present and otherwise backs off exponentially. Any outage, timeout, non-2xx, or malformed body degrades to a `null` return — the adapter never throws, so a dead exchange cannot take down the process or surface an error response. Prices carry a distinct `source` (`coinbase_cex`) and take the `network` from the caller rather than hard-coding it, so a CEX number is never mistaken for, or silently blended with, an on-chain one.

- 98c8dff: Serialise decimal quantities as exact strings across the API boundary via header/query/Accept negotiation to preserve 18-decimal precision without IEEE-754 floating-point loss.
- 4bcabb2: `API_KEY_DEFAULT_LIFETIME_DAYS` gives new API keys a default lifetime (#499). It applies to `POST /admin/keys` without `expiresAt`, to key rotation and to `npm run key:issue`. Unset, empty or `0` keeps the present behaviour: keys do not expire. A value that is not a whole number of days is an error.
- 0dfa3ba: DeFindex vault shares are now priced. A new `DeFindex` venue adapter
  (`src/ingest/venues/defindex.ts`) enumerates every vault from the protocol's
  on-chain factory registry, reads each vault's total managed assets and total
  share supply straight from the chain, and derives the share price as
  `totalAssets / totalShares` — never from a published figure that could be stale.
  A vault with zero shares yields no point rather than dividing by zero. Rows are
  written with `source = 'defindex_vault'` so a derived vault price is never
  silently blended with a traded one, and each row carries the network it was read
  from, so the ingester runs once per `ENABLED_NETWORKS` entry without merging
  mainnet and testnet series. The factory contract ids are taken whole from DeFindex's
  published `mainnet.contracts.json` / `testnet.contracts.json`.
- 33c6308: Add GET /discovery/search with relevance ranking and quality evaluation (#129)
- 2c9816e: Check the settings when the service starts (#338). Every environment variable is declared in `src/environment.ts`, the only file under `src/` that reads `process.env`; a value that cannot mean what it says is reported by name in a start-up warning, and a number that is not a number falls back to its default instead of becoming `NaN`. In production a missing `DATABASE_URL` now stops the start.
- 373f389: Add GET /price/:asset/fiat for local currency conversion and naira valuation (#290)
- 059ca5a: Add a `priceUpdated(pair: String!, network: String)` GraphQL subscription that streams live prices over the existing `/graphql` endpoint (graphql-transport-ws protocol). Every ingester (SDEX, Horizon AMM, Soroswap) publishes `{ pair, price, ts, network }` on each new price; subscribers receive only the pair they request. `network` is optional and narrows the stream to one chain — omitting it delivers every enabled network, which is only safe if the subscriber reads the `network` field on each message, since a dual-network deployment otherwise interleaves two chains' prices for the same pair.
- 1e7da6d: Add a `screener` GraphQL query (#367). REST and GraphQL now share one implementation in `src/services/screener.ts`, so filters, sorting, the keyset cursor and the `[1, 100]` limit clamp cannot drift between the two surfaces. `sortBy` and `order` are allow-listed at the SQL boundary, and every CTE is scoped to a single network.
- 03f60b7: Add `depth`, `impact` and `book` GraphQL queries, closing the gap where a GraphQL client could see `getBestRoute`'s single execution price but not depth, price impact or the order book (#683). All three call the same implementation as their REST routes — `getDepth`, `getImpact` and the newly extracted `computeBook` — so the figures cannot drift, and `src/__tests__/book.test.ts` still passes unchanged. An unpriceable pair resolves as `status: "unavailable"` with a reason and the excluded pools, never as zeroed numbers, and the queries reuse the REST error codes (`INVALID_INPUT`, `PAIR_NOT_FOUND`). Pairs resolve with REST's issuer-aware rule (now shared via `src/api/pairLookup.ts`), each field declares its `read:prices` scope in `FIELD_SCOPES`, and the per-request depth validation gains a bound of five costly trade-cost selections so aliases cannot multiply the cost of one document. `schema.graphql` and `docs/graphql.md` are regenerated and updated.
- e37c85e: **Breaking:** range endpoints now use half-open intervals — `[from, to)`, not
  `[from, to]`. `from` is inclusive, `to` is exclusive.

  `GET /candles/:assetA/:assetB` and `GET /prices/history` previously returned
  samples with `timestamp` in `from..to` inclusive at both ends. A caller paging
  back-to-back windows (`[T0, T1]`, then `[T1, T2]`) got every sample landing
  exactly on `T1` **twice** — once in each response — so the two windows
  together double-counted the boundary and inflated any total, average or VWAP
  computed over them.

  `to` is now exclusive. Adjacent windows `[T0, T1)` and `[T1, T2)` share no
  boundary, and a sample landing exactly on `T1` appears in exactly one of the
  two responses.

  Callers that relied on the inclusive end must widen their `to` by one tick
  (the smallest interval they query) to keep the same rows — e.g. `[T0, T1]` is
  now `[T0, T1 + 1s)` at `interval=1m`.

  Every `price_points` query now also carries the `network` predicate, so the
  `(network, pair_key, timestamp)` index is usable and a pair's price is never a
  blend of two chains. `GET /candles/:assetA/:assetB` and `GET /basket` were
  reading both networks; `GET /benchmark/:asset` was computing its deviation
  figures from both. They now default to the active network and honour
  `?network=` / `x-network`.

- 39f565f: Add `/live` and `/ready`, so a platform can tell "kill this one" apart from
  "stop sending traffic here".

  `/status` answered neither question. It reads `indexer_state`, so it fails when
  Postgres is unreachable — useless as a liveness signal — and it says nothing
  about whether the process has finished booting. `app.listen()` runs part-way
  through `main()`, before the ingesters, the retention worker and the websocket
  fan-out start, so between listening and those loops running the process accepts
  requests it cannot yet answer.

  `GET /live` touches no dependency and stays healthy while Postgres is down or
  the app is still booting. That is the point: a liveness probe that fails during
  a database outage has the orchestrator restarting every instance at once.

  `GET /ready` reports `503` with `ok: false` until `main()` finishes booting, and
  while Postgres is unreachable or unmigrated, or Redis is unreachable when Redis
  is part of readiness (`READINESS_REDIS_CHECK`, default true). The Postgres check
  is one `to_regclass` query answering both reachability and whether migrations
  were applied — reachability alone would report a process with no tables as
  ready. Probes are bounded by `READINESS_TIMEOUT_MS` and answers cached for
  `READINESS_CACHE_MS`, so polling every few seconds costs at most one round trip
  per dependency per interval.

  Both are public, allow-listed from rate limiting next to `/status`, sent
  `Cache-Control: no-store`, and excluded from `http_requests_total` — a
  fixed-interval poller would otherwise put a floor under the request rate that no
  amount of real traffic dropping could go below. `/status` is unchanged.

  The deployed smoke check now requires both probes instead of skipping `/ready`
  when it is absent, and fails on a failing `/live`.

- 5306598: Bound every ingester cycle with a deadline so one slow upstream can no longer stall an ingester while every health signal still reports it as healthy. Each round of a venue loop (SDEX, AMM, Soroswap, Aquarius) or the snapshot appender now runs under `runCycleWithDeadline`: a cycle over its deadline is aborted at its next unit checkpoint, counted in the new `ingester_abandoned_cycles_total` metric (`venue`, `network` labels) and logged, and the following cycle starts only after the abandoned one has unwound — two cycles against the same venue can never overlap, and because every checkpoint sits _before_ a write unit rather than inside one, an abandoned cycle can never leave a partial write. The per-ingester deadline is configurable via `INGEST_CYCLE_DEADLINE_MS` with `<VENUE>`/`<NETWORK>` overrides (0 disables it), venue adapters receive the cycle `AbortSignal` as an optional third `ingestPair` argument, and `startVenueAdapter` accepts an optional `stopSignal` so a loop can be stopped cleanly at a cycle boundary.
- ef57dd4: Publish market coverage ratio overall and per asset (`GET /coverage` and `GET /coverage/:asset`) comparing Lens indexed trade volume and count against total Stellar network activity from Horizon over a time window. Document reproducible methodology in `docs/coverage-methodology.md`, report unflattering 0% coverage faithfully, and return `coverageRatio: null` with `status: "unanswerable"` when network activity is zero.
- 0ce55ff: The MCP server can now serve Streamable HTTP, selected with `MCP_TRANSPORT=http`.
  Until then stdio was the only transport, so the server could only be used by a
  client able to launch this process on the same machine — which rules out every
  hosted agent, and means the agent's secret key has to be installed on each
  machine that wants to pay.

  HTTP reaches the network, so it is only allowed to start authenticated.
  `resolveMcpTransportConfig` (`src/mcp/config.ts`) requires a non-empty
  `MCP_HTTP_AUTH_TOKEN` before anything else happens, and `runHttp()` throws again
  if handed a blank one, so an unauthenticated remote server with `paid_call` in
  its tool list cannot be brought up by configuration or by an embedding caller.
  The example entrypoint resolves the transport before it builds a signer: a
  server that cannot authenticate callers never reaches the point where it can
  spend. Every request must then present `Authorization: Bearer <token>`, compared
  over SHA-256 digests with `timingSafeEqual`; a missing, malformed or wrong token
  is refused with `401`, `www-authenticate: Bearer realm="lens-mcp"` and the new
  `ERR_UNAUTHORIZED` code, before the body is read and before any tool runs. The
  token is never echoed back into an error message or a log line.

  It binds `127.0.0.1` unless `MCP_HTTP_HOST` says otherwise, answers MCP only on
  `MCP_HTTP_PATH` (default `/mcp`), rejects anything else with `404` without
  revealing whether the path exists, and requires `POST` — `GET` gets `405`, which
  spec-compliant clients read as "no server-initiated stream" rather than an
  error. Bodies are capped at 1 MiB and must be `application/json`, so a caller
  cannot make the payment path stream an unbounded request.

  Both transports register the same tools from the same code path, and share
  one spend budget and payment ledger per process, so a remote client cannot spend
  past a ceiling a local one already used. State is deliberately not shared
  across requests: the SDK's stateless Streamable HTTP transport is single-use — a
  second request on one instance throws, because message ids from different
  clients would collide — so each `POST` gets its own protocol server and
  transport.

  stdio remains the default: with `MCP_TRANSPORT` unset, or set to `stdio`, the
  server talks to stdin and stdout exactly as before. An unrecognised value throws
  instead of quietly falling back, because a server that silently ignored the
  transport it was told to serve would be hard to trust with a key.

- 3b86612: Add the `lens_get_price` MCP tool, so an agent connected over MCP can ask Lens for
  an aggregated price instead of only searching and paying other people's Bazaar
  nodes. Assets are `CODE` or `CODE:ISSUER`, the issuer binds when both sides name
  one (a same-named asset is refused with `ERR_ASSET_ISSUER_MISMATCH`, never
  priced), the network defaults to the one the server runs, and the answer is
  structured content carrying the price, venues, source count, confidence, the age
  of the last trade and the best route.
- c753139: Add the `lens_list_pairs`, `lens_get_pools` and `lens_screen_pairs` MCP tools
  (#409), so an agent that can already ask for a price can also ask what is
  quotable, what liquidity stands behind it and what is moving — the three
  questions REST answered and MCP did not, which left an agent guessing asset
  codes. Each tool runs the function its REST route runs (`listPairs`, `listPools`
  and the screener service behind `GET /screener` and the GraphQL query), so a
  page over MCP is the same rows, filters and cursor as a page over HTTP. Pages
  are bounded by the server's configured page limit and carry `nextCursor` and
  `hasMore`; a page too large for the tool output limit is returned labelled as
  truncated, without a cursor that would skip the rows it dropped. Every asset
  carries its issuer in full, since a Stellar asset code alone identifies nothing,
  and each description says which of the three questions it answers.
- 94bd8ea: Gate `paid_call` behind an operator allow-list of hosts (#404). The tool pays
  whatever URL it is given, up to `MCP_MAX_PAYMENT_PRICE`, from a live key — and
  an agent that reads attacker-influenced text is one sentence from being told
  which URL. `paidCallAllowlist` (server config, `MCP_PAID_CALL_ALLOWED_HOSTS`)
  lists origins or URL prefixes; an unlisted, non-http(s) or credential-bearing
  URL is refused with `ERR_HOST_NOT_ALLOWED` naming the host, before any request
  is sent, and the list cannot be widened by a tool argument. The default is
  empty, which pays nobody.
- c889e70: Multi-hop routing through configurable intermediate assets bounded in depth.

  - Evaluates multi-hop routes (up to `ROUTING_MAX_HOPS`, defaulting to 3) across configurable intermediate assets (`ROUTING_INTERMEDIATES`, defaulting to XLM and Circle USDC).
  - Names each hop with its input/output assets, execution venue (`SDEX` | `AMM`), pool ID if applicable, price, spot price, and slippage percentage.
  - Shows side-by-side comparison between direct routes and multi-hop paths, ensuring direct routes win when they produce higher output.
  - Returns comprehensive execution provenance including sample timestamps, target network, queried venues, total sample count, and data freshness age in seconds.
  - Adds test coverage verifying thin pairs where two hops beat a direct trade.

- ebb21a3: Add `GET /pegs` (`/v1/pegs`) endpoint reporting current and rolling-window worst peg deviations (in basis points) and provenance (venues, sample count, and freshness) across all configured pegged assets (`PEGGED_ASSETS_TESTNET`, `PEGGED_ASSETS_MAINNET`, `PEGGED_ASSETS`).
  - Defaults to Circle `USDC` pegged to `USD:1.0` per network (`USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5=USD:1.0` on testnet and `USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN=USD:1.0` on mainnet) when `PEGGED_ASSETS*` is unset so deployed instances report the canonical USD stablecoin peg out of the box rather than returning an empty list.
  - Shares `DEFAULT_PEG_TOLERANCE_BPS = 100` (100 bps = 1.0%) with `GET /snapshot` (`PEG_TOLERANCE_BPS = 100`) and the peg-deviation alerting engine (#322, default band = 0.01 = 100 bps).
  - `GET /snapshot` consults `NetworkConfig.pegged` first when evaluating watched-pair pegs so configured targets and non-1.0 target prices never disagree between `/pegs` and `/snapshot`, while retaining its built-in 1:1 fiat stablecoin ticker map (`PEGGED_ASSETS`) as a fallback for unconfigured watched pairs and stablecoin-sibling reference quotes (`USDC/USDT`).
- 93c55cf: Add Phoenix, a Soroban AMM venue, as a price source. `src/ingest/venues/phoenix.ts`
  enumerates pools from Phoenix's own factory contract (`query_pools`) — never from a
  list kept in this repo — reads each pool's reserves with `query_pool_info`, derives
  the constant-product spot price, and writes `price_points` rows tagged
  `source: 'phoenix_amm'` with the pool's contract id in `poolId`. A watched pair is
  matched to a pool by deriving the Stellar Asset Contract id from its `{code, issuer}`
  and the network passphrase, so two assets sharing a code but not an issuer can never
  blend into one series.

  The discovered pool list is cached per network for `PHOENIX_POOL_CACHE_TTL_MS`
  (default 10 minutes) with single-flight refreshing, and a refresh that fails keeps the
  previous list and leaves the TTL un-advanced so the next cycle retries. The adapter is
  registered in `venueAdapters`, so `ENABLED_NETWORKS` starts one independently
  fault-isolated Phoenix instance per network, each writing rows stamped with its own
  network. An unreachable Phoenix RPC degrades this venue to "no Phoenix price today" —
  it logs and returns empty rather than throwing.

  Config: `PHOENIX_FACTORY_ADDRESS_MAINNET` defaults to Phoenix's published mainnet
  factory, `CB4SVAWJA6TSRNOJZ7W2AWFW46D5VR4ZMFZKDIKXEINZCZEGZCJZCKMI`, taken verbatim
  from the protocol's own repository. Phoenix publishes no testnet deployment, so testnet
  has no built-in id: the venue stays disabled there until an operator sets
  `PHOENIX_FACTORY_ADDRESS_TESTNET`. `PHOENIX_ENABLED_<NETWORK>`,
  `PHOENIX_POLL_INTERVAL_MS` and `PHOENIX_POOL_CACHE_TTL_MS` round out the surface, all
  documented in `.env.example`.

- db4126d: Implement a retention policy and background worker for `price_points`:
  - Rolls raw `price_points` older than `PRICE_POINTS_RETENTION_DAYS` (default 30 days) into 1-hour `price_aggregates` prior to pruning, preserving historical OHLCV, VWAP, venue volume breakdowns, and trade counts with full numeric precision.
  - Deletes expired raw points in bounded batches (`PRICE_POINTS_PRUNE_BATCH_SIZE`, default 1,000) using `FOR UPDATE SKIP LOCKED` and yields between batches to prevent holding prolonged database locks.
  - Scopes every query by `network` to utilize indexes and prevent cross-network data contamination.
  - Exports Prometheus metrics `price_points_pruned_total` and `price_points_rolled_up_total` labeled by `network`.
  - Includes BullMQ scheduling and in-process hourly fallback for lifecycle resilience.
- 40014f4: Adopt Prisma migrate: commit a baseline migration (`prisma/migrations/0_init`), make CI fail on drift between `schema.prisma` and the migrations, switch app startup and deploys to `prisma migrate deploy`, and remove the `db push` path.

  Startup adopts the baseline by itself on a database that predates the migration history — it records the baseline as applied without running it, rather than colliding with tables that are already there — so the order of a merge and a redeploy cannot take the API down. Dropping `db push` also means schema drift is no longer self-healed at boot: `docs/database-migrations.md` has the one-time check to run against a live database before the first deploy.

- c5f598d: Build a question-led API route index (#305) generated directly from the OpenAPI specification to prevent documentation drift:
  - Annotate every documented route in `openapi.yaml` with `x-question`, `x-example`, `x-order`, and `x-category`.
  - Order routes by newcomer exploration journey rather than HTTP URL or method, with detailed rationale documented across 7 stages.
  - Provide concrete, non-elided examples without shortened addresses or contract IDs, echoing network parameter where supported.
  - Introduce `scripts/generate-question-index.ts` and `npm run index:gen` to compile `docs/what-lens-knows.md` and keep the `README.md` endpoint table synchronized.
  - Extend `tests/openapi.test.ts` to assert every Fastify registered route has a plain-English question, fail when a route lacks a question, verify contiguous newcomer ordering, and guard against drift in `README.md` and `docs/what-lens-knows.md`.
- 634ac0c: Every pricing response (`/price/:assetA/:assetB`, `/price/twap/:assetA/:assetB`, and `/price/vwap/:assetA/:assetB`) now carries:

  - `newestInputObservedAt`: ISO 8601 timestamp of its newest input data point (`null` if no trades exist)
  - `inputCount`: the count of inputs used in the computation
  - `stalenessThresholdSeconds`: the staleness bound in seconds
  - `stale`: boolean flag indicating whether the newest input is older than the staleness threshold

  The staleness bound defaults to 300 seconds (configurable globally via `PRICE_STALE_THRESHOLD_SECONDS` or `STALENESS_BOUND_SECONDS`) and can be customized per request using the `staleThreshold` query parameter. All routes and schemas are declared in `openapi.yaml` and synchronized in `openapi.json`.

- 83d9bd7: Lens publishes prices. A SEP-40 (`oracle/contract/`) oracle contract plus a
  rate-limited, deviation-triggered publisher (`src/publish/`) put Lens's own
  aggregate on chain so Soroban contracts can read a Lens price, with the same
  staleness and venue-provenance guarantees the HTTP API makes.

  The contract implements the spec's `PriceFeedTrait` verbatim — `base`, `assets`,
  `decimals`, `resolution`, `price`, `prices`, `lastprice` — returning `None`
  rather than reverting on input it cannot answer, and adds one provider-side
  write: `report(asset, price, timestamp, venues)`, authorized solely by the
  publisher address the admin sets. It re-checks every rule a consumer is told to
  rely on: the price is positive, the timestamp is trimmed to `resolution()`, is
  not ahead of ledger time, and is strictly newer than the last record, and the
  venue list is non-empty — `source_count` is derived from that list, never passed
  in. `last_report` exposes the venues, the ledger and the close time behind the
  current price. `initialize` is one-shot and `upgrade` swaps the WASM without
  changing the contract address, as SEP-40 requires.

  The publisher is a loop like the venue ingesters: one per entry in
  `ENABLED_NETWORKS`, each fault-isolated by `restartIngester`, each reading only
  its own network's pairs and rows. Which leg of a pair it quotes and whether the
  stored `price = assetB per assetA` has to be inverted are derived from the
  `base()` the _deployed contract_ reports — the scale and tick come from the
  chain too, and the cycle aborts if they cannot be read, because there is no safe
  default for a number a contract settles against. Publication then runs as
  guards → triggers → write vetoes: staleness and provenance are checked before
  the feed is read at all, so a stale aggregate provably never reaches RPC or
  spends a fee; a write needs either a `SEP40_DEVIATION_PCT` move measured against
  the price already on chain or a `SEP40_MAX_INTERVAL_MS` timer, and even then
  `SEP40_MIN_WRITE_INTERVAL_MS` caps it at one transaction per asset per interval.
  `SEP40_MAX_AGE_SECONDS` defaults to 120, stricter than the API's 300 s stale
  flag on purpose.

  Every write — and every failed write — lands in a new `oracle_publications`
  table with the venues behind it, the scaled value, the trigger, the deviation and
  the tx hash. Blocked decisions are logged, not stored: a 30-second poll across
  two networks would otherwise be a table of "nothing happened".

  Off by default on every network (`SEP40_ENABLED_*=false`), needs a deployed
  contract id and a funded publisher key, and refuses to start half-configured. No
  secret key is committed anywhere, and the docs deliberately contain no feed
  contract id. No REST or GraphQL route is added.

- 7d187ea: Add `GET /snapshot`: one cached, network-scoped summary of a network's venues
  (liveness), AMM liquidity (TVL, per-asset reserves and per-pool detail), 24h
  traded volume (per venue, with a single-unit total only when the pairs share a
  unit), the busiest pairs with their price direction, stablecoin peg readings,
  and data freshness. All figures come from a single database statement with one
  `as_of` clock, and unknowns are reported as `null` with a reason rather than
  invented. The endpoint is public and never 404s.
- 7d2434a: `sources` on the aggregated price now counts distinct primary venues instead of pools (#649). Two pools on one venue are one source, and a venue whose rows carry no pool id counts as itself rather than being filed under "sdex". Aggregator venues (Aquarius, DeFindex) do not count toward `sources` or confidence at all: they re-report other venues' liquidity, so counting one alongside the primaries it routes through would manufacture independence that is not there. The count stays scoped to the healthy on-chain venues that feed the price, so a centralized-exchange row still cannot raise confidence in a price it did not contribute to. The field name and type are unchanged; what the number means is not — a pair seen only on one AMM with two pools drops from `sources: 2` (and possible `confidence: "high"`) to `sources: 1`, and SDEX plus another primary venue is now the two sources high confidence requires. The rule is documented in `docs/data-quality.md`.
- Split the CORS policy across three route tiers (#268). Public reads stay open to any origin with no credentials; credentialed routes are restricted to `CORS_ALLOWED_ORIGINS` with `credentials: true`; admin routes are closed to cross-origin browsers unless `CORS_ADMIN_ALLOWED_ORIGINS` names them. A request carrying `Authorization` or `Cookie` is treated as credentialed whatever it asks for, so a browser cannot be handed `Access-Control-Allow-Origin: *` for an authenticated call. A bare `*` is refused for the credentialed and admin tiers, and a wildcard entry must match the scheme it names.
- 794eb07: Document and separate process health from data health on `GET /status` (#273). The response now carries `status`, `health.process`, `health.data`, a `process` block (uptime, heap) and a `data` block (last ledger, lag, `isStale`); the previous top-level fields are unchanged, so existing consumers keep working. Ingest lag over 300s reports `status: "degraded"` with a 200, and a Postgres failure returns 503 with `pagingCondition: "DATABASE_DOWN"` — so an uptime monitor pages on infrastructure, not on upstream ledger delay. The 503 body is a fixed phrase: `/status` is public, so the driver's message goes to the log, never the response. `health.process` is read from boot state, so the first seconds of a deploy report a degraded process with healthy data.
- 2eda5a2: Add a generated TypeScript client at `clients/typescript`. `npm run client:gen`
  regenerates `clients/typescript/src/schema.d.ts` from `openapi.yaml` with
  `openapi-typescript`, and `openapi-fetch` gives a typed `createLensClient`, so
  every request and response type is derived from the spec and nothing is
  hand-maintained. CI regenerates the client and fails if the committed copy
  differs from `openapi.yaml`, then typechecks it with
  `npm run client:typecheck`. `clients/typescript/src/example.ts` is a documented
  usage example; the README explains how to regenerate and use the client.
- 1a332bb: Classify venues as primary markets or aggregators and report net and gross volume separately (#244). `/volumes/:asset` now returns `totals.net` (summed across primary venues) alongside `totals.gross` (everything observed), so an aggregator re-reporting a trade that already settled on a primary market no longer inflates the headline figure. Aquarius and DeFindex are aggregators; SDEX, the native AMM, Soroswap and Phoenix are primary. The reasoning for each is documented in `docs/venues.md`, and a test fails the build if the adapter and the documented classification ever disagree.
- 9e26faa: Every venue has a heartbeat (#219): its last successful read, the last time it stored a new price, and how many polls in a row have failed. `GET /status` lists it under `venueHeartbeats` for every enabled venue, and `/metrics` as `venue_last_success_timestamp`, `venue_last_write_timestamp` and `venue_consecutive_failures`. A venue is `stale` when its last successful read is too old; the age of its last new price does not count, because an unchanged pool stores none.

  The price answer names the on-chain venues that were left out because their last read failed, as `excludedVenues`: in `GET /price/:assetA/:assetB`, in GraphQL and in `lens_get_price`. Phoenix is now left out as well when none of its pools for the pair can be read.

- 6c97743: Add trade-size and volume-concentration statistics to `GET /volumes/:asset`, with per-network filtering and response provenance.
- 5ea669e: Bound what a slow websocket client can cost the process.

  `WebSocket#send()` neither blocks nor throws when a peer is slow, it queues.
  Nothing inspected `bufferedAmount`, so one subscriber that stopped reading — a
  suspended mobile client, a wedged TCP window — accumulated price updates in its
  socket buffer without limit, and the message was counted as sent the moment it
  was queued. With the feed pushing continuously, one stuck subscriber was enough
  to grow the process until it was OOM-killed, taking every other subscriber and
  every HTTP client with it.

  `FanOutManager` now applies a per-client policy in
  [`src/ws/backpressure.ts`](https://github.com/Divinity-Labs/Lens/blob/main/src/ws/backpressure.ts):
  past `WS_SLOW_CLIENT_BUFFER_BYTES` (256 KiB) updates are coalesced to the newest
  one, past `WS_MAX_BUFFERED_BYTES` (1 MiB) — or congested for longer than
  `WS_MAX_CONGESTED_MS` (30s) — the client is closed with `1013` and counted in
  `ws_clients_dropped_total`. Superseded updates count in
  `ws_messages_dropped_total`, so a truncated feed is visible rather than silent,
  and `ws_buffered_bytes` reports total queued bytes. All the limits are
  configurable, and none of them can slow down delivery to any other client.

  `ws_messages_sent_total` now increments when the socket reports the write
  completed rather than when `send()` returned, so it counts what was written
  rather than what was queued. The websocket metrics also moved from
  prom-client's global default registry onto the one `/metrics` renders, which is
  where they were supposed to be visible all along.

### Patch Changes

- 45aae33: Guard admin endpoints structurally (#514). An `onRequest` hook enforces `ADMIN_TOKEN` over every route that declares `{ admin: true, auth: 'admin' }` or is registered under `/admin/`, so a new admin endpoint is protected by where it lives rather than by its handler remembering to call `isAdminAuthorized`. `public: true` now means genuinely unauthenticated, and all seven admin routes declare the admin tier instead. The guard reads the matched route pattern, not `req.url`, so a percent-encoded path cannot route to an admin handler while reading as non-admin.
- Distinguish an unconfigured admin surface from a rejected token (#508). `checkAdminAuth` returns `authorized` / `unauthorized` / `not_configured`, and admin routes answer 503 `admin_not_configured` when `ADMIN_TOKEN` is unset, blank or an obvious placeholder, instead of a 401 that tells an operator their correct token is wrong. The structural admin hook makes the same three-way distinction, startup logs a warning when the surface is disabled, and `GET /status` reports `adminConfigured` — whether a token is set, never any part of its value.
- e091749: Partition the aggregation layer by network. Every function in
  `src/aggregator/vwap.ts` now takes a required `network` and filters
  `price_points`/`pool_snapshots` on it, and `getAMMPrice` filters both the
  `pool_snapshots` scan and the `pool_id` subquery. Previously an unfiltered read
  returned a volume-weighted blend of both chains' rows for a pair key that
  exists on both, so `/price/:a/:b` answered with a number nobody traded at and
  stamped it `"network":"mainnet"`.

  `/price/:assetA/:assetB` passes `req.network` through to the aggregator, so the
  `network` field in the response is the one the numbers came from. The aggregate
  refresh worker now runs once per enabled network — its own queue name, its own
  pair list, and `price_aggregates` upserts stamped with its network — where it
  previously pinned all three to `STELLAR_NETWORK`, leaving the second network's
  `/price/*/history` and `/screener` permanently empty. The Redis price key it
  writes is network-prefixed, matching what the REST route reads.

- 90f3269: `bazaar_search` no longer fetches any URL it is handed (#407). The MCP server now
  parses the target, refuses anything that is not `http`/`https`, resolves the
  hostname and rejects it if any address is private, loopback, link-local, or a
  cloud metadata endpoint (e.g. `169.254.169.254`), and follows redirects manually
  so a permitted host cannot bounce the request to a forbidden address. Operators
  can constrain reachable hosts further with the shared `OUTBOUND_ALLOWED_HOSTS`
  list, which narrows access but never re-opens a blocked address. Blocked requests
  return the new `ERR_URL_BLOCKED` code.
- e9da327: `GET /book` no longer reads every snapshot a pool ever had to find the newest
  one. Pool ids are discovered from a bounded slice of AMM price points (the
  last 7 days, plus the newest 1000 points so a pair that has gone entirely
  quiet is still found), and each pool's newest snapshot is one `LIMIT 1` index
  probe, so cost depends on the number of pools, not the length of history.
  Response shape is unchanged. A single pool with no AMM price point for over
  7 days while other pools of the pair stay busy drops out of the synthetic
  levels until it trades or its reserves move again.
- 383472a: Asset verification now distinguishes incomplete lookups from completed
  unverified results, retries failures after a short cache window, and preserves
  a recent verified result when refreshes fail.
- 03f4ab5: Reject invalid candle windows (#666). `GET /candles` now returns 400 when `from` is after `to`, and rejects a window that would produce more buckets than `MAX_HISTORY_POINTS` for the chosen interval, mirroring the existing `/prices/history` guard. The route also imports `INTERVAL_SECONDS` from `src/candleIntervals.ts` instead of maintaining a local copy.
- 78ee571: Point the local stack at `/ready` instead of `/status`.

  `docker-compose.yml` called Lens healthy as soon as `/status` answered, which
  happens as soon as the server listens — before boot finishes and before the
  ingesters run. The Lens health check now polls `/ready`, which stays unhealthy
  until `markBootComplete()` and the Postgres/Redis probes pass. Redis gets its
  own health check (`redis-cli ping`) and Lens waits for `service_healthy`
  instead of `service_started`. `STELLAR_NETWORK=testnet` is stated explicitly,
  and the Lens `start_period` is 60s so first-run migrations fit inside it.

  The e2e helper and the load workflow wait on `/ready` too, and the Docker
  Quickstart in the README now says what `healthy` means.

- 334c33e: `GET /dispersion` and `GET /dispersion/:assetA/:assetB` now refuse a `limit` that is not plain digits. `limit=10abc`, `2.9` and `1e3` used to be read as 10, 2 and 1; each is now a 400 with code `invalid_parameter`.
- ad26d87: An empty or whitespace-only numeric parameter is no longer read as zero. `/screener?price_max=`, `/screener?limit=` and `/book/...?depth=` (and `step=`) now return a 400 naming the parameter instead of filtering by, clamping from, or using a zero the caller never sent. A real `0` still works everywhere it did, and the MCP screener filters reject an empty string the same way while JSON numbers are unchanged.
- 71f8e42: An empty `bazaar_search` result is a success, not an error (#414). A search that ran correctly and matched nothing returned `isError: true` with `ERR_NO_RESULTS`, which an agent answers by retrying or rephrasing — a paid call spent on a question already answered. It now returns the empty collection. `ERR_NO_RESULTS` is unchanged for `lens_get_price`, where a refused pair really is an error.
- 8e8d8ab: Enforce ratePerDay daily quota on authenticated API keys (#175)
- 1c883e3: A failed venue fetch is no longer indistinguishable from an empty venue (#329). The Horizon AMM pool fetch, the Soroswap token list, the Aquarius pool fetch and the Reflector oracle read now all return one result shape, `{ ok: true, data } | { ok: false, error }`, instead of turning an error into `[]` or `null`. A failure is logged (Reflector used to swallow it silently) and recorded per source, network and pair; the next successful fetch clears it. `aggregatePrice` excludes a failed source from the composite and from the deviation baseline instead of counting it as though it answered with nothing, and returns the failed sources as `failedSources`. `GET /status` lists them under `failedSources` (source, network, pair or asset, time; the error text stays in the log because the route is public).
- 5bc1dd3: `GET /price/:asset/fiat` no longer answers `"priceInFiat": 0` for an asset worth less than 0.00005 in the chosen currency. A fiat price below 1 is now rounded to six significant digits; a price of 1 or more is still rounded to four decimals.
- e0602ed: Return null and mark TWAP stale when no usable observation exists. Mark carry-in-only windows stale while retaining their carried price. Consumers must handle a nullable TWAP in both decimal formats.
- 7ba1f47: Preserve TWAP timestamp alignment when outlier prices are rejected.
- c3d2fdc: `formatPrice` now returns `null` for text that is empty or has only spaces. It used to return 0, so a missing price could be reported as a price of 0.
- 4ddc5c2: Generate README venues section and endpoints table from code registries:
  - Added `scripts/generate-readme.ts` (`npm run readme:gen`) to render the venues table from `venueAdapters` and the endpoints table from `openapi.yaml`.
  - Added `type` and `description` to `VenueAdapter` and existing venue adapters (SDEX, AMM, Soroswap, Aquarius).
  - Added `tests/readme.test.ts` to assert that `README.md` venues and endpoints sections never drift from source registries.
- a6dcd93: `GET /prices/history` accepts `?format=csv`, returning the points as a
  `text/csv` body (`ts,price,volume`, RFC 4180 quoting, LF endings, one trailing
  newline); JSON stays the default and an unknown format is rejected with 400
  before the database is queried. The serializer is `historyToCsv()` in
  `src/api/history.ts`, and `tests/historical.golden.test.ts` byte-compares it —
  plus the HTTP response — against `tests/fixtures/historical-*.csv`, so column
  order, timestamp and number formatting, and line endings cannot drift without
  failing the suite.
- d546b0b: `GET /prices/history` now honours `?network=` / `x-network` instead of always
  querying the deployment's default network, and echoes the resolved `network`
  in the response. `queryHistory()` takes `network` as a parameter.
- Retry Horizon rate limiting instead of reading it as empty data (#348). `fetchHorizonJson` honours `Retry-After` when Horizon sends one and otherwise backs off exponentially with jitter, raises `HorizonRateLimitError` once the attempts are spent so the runner counts and backs off the whole cycle, and exports `horizon_rate_limit_remaining` from the `X-RateLimit-Remaining` header. Requests go through `fetchWithTimeout`, so they carry the configured HTTP timeout and the cycle deadline's abort signal — including during the retry wait.
- 65b69fa: The hourly price-points roll-up no longer overwrites the first part of an
  hour with the second (#753). Each retention run now computes one cutoff in
  code, floored to the start of an hour, and passes that same value to the
  roll-up and to every delete batch, so a bucket is always rolled up whole and
  no row can be deleted without having been rolled up first. The upsert also
  refuses to replace a stored bucket from a partial set (fewer trades or less
  volume), so a run repeated after failing halfway through the delete cannot
  lose what the first run wrote.
- 5ef1591: Add a `network` label to the four ingest metrics — `trades_ingested_total`,
  `amm_snapshots_total`, `price_snapshots_total` and `last_trade_timestamp` — so a
  dual-network deployment (`ENABLED_NETWORKS=testnet,mainnet`) reports each
  network separately instead of folding them together.

  `last_trade_timestamp` is the one that mattered: it is a gauge, so the testnet
  ingester's `set()` was overwriting mainnet's value for the same pair every poll
  interval, making Lens's only staleness signal silently unusable — it still
  looked like a plausible timestamp. The counters were less broken but equally
  unqueryable per network, since the two loops summed into one series.

  Cardinality is unchanged in character: `pairs x networks` (plus `pools` on
  `amm_snapshots_total`), all bounded by `WATCHED_PAIRS` and `ENABLED_NETWORKS`.
  No `issuer` or `pool` label was added. Existing queries that did not filter by
  `network` keep working and now return one series per network instead of a
  merged one, so a recording rule that aggregated across networks before will see
  one additional series per pair.

  Documented in [`docs/ingest-metrics.md`](docs/ingest-metrics.md).

- 9601518: Validate ingest price ticks with rolling-median plausibility check and persist outliers to quarantine table (#238).
- Venue ingestion failures are logged through pino on the `ingester:<venue>` child logger, with `venue`, `network`, `pair`, `attempt`, `retryMs`, `durationMs` and `err` as queryable fields, so an operator can count failures per pair and see the stack. The convention is documented in `docs/logging.md`.
- 2a7fe4e: Finished background jobs no longer accumulate in Redis forever (#695). Every BullMQ queue in `src/jobs/` is now created with the shared `DEFAULT_JOB_OPTIONS` (`src/jobs/jobOptions.ts`): one pinned attempt as before, plus `removeOnComplete: { count: 100 }` and `removeOnFail: { count: 100 }`, so each queue keeps only its most recent 100 completed and 100 failed jobs for inspection. Job behaviour and schedules are unchanged. A guard test reads every file in `src/jobs/` and fails if a queue is created without bounded finished-job retention.
- 72836db: Declare legacy REST access policies and provide a grant-first, operator-controlled read:prices rollout while preserving existing pair admin and caller-usage authentication.
- 454eb58: Stop the daily live spec check from calling a hard-coded non-Lens host.

  - `.github/workflows/live-spec-validation.yml` no longer falls back to
    `https://lens.stellar.org`. The target comes only from the `live_url`
    dispatch input or the `LIVE_API_URL` repository variable; when neither is
    set the job skips with a `::warning::` annotation (the `db-backup.yml`
    pattern) and the remaining steps do not run. The job is also bounded by
    `timeout-minutes: 10`.
  - The validator resolves its target the same way in CI (no remote fallback;
    a local run still defaults to `http://localhost:3002`), skips without
    calling fetch when no target is configured, and reports an unreachable
    target in one line instead of repeating the network error per route or
    claiming a healthy run.
  - Docs and tests use `https://lens.example` as the example target.

- 8581855: Fix the load-shedding route list (#663): remove entries matching no route
  (`route`, `history`, `oracle`) and add the heavy routes (`tvl`, `movers`,
  `correlation`, `pegs`, `impact`, `dispersion`, `snapshot`, `coverage`,
  `rates`), with a test tying every entry to a registered route.
- b4ac748: Fix the load test so it measures something real and enforces what it claims.

  - The workflow now seeds the database (`npm run seed -- --network testnet`)
    after migrations and before starting the server. The run used to execute
    against an empty database, so `/price` had no data to serve.
  - Thresholds are per endpoint, using the `endpoint` tag the script already
    sets: price p95 < 80ms (the number in the workflow title and the script
    header — the old global `p(95)<200` was a looser limit than the title
    claimed, and it lumped the slower twap/vwap endpoints in with the hot
    path), twap/vwap p95 < 500ms, plus thresholds on the `twap_duration` and
    `vwap_duration` trends.
  - The k6 summary is saved via `handleSummary` and uploaded as a
    `k6-summary` artifact on every run (`if: always()`), so a failing run
    still leaves its numbers behind — including whether a hosted runner can
    hold 5k RPS.
  - The job now has `timeout-minutes: 30`, and the README documents a small
    local run (`RATE=200 DURATION=20s` against docker-compose).

  Note: there is no config switch to stop live ingestion during the run, so
  the ingesters keep running while k6 floods. That is fine for this test —
  the checks only assert status, body presence and latency, not exact values
  — but it means the seeded data is not frozen during the run.

- d821d08: Report an unknown pool fee return as `null` instead of `0%` (#782). `estimatedLpReturns` previously coerced a missing `fee_bp` to `0` via `Number(null) || 0`, so a pool whose fee is unknown was shown as earning exactly `0%` fee return. Now a missing or impossible fee (not a number, negative, or above 10,000 basis points) yields `null`, matching the route's documented rule that anything missing or unusable is unknown, never zero.
- 28af3ba: MCP tool results are size-bounded (#416). Every result was serialised
  pretty-printed and in full, so one large — or hostile — response could consume an
  agent's entire context window, and the failure looked like a bad model rather
  than an unbounded tool. All four tools (`bazaar_search`, `paid_call`,
  `payment_budget`, `lens_get_price`) now return compact JSON capped at
  `MCP_MAX_RESULT_BYTES`, and a truncated result says so: `truncated: true`, the
  total, the page returned, and a notice explaining how to ask for more.
  `bazaar_search` gains `limit` / `offset` arguments (defaults and ceiling from
  `MCP_DEFAULT_PAGE_LIMIT` / `MCP_MAX_PAGE_LIMIT`), forwards them to the node, and
  pages whatever comes back even if the node ignores them. `lens_get_price` keeps
  `structuredContent` only while the payload fits, since shipping it regardless
  would move the blow-up into another field.

  Upstream bodies are read through a capped stream reader (`MCP_MAX_UPSTREAM_BYTES`)
  that keeps the part that fits and cancels the rest, so an oversized body is never
  buffered in full. A discovery body too large to parse returns
  `ERR_RESPONSE_TOO_LARGE`, which — unlike `ERR_URL_BLOCKED` and
  `ERR_HOST_NOT_ALLOWED` — is not a refusal to ask: the request succeeded, the
  answer is simply too big to hand over.

- de41046: MCP: a tool result or an upstream body cut at the byte limit no longer ends with a broken character. When the limit falls inside a multi-byte character, that character is dropped; it used to be replaced with U+FFFD, which also took the text over the limit.
- 813d29e: Rewrite `examples/mcp-server/README.md` so it matches the server that
  exists now (#769): the mainnet key is optional and only spends after an
  explicit opt-in, both spend limits and the `paid_call` allow-list (empty
  by default, refusing every paid call) are stated up front, one settings
  table documents every `MCP_*` variable the example reads with its default,
  all eight tools are described with when each one appears (the example as
  shipped advertises `bazaar_search`, `paid_call` and `payment_budget`), the
  sample startup and agent output match the current log lines, the
  standalone client example names the allow-list and key settings it needs,
  and the error table covers every code in `src/mcp/codes.ts`. A new drift
  guard, `tests/mcp-example-readme.test.ts`, fails when a variable read by
  `examples/mcp-server/run.ts` or `src/mcp/config.ts` is missing from the
  README.
- 59cc2a0: Every `paid_call` now leaves a record of what it cost. A successful call used to
  return the response body and nothing else: no log line, metric or persisted trace
  of which URL was paid, how much, on which network, with which transaction. For a
  tool that signs with a real key, the audit trail is not an enhancement — without
  it there is no answer to "where did today's money go", and the cumulative ceiling
  had no measurement of spend to read.

  `PaymentLedger` (`src/mcp/ledger.ts`) writes one JSON line per attempt to
  `MCP_PAYMENT_LEDGER_FILE` (default `~/.lens-mcp/payments.jsonl`): timestamp, full
  URL, host, method, price, asset, network, transaction hash, the call's outcome,
  what the ledger can vouch for about the money (`settled`, `possible` or `none`)
  and the error code if the call failed. A failed call is recorded too, because a
  payment can settle on a call that then errors — `outcome` and `spend` are separate
  fields so "the call failed" never implies "nothing left the account".

  The price is not on the `Response` the x402 client hands back; it is only visible
  on the payment header the transport puts on the request. So the ledger wraps that
  transport's fetch (`instrumentFetch`) and correlates the offer with the response
  it produced. The settlement header is read for the transaction hash and for
  whether the seller confirmed it.

  `mcp_payment_attempts_total` (labels `host`, `network`, `outcome`) and
  `mcp_payment_amount_usd_total` (labels `host`, `network`) export the same spend to
  Prometheus on the shared registry, which `MCP_TRANSPORT=http` now serves from the
  MCP process itself at `GET /metrics` — a counter nobody can scrape is not an
  export. That route answers only to the same bearer token as the tools: what an
  agent bought, on which host and for how much describes a key that moves money.
  `MCP_HTTP_PATH=/metrics` is refused at boot rather than resolved by precedence, so
  one path never has two meanings. Under stdio there is no listener, so the running
  total there is what `payment_budget` reports and what the audit file holds.

  Labels come from `MCP_METRIC_HOSTS` and `MCP_METRIC_NETWORKS` (default
  `stellar:testnet,stellar:pubnet`, the networks this agent signs for): series are
  permanent, so labelling by whatever URL an agent asks for would let one caller mint
  unbounded time series, and anything outside an allow-list is reported as `unknown`.
  The audit file always keeps the real host. Amounts that are not a USD money string
  are recorded verbatim but cannot join the USD sum, so `mcp_payment_unquantified_total`
  and `totalSpend().unquantifiedPayments` make that understatement visible instead of
  silent.

  No secret material is recorded. Only the seller's echoed `accepted` requirements are
  read out of the payment header; the signed envelope alongside it never reaches a
  record, a metric or the file, and every header field is length-capped so a seller
  cannot forge extra lines into the trail.

  Accounting fails closed in both directions: if the audit file cannot be created or a
  record cannot be written, `paid_call` is refused with `ERR_INTERNAL_FAILURE` rather
  than spending unrecorded. And `payment_budget` now reports `recordedSpend` beside the
  budget's own worst-case reservations, so the ceiling has an actual measurement to
  read: the budget holds the per-call maximum because it cannot see the price, while
  the ledger reports the price it did see.

- 2337629: The MCP server's spend cap is now cumulative, not just per call. `maxPrice`
  bounded a single payment, so an agent in a retry loop — or one told to "try each
  of these endpoints" — could pay that amount arbitrarily many times: every
  payment individually inside the limit, the sum unbounded. A per-call limit
  answers "how much can one mistake cost"; an operator's question is "how much can
  today cost".

  `SpendBudget` (`src/mcp/budget.ts`) adds a ceiling on the total paid by
  `paid_call` within one UTC day, configured with `MCP_DAILY_SPEND_CEILING`
  (default `$10.00`) alongside the per-call `MCP_MAX_PAYMENT_PRICE`. The day window
  was chosen over a sliding 24 hours because it answers the operator's question
  directly, needs one stored number rather than one entry per payment, and rolls
  over from the wall clock — so a restarted server resumes the same day's total and
  resets it after 00:00 UTC.

  Before a call is made the budget reserves its worst case, the per-call maximum,
  and refuses when that no longer fits what is left. It refuses with the new
  `ERR_BUDGET_EXCEEDED` code carrying the spent, ceiling, remaining and reset time
  in `details.budget`, so an agent can report being out of budget instead of
  looking broken; the refusal happens before the payment fetch, so no money moves.
  Both limits are in the `paid_call` description and the live totals are readable
  without spending, through the new `payment_budget` tool. The running total
  persists to `MCP_SPEND_STATE_FILE` (default `~/.lens-mcp/spend-state.json`) and is
  read back at startup, because a restart does not refund what the previous process
  already spent.

  Accounting is deliberately conservative: the wrapped x402 transport exposes only
  a plain `Response`, so a paid call that could have settled is booked at the
  per-call maximum and a rejection that proves nothing settled is not booked at all.
  Recorded spend is an upper bound, which means the ceiling is reached early rather
  than late — and an unreadable or unwritable state file is treated as fully spent,
  not as a clean slate.

  Also fixed while wiring this up: `MCP_MAX_PAYMENT_PRICE` was passed to
  `wrapFetchWithPaymentFromConfig` as `maxPrice`, which is not an option of the
  x402 client config and was silently ignored — every payment was capped by the
  library default of `$1` whatever the operator asked for. It is now passed as
  `spendControls.maxAmountPerPayment`, so the per-call limit the budget reserves
  against is the one actually enforced.

- 3c43cfe: Fix network-blind webhooks and price tracking across SDEX, Horizon AMM, Soroswap, and Aquarius ingesters:
  - Key module-level `lastPrice` maps by `(network, pairKey)` so price ticks on one chain do not supply the previous price for another chain.
  - Dispatch webhook price updates for the network the event originated from rather than falling back to the process active network.
  - Allow specifying network on webhook subscription (`POST /webhooks`) with validation.
- b9a1f9d: A request that sends the `network` query parameter more than once is now refused with `400 bad_network`, even when the values are equal. It used to be answered from the default network with a 200.
- 9af1b08: Fix numeric price and volume precision across aggregations (#230).

  - Remove `::float` casts inside intermediate aggregate expressions in `/candles`, `/prices/history`, and GraphQL `getPriceHistory`.
  - Remove `::float` casts from `/price/:assetA/:assetB/history` and query raw numerics directly from `price_aggregates`.
  - Add explicit, documented edge serialization formatters in `src/pricing/precision.ts`: prices up to 18 decimal places matching `Decimal(36, 18)`, and volumes up to 7 decimal places matching Stellar stroops (`Decimal(36, 7)`).
  - Prevent multi-venue floating-point accumulation drift in `/volumes/:asset`.

- 2ea353b: Document the full public route surface in `openapi.yaml` (params, the shared
  `?network=` query, and response schemas) and add `tests/openapi.test.ts`, which
  boots the app, enumerates every registered route and fails when a non-internal
  route is missing from the spec. Operator-only and non-HTTP routes are excluded
  through an explicit, commented allow-list in `src/openapi/coverage.ts`. The
  generator is now importable and deterministic, and a test asserts the committed
  `openapi.json` matches it.
- 7ecd06d: `GET /pairs` and `GET /pools` no longer scan the whole history of every network
  on each request. Both now filter by network (`req.network`, default the active
  network) and read one index entry per pair / pool, so cost no longer grows with
  table size. Response shape is unchanged. A pair or pool that has gone quiet is
  still listed with its real last-update timestamp (it is never dropped).
- f4e754f: `/pegs` and `/snapshot` no longer measure a stablecoin against an asset that the operator configured at a price other than 1. A configured peg now decides alone whether an asset is a one-unit reference; the built-in list is only read when no configured peg matches. With `USDY=USD:1.05` configured, USDC was reported about 5% off its peg through a USDC/USDY pair.
- e3af84f: Make duplicate price points impossible to store (#237). `price_points` had no
  uniqueness on the trade identity, so an ingester retrying after a partial
  failure — or two instances briefly overlapping during a deploy — wrote the same
  trade again, inflating volume and skewing the volume-weighted VWAP.

  `PricePoint` now declares `@@unique([network, source, eventId])`
  (index `price_point_identity`), and `upsertPricePoints` writes as an idempotent
  insert (`skipDuplicates` → `ON CONFLICT DO NOTHING`), so a replayed batch is
  absorbed rather than stored twice.

  Postgres treats NULLs as distinct in a unique index, so a row stored without an
  event id could never be recognized as a duplicate. Writes therefore never store
  a null: venues with a natural id (SDEX/AMM trade TOIDs) pass it through,
  snapshot venues without one derive their key from pool STATE (AMM: pool id +
  `last_modified_ledger`; Soroswap: pool address + reserves) instead of the
  previous `Date.now()` ids, which minted a fresh identity per attempt. Sources
  that supply no id at all (Aquarius, future venues) get a SHA-256 synthesized
  deterministically from the row's content — never a clock, never random.

  `scripts/migrations/2026-10-17-price-point-identity.sql` removes rows already
  duplicated on this identity (keeping the earliest per group) before creating
  the index, for databases where `prisma db push` would otherwise fail. Rows
  predating the change with a NULL `event_id` are left untouched; from here on no
  new row can have one.

- d689d23: Start the `price_points` roll-up/prune job from `src/index.ts` behind the new off-by-default `PRICE_POINTS_RETENTION_ENABLED` setting, with the same Redis-down in-process fallback as the other retention jobs. Partition maintenance now drops an expired partition only when it holds no raw rows (otherwise it is retained and logged), and `PRICE_POINTS_RETENTION_DAYS` is parsed and validated once, shared by both jobs, rejecting non-positive values at start-up. The roll-up SQL is unchanged.
- d5afd4b: Fix the rate-limit exemption for the probe routes (`/status`, `/live`,
  `/ready`) so it matches the routed path instead of the raw URL (#662). A
  network-aware poller sending `/status?network=mainnet` — or the `/v1/...`
  form — missed the allow-list because the query string was compared verbatim,
  and was answered 429 once the per-IP limit was spent. Probes are now exempt
  with or without a query string, bare or `/v1`-prefixed; every other route is
  rate limited exactly as before.
- 6046ac7: Expose default process and Node.js runtime metrics on the Prometheus endpoint.
- 2c9d8a4: Snapshot retention now prunes `price_snapshots` for every network in
  `ENABLED_NETWORKS`, not just the active one, so the second network of a
  dual-network process no longer grows unbounded. The startup prune, the BullMQ
  worker and the in-process fallback timer all use the new `pruneAllNetworks()`,
  and the pruned row count is logged per network. `pruneOldSnapshots()` gains an
  optional `network` argument (defaulting to the active network).
- 6770824: Bring the Python client back in line with `openapi.yaml` (#700). All four methods (`get_price`, `get_route`, `get_candles`, `compare_oracle`) now call the `/v1` paths — `get_route` used `/route/{from}/{to}`, which does not exist — and read the documented field names (`RouteInfo.route`, `estimatedOutput`, …) instead of inventing `inputAsset`/`outputAsset`. The client accepts an optional `api_key` (sent as `Authorization: Bearer`), an x402 `payment` (sent as `X-PAYMENT`) and a `network` query parameter, asks for exact decimals with `X-Decimal-Format: string`, and parses quantities as `decimal.Decimal` rather than `float`. HTTP errors no longer collapse into `None`: they raise `LensAPIError` with the status code and the decoded error body, so a 401, 402, 429 and 500 are distinguishable; only a 404 "pair not watched" from `get_price`/`get_route` still returns `None`, as documented. Still standard library only, with 18 `unittest` tests against a local `http.server` stub.
- f6b1c18: `GET /price/:assetA/:assetB/history`, GraphQL `getPriceHistory` and `GET /screener` (and the GraphQL `screener` query) answer again. They read the column `window` of `price_aggregates` without quoting it, and `window` is a reserved word in Postgres, so a real database refused every one of these queries with a syntax error. The tests did not see it because they replace the database; the three statements now also run on Postgres in CI.
- 4545813: `GET /rates` now names the parameter it refuses: `?limit=5000` is answered with "Invalid limit: Too big: expected number to be <=1000". The code is still `invalid_parameter`.
- 0e1959b: `npm run openapi:gen` now also regenerates the README endpoint table from `openapi.yaml`, and CI runs `npm run readme:check`, which fails when the committed README differs from a fresh generation (#275).
- c6e686e: Expose Redis cache hits, misses, read errors, and failed writes for price, snapshot, and asset caches.
- ffd2999: `GET /spreads/:asset`, `GET /rates/:asset` and `GET /snapshot` now honour the
  `x-network` header, not just `?network=`, by using the network the request
  selector resolved (the query parameter still wins when both are sent).
  `computeSpreads()` takes an optional `requestNetwork`, so the GraphQL `spreads`
  caller is unchanged. `/snapshot` now sends `Vary: x-network` with its own
  `Cache-Control`, and its Redis cache is keyed by the resolved network.
- 9abd1f0: `/screener` no longer reports `market_cap`. It was a copy of `liquidity` under another name, so sorting or filtering by market cap silently sorted or filtered liquidity. Lens has no circulating-supply data to compute a real one, so the field is removed from the response and the sort allowlist, and `?market_cap=` and `?sortBy=market_cap` now return a 400 instead of being ignored. The three CTEs behind `/screener` are also now scoped to one network (`?network=` / `x-network`, defaulting to the active network) instead of pooling testnet and mainnet rows.
- 7d2434a: A failed SDEX fetch is no longer treated as "no trades" (#635). `fetchSdexTrades` returns the same `{ ok: true, data } | { ok: false, error }` result shape as the other venue fetchers: Horizon answering with zero trades is an empty success, Horizon not answering is a failure. `ingestPair` records an `SDEX` source failure for the pair on a failed fetch (visible on `/status`, excluded from the aggregate) and clears it on the next successful fetch, zero trades included; the indexer cursor does not move on a failure, so the page is retried instead of skipped. A Horizon 429 from the SDK call — which does not go through `fetchHorizonJson` and so was never retried or backed off — is detected from the SDK error shape and rethrown as a rate-limit error, so the runner counts a `rate_limit` ingest error and backs the cycle off instead of retrying at full speed every poll interval.
- f78830d: The SEP-40 feed contract (`oracle/contract/`) now exposes who may administer
  and write to it (#774). `admin()` and `publisher()` return
  `Option<Address>` — `admin()` is `None` before `initialize`, and
  `publisher()` is `None` until `set_publisher` has been called, with no
  fallback to the admin even though `report` falls back to it, so an operator
  can tell an explicitly configured hot publisher key apart from the fallback.
  Admin changes are also published as events in the same topic shape as
  `report`'s: `("lens_oracle", "set_publisher")` carrying the new publisher
  address, and `("lens_oracle", "upgrade")` carrying the new WASM hash.
- 245c24b: Cache policy and the x402 payment gate now read the paid-route list, the segment matcher and the "is x402 configured" check from one shared module, `src/x402/gating.ts` (#677). The cache policy previously kept a second copy of the gated-route list (and its own copy of the configuration check) that nothing compared against the real list — a paid route added to `GATED_ROUTES` without updating the copy would have been marked `public` and could sit in a shared cache, letting the next caller skip payment. Both files now import the same definitions, and `cachePolicyFor` accepts an optional `gatedRoutes` list so tests can prove that a newly gated route stops being shared-cacheable. No route, method or price changes; existing imports from `middleware/x402` and `x402/network` keep working through re-exports.
- d53ac14: Fix `slippagePct` on `/price/:a/:b/route`, which was always exactly 0 because
  the execution price was compared with itself. It is now the shortfall of the
  execution price against the AMM reserve-ratio spot price, so it grows with
  order size against a fixed pool. Route selection and `estimatedOutput` are
  unchanged. Slippage is only reported for an AMM route; SDEX and SPLIT routes
  (and pairs with no AMM pool) have no size-independent spot reference, so the
  value stays 0 rather than reporting a cross-venue spread as slippage.
- 4e302c7: Fix the one-minute snapshot volume window (#637): volume is now summed over
  the minute that has closed, `[ts - 1 minute, ts)`, instead of the minute that
  has only just begun, so `price_snapshots.volume` is no longer close to zero
  for every row.
- 63918df: `GET /spreads/:asset` and `GET /volumes/:asset` (and the GraphQL `spreads`/`volumes` queries that share their computation) now normalise the asset code before querying: it is trimmed, upper-cased, and `native` maps to `XLM`, so `xlm`, `native` and `XLM` all answer for the stored uppercase code instead of returning an empty 200, and the response `asset` field echoes the normalised code. A `CODE:ISSUER` asset — which these routes, aggregating by bare code across every issuer, cannot honour — is refused with a 400 (GraphQL `INVALID_INPUT`, field `asset`) naming the bare code the route takes, as is an asset that is empty after trimming (#767).
- e149cd2: Start-up no longer leaks a Postgres pool client. The reachability check now
  runs `SELECT 1` on a checked-out client and releases it in a `finally`
  (`checkDatabaseReachable()` in `src/db.ts`), so all `DB_POOL_SIZE` connections
  are available and `db_pool_connections_in_use` can return to zero. An
  unreachable database still fails start-up, with a `postgresql unreachable` log.
- 61c1854: Fix `GET /status`: scope `indexer_state` to the requested network (`?network=`
  / `x-network`, defaulting to `STELLAR_NETWORK`) instead of returning whichever
  chain wrote most recently, and report the answering network and its watched
  pairs in the response.

  The SDEX and AMM ingesters now derive each trade's ledger from the TOID prefix
  of its Horizon id — Horizon sends no `ledger` field on a trade — so price points
  carry a real ledger again and `lastIndexedLedger` is no longer permanently null.
  A malformed id falls back to the last stored ledger, and the batch is deferred
  if no ledger can be established. A new `ingestLagSeconds` field surfaces a
  stalled ingester without Prometheus.

- be3a27d: Reject a `limit` that is not a plain whole number (`10abc`, `2.9`, `1e3`) with a 400 on `/pools`, `/pairs`, `/candles` and `/prices/history`, instead of reading the digits at its start (#765).
- 3cdb4bd: Route all logging through pino (`src/logger.ts`) instead of `console.*`. Every
  module now logs through a component-scoped child logger — `ingester:sdex`,
  `job:aggregate-refresh`, `ws:fanout`, `redis`, `config`, `webhook`,
  `route:price`, … — emitted as a structured `component` field rather than a
  message prefix, so operators can filter by component without regexing text.
  Fastify's request logger is built from the same options, so `req.log` carries
  the same redaction and formatting.

  The level is configurable via `LOG_LEVEL` (default `info`, documented in
  `.env.example`): logs are newline-delimited JSON when `NODE_ENV=production` and
  pretty-printed for humans otherwise. Values of secret-looking environment
  variables (`DATABASE_URL`, `DIRECT_DATABASE_URL`, `REDIS_URL`, and any name
  containing `KEY`/`SECRET`/`TOKEN`/`PASSWORD`) are scrubbed from every
  serialized line, including the password inside a connection string and driver
  error messages that echo it, while request auth headers are redacted via
  pino's `redact`. A test asserts no `console.*` survives in non-test source and
  that a connection string or API key value never reaches the output.

- 00d1dac: Decide SDEX, AMM and backfill trade direction by the base asset's full identity (type, code and issuer) instead of its code alone, so a pair whose sides share a code under different issuers no longer stores inverted prices and swapped volumes when Horizon puts assetB first. Records whose base asset matches neither side of the pair are skipped and logged, pool snapshot reserves are matched the same way, and an issued asset called XLM is no longer treated as native XLM when querying Horizon.
- 18bded8: Typecheck the tests, scripts and examples too, not just `src/`.

  `npm run typecheck` now runs both `tsconfig.json` and a new
  `tsconfig.check.json` (which extends it, sets `noEmit`, and includes `src`,
  `tests`, `scripts` and `examples` except `examples/portfolio-nav`, which has
  its own dependencies), and the CI build job runs it. `npm run build` still
  emits only `src/`.

  The newly covered files had drifted: the Soroswap token-list tests still
  asserted the pre-#329 array return instead of `FetchResult`, the README
  generator listed two endpoint entries twice, and a dozen test files used
  vitest globals without importing them. Those are fixed; the two `@types`
  packages the scripts needed (`ws`, `js-yaml`) are now dev dependencies.

- 29e834a: Config now validates every Soroban contract id it hands out (Soroswap factory,
  Reflector oracle) with `StrKey.isValidContract`. A malformed id no longer boots
  the feature "enabled" and fails on every RPC call: it logs a warning naming the
  env var and disables that feature on that network. Two built-in defaults were
  55 characters and therefore invalid; the testnet Soroswap factory default is
  replaced with the address from Soroswap's published testnet deployment, and the
  mainnet Reflector default is removed, so the oracle stays off until
  `REFLECTOR_CONTRACT_ID_MAINNET` is set. `.env.example` and the deploy docs are
  updated.
- 789b054: `GET /volumes/:asset` now filters `price_points` by network instead of summing
  testnet and mainnet volume together. It accepts `?network=testnet|mainnet`
  (default: the active network), returns 400 for any other value, and echoes the
  resolved `network` in the response body.
- 0002587: Give every `/ws` refusal a consistent error frame and a meaningful close code.

  Refused websocket connections previously sent five differently shaped error
  frames — some with no `code`, some with no `status` — and then closed with no
  code at all, which clients see as 1005 ("no status code"). Every refusal now
  sends `{ type: 'error', code, status, message }`, with `code` drawn from the
  same `ERROR_CODES` set the HTTP API emits (`bad_network`, `unsupported`,
  `payment_required`, `payment_invalid`, `internal_error`), `requirements` kept
  on the 402 `payment_required` frame, and only the generic message plus
  `correlationId` on `internal_error`. The socket then closes with a documented
  private-use code (4001–4007, one per refusal) and the error code as the close
  reason, so a client can tell refusals apart from the close alone. A network
  with no x402 payment address while the other network has one is now refused
  as `unsupported`, matching the HTTP payment gate; when x402 is configured for
  no network at all, streaming stays free as before. The two refusals of the
  `pairs` query parameter, `unknown_pair` and `too_many_pairs`, work the same way.

- d3a7ea0: `/ws` checks the `pairs` parameter before it takes a payment. A client that paid and named an unknown pair, or more than 32 pairs, was refused after its payment had been settled.
- dca5ff3: Add `docs/x402-conformance.md`: a conformance baseline for the public `x402.org`
  facilitator on `stellar:testnet`, established by settling a real payment through
  it with an unmodified `@stellar/stellar-sdk` client and feeding it deliberately
  bad input. Records `/supported` verbatim, a settled transaction hash, a
  reason-per-rejection table, and five divergences between the reference
  implementation's advertised and actual behaviour. This is the baseline the Lens
  facilitator (#124, #125, #126) is measured against.
- 94bd8ea: Add an end-to-end test for the successful x402 402 payment loop (#423). Drives the real
  `@x402/fetch` transport against a stubbed resource + fake facilitator, signing a real Soroban
  `transfer` with `@stellar/stellar-sdk` using throwaway testnet keys. Asserts on what was signed —
  amount, destination and network passphrase (valid on testnet, invalid on mainnet) — not just the
  response body, and covers the failure branches: amount above maxPrice refused before submitting,
  a network the client is not registered for, and an expired signature that the facilitator rejects.

## 0.2.0

### Minor Changes

- bbe48e4: Add `/prices/history` endpoint backed by 1-minute price snapshots. A new `price_snapshots` table is appended to every minute by a snapshot ingester, queryable over a `[from, to]` window with optional `5m`/`1h` aggregation. A retention job prunes snapshots older than 30 days.

### Patch Changes

- 5a68745: Adopt changesets for versioning and release notes. Adds `@changesets/cli`, a release GitHub Actions workflow that opens a "Version Packages" PR for pending changesets and tags releases on merge, and contributor docs for the workflow.

All notable changes to Lens are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- CI pipeline (`.github/workflows/ci.yml`) running Prisma generate, typecheck, and build on every PR
- Contributor documentation, issue templates, PR template
- This changelog

## [0.1.0] — 2025 initial deployment

### Added

- Fastify REST API with `GET /price/:assetA/:assetB`, `GET /status`, `GET /pools`
- GraphQL endpoint via Mercurius
- SDEX trade ingestion with checkpoint tracking
- AMM pool snapshot ingestion
- Best-route price calculation across SDEX and AMM
- x402 micropayment gating via `@x402/stellar`
- Prisma schema for price points, pools, and checkpoints
- BullMQ aggregate refresh worker (optional, requires Redis)
- Supabase Postgres support with scoped SSL handling
- Deployed on Render at https://lens-ldtu.onrender.com

### Fixed

- `bestRoute.ts` AMM lookup — was using broken `code:code` join format; now queries via `pool_id`
- Prisma binary target on Render (`debian-openssl-3.0.x`)
- Supabase SSL cert error (scoped to supabase.com hosts)
- BullMQ blocking startup — wrapped in try/catch, ingesters auto-restart

[Unreleased]: https://github.com/Miracle656/Lens/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/Miracle656/Lens/releases/tag/v0.1.0
