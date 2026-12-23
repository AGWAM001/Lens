# Bazaar MCP Server Example

This directory contains two runnable examples that expose the Lens Bazaar
catalog as a [Model Context Protocol](https://modelcontextprotocol.io)
(MCP) server:

| Command | File | What it does |
|---|---|---|
| `npm run mcp:server` | `run.ts` | Starts the Bazaar MCP server. It serves over stdio by default, or over streamable HTTP when `MCP_TRANSPORT=http`. It can sign x402 payment challenges with a Stellar secret key for testnet and, only after an explicit opt-in, for mainnet. |
| `npm run mcp:agent` | `agent.ts` | Starts a mock Bazaar API on `http://localhost:3000`, spawns the MCP server as a child process, lists its tools and resources, then calls `lens_get_price`, `bazaar_search` and `paid_call`. See "What the agent example actually prints" below: with the server as `run.ts` wires it today, those three calls end in deterministic refusals, and the output says why. |

Neither command requires a secret key to start. With no keys at all the
server still starts, read-only tools and resources work, and `paid_call`
cannot pay.

## ⚠️ Warning: this can sign with a real mainnet key

If `MCP_AGENT_SECRET_KEY_MAINNET` is set **and** mainnet is opted in with
`MCP_ENABLE_MAINNET=true` (or its alias `MCP_ALLOW_MAINNET=true`, or the
`--allow-mainnet` flag), the server builds a signer for `stellar:pubnet`
(mainnet). Any payment the server signs then spends **real funds** from the
account that key controls — there is no sandbox, no dry-run, and no
confirmation prompt. The mainnet key is optional, and on its own it does
nothing: without the opt-in it is ignored and the server logs that mainnet
is not enabled.

**Do not run these commands with a funded mainnet key until you have read
the "Safe way to try it first" section below.**

Two spend limits bound what a paid call can cost, on either network:

- **Per call:** `MCP_MAX_PAYMENT_PRICE`, default `$1.00`. A call priced
  above this is refused before any money moves.
- **Per UTC day:** `MCP_DAILY_SPEND_CEILING`, default `$10.00`. The running
  total is kept in `MCP_SPEND_STATE_FILE` (default
  `~/.lens-mcp/spend-state.json`) so a restart does not refill the budget,
  and it resets at 00:00 UTC. Once a further call's worst case no longer
  fits in what is left, `paid_call` is refused with `ERR_BUDGET_EXCEEDED`
  before any payment is attempted.

On top of both limits, `paid_call` may only pay origins the operator
allow-listed in `MCP_PAID_CALL_ALLOWED_HOSTS`. **An empty allow-list —
which is the default — refuses every paid call** with
`ERR_HOST_NOT_ALLOWED`, before any request is sent. The allow-list is
server configuration; a tool argument, a URL, or text an agent has read
cannot widen it.

## Configuration

`run.ts` loads `.env` with `dotenv`, so these can live there instead of in
your shell history or a shared client config. Every variable the example
reads is in this one table; the defaults are taken from `run.ts`,
`src/mcp/config.ts` and the modules they call.

| Variable | Default when unset | What it does |
|---|---|---|
| `MCP_AGENT_SECRET_KEY_TESTNET` | Unset: no testnet signer | Stellar secret key used to sign payments on `stellar:testnet`. Only this key is needed to try payment tools on testnet. |
| `MCP_AGENT_SECRET_KEY_MAINNET` | Unset: no mainnet signer | Stellar secret key used to sign payments on `stellar:pubnet` (mainnet) — **real money**. Ignored unless mainnet is opted in (next two rows). |
| `MCP_ENABLE_MAINNET` | `false` (anything other than the exact value `true` counts as off) | Set to `true` to opt in to signing mainnet payments with real funds. The `--allow-mainnet` command-line flag does the same. |
| `MCP_ALLOW_MAINNET` | `false` (anything other than the exact value `true` counts as off) | Alias for `MCP_ENABLE_MAINNET`; either one set to `true` opts in. |
| `MCP_MAX_PAYMENT_PRICE` | `$1.00` | Maximum price the server will pay for a single request. |
| `MCP_DAILY_SPEND_CEILING` | `$10.00` | Cumulative ceiling on paid calls in one UTC day. Must be at least the per-call cap, or the server refuses to start. |
| `MCP_SPEND_STATE_FILE` | `~/.lens-mcp/spend-state.json` | Where the day's running spend total is kept, so it survives a restart. If the file cannot be read or written, paid calls are refused (fail closed). |
| `MCP_PAYMENT_LEDGER_FILE` | `~/.lens-mcp/payments.jsonl` | Where the payment audit trail is appended, one JSON record per paid call. It records where money went, never the key that signed it. If it cannot be written, paid calls are refused (fail closed). |
| `MCP_PAID_CALL_ALLOWED_HOSTS` | Empty: **every paid call is refused** | Comma-separated allow-list of origins `paid_call` may pay, for example `https://<your-bazaar-host>` or `localhost:3000`. An entry with no scheme matches both `http` and `https`; an entry with a path only allows that path and what sits under it. Entries that cannot be understood are ignored and logged at startup. |
| `MCP_METRIC_HOSTS` | Empty: every spend series is labelled `host="unknown"` | Comma-separated hosts allowed to become the `host` label of the Prometheus spend metrics. Hosts outside the list are reported as `unknown`; the audit file always keeps the real host. |
| `MCP_METRIC_NETWORKS` | `stellar:testnet,stellar:pubnet` | Comma-separated network ids allowed to become the `network` label of the spend metrics. Setting it to an empty value reports every network as `unknown`. |
| `MCP_TRANSPORT` | `stdio` (an empty value also means `stdio`) | `stdio` serves a client that spawns this process on the same machine. `http` serves streamable HTTP for remote clients. Any other value makes the server exit with an error before a signer is built. |
| `MCP_HTTP_AUTH_TOKEN` | Unset | Bearer token every HTTP request must carry. **Required when `MCP_TRANSPORT=http`** — without it the server refuses to start rather than serve an unauthenticated server that can spend. Not used on stdio. Treat it as a credential and never put it in a URL. |
| `MCP_HTTP_HOST` | `127.0.0.1` | Bind address for the HTTP transport. Only used when `MCP_TRANSPORT=http`. Reachability beyond loopback is only safe behind a TLS-terminating reverse proxy. |
| `MCP_HTTP_PORT` | `3003` | Port for the HTTP transport, an integer from 0 to 65535. Only used when `MCP_TRANSPORT=http`. |
| `MCP_HTTP_PATH` | `/mcp` | Path the HTTP transport answers MCP requests on. A missing leading slash is added and a trailing slash is dropped; a query string, fragment or whitespace makes the server exit with an error. Only used when `MCP_TRANSPORT=http`. The spend metrics are served at the fixed path `/metrics` on the same port, behind the same bearer token; that path is not configurable. |
| `MCP_OPENAPI_PATH` | The `openapi.json` at the repo root | Path to the OpenAPI document served by the `lens://openapi.json` resource. Set it only when the document lives elsewhere, for example mounted separately in a container. |
| `MCP_MAX_RESULT_BYTES` | `16384` (clamped to 1024–1048576) | Maximum size, in bytes, of one tool result handed back to the agent. Truncated results say so in the payload. |
| `MCP_MAX_UPSTREAM_BYTES` | `262144` (clamped to 4096–8388608) | Maximum bytes read from a single upstream response body before the read is cut off. |
| `MCP_DEFAULT_PAGE_LIMIT` | `50` (clamped to 1–200) | Page size for collection results, such as `bazaar_search`, when the caller gives no `limit`. |
| `MCP_MAX_PAGE_LIMIT` | `200` (clamped to 1–1000) | The most items a caller may ask for in one page; a larger ask is clamped, not honoured. |

The server starts under any of these key configurations:

- **Read-only (no keys):** the server starts, the read-only tools and
  resources below work, and `paid_call` cannot pay. The startup log says
  so explicitly.
- **Testnet only** (recommended): set `MCP_AGENT_SECRET_KEY_TESTNET`. The
  server signs only on testnet.
- **Mainnet opt-in:** requires both `MCP_AGENT_SECRET_KEY_MAINNET` and
  `MCP_ENABLE_MAINNET=true` (or the alias or flag above). The server logs
  an explicit warning at startup that real funds are reachable. A mainnet
  key without the opt-in is ignored, with a log line saying how to opt in.

One setting outside the table also affects `bazaar_search`:
`OUTBOUND_ALLOWED_HOSTS` (empty by default) can narrow which public hosts
discovery may reach. It can never re-open a private, loopback, link-local
or metadata address — those are always refused, which is why searching the
agent example's mock API on `localhost` fails with `ERR_URL_BLOCKED` (see
below). `paid_call` is governed by its own allow-list instead, so it can
pay a loopback origin the operator explicitly listed.

## Safe way to try it first

1. Create a fresh testnet account and fund it via [friendbot](https://docs.stellar.org/create-account) so it holds testnet XLM. Set `MCP_AGENT_SECRET_KEY_TESTNET` to that testnet secret.
2. Leave `MCP_AGENT_SECRET_KEY_MAINNET` unset, and leave `MCP_ENABLE_MAINNET` and `MCP_ALLOW_MAINNET` unset. You do **not** need a mainnet key to run on testnet.
3. Allow-list only the origins you mean to pay, for example `MCP_PAID_CALL_ALLOWED_HOSTS=localhost:3000` for the agent example's mock. Remember the default empty list refuses every paid call.
4. Leave `MCP_MAX_PAYMENT_PRICE` at its default `$1.00` and `MCP_DAILY_SPEND_CEILING` at its default `$10.00`, or lower them.
5. If you ever test on mainnet, opt in explicitly with `MCP_ENABLE_MAINNET=true` and fund the account only with what you are willing to lose.

Never log, echo, print, or commit a real secret key. This README shows env
var names and `<your-testnet-secret-key>` style placeholders only; it never
shows a key value, a real account address or a real host.

## Tools

The server can advertise ten tools. Which ones a given process actually
advertises depends on what its host wired up, so the last column matters:

| Tool | What it does | Spends? | When it appears |
|---|---|---|---|
| `bazaar_search` | Searches a Bazaar node's discovery endpoint. Takes `url` (the base URL of the Bazaar API, not a resource path), an optional `query`, and optional `limit`/`offset` paging. Returns a bounded page of discoverable resources. Private and loopback targets are refused with `ERR_URL_BLOCKED`. | No | Always |
| `paid_call` | Makes a paid API call to a Bazaar resource, handling the x402 `402 → sign → retry` loop automatically. Takes `url` (the full URL of the resource) and an optional `method` (`GET` by default; also `POST`, `PUT`, `DELETE`, `PATCH`, `HEAD`, `OPTIONS`). Only allow-listed origins are paid; anything else is refused with `ERR_HOST_NOT_ALLOWED` before a request is sent, and both spend limits above apply. | **Yes — it signs with a real Stellar key** | Always advertised, but it can only pay when a signing key is configured for the seller's network and the origin is allow-listed |
| `payment_budget` | Reports the per-call cap, the daily ceiling, what has been spent today, what is left, and the recorded spend from the audit ledger. Takes no arguments. | No | Whenever a spend budget is configured. `run.ts` always configures one, so the example always advertises it |
| `lens_get_price` | Lens's own aggregated price for one watched pair. Takes `assetA` and `assetB` (`CODE`, `CODE:ISSUER`, or `native` for lumens) and an optional `network` (`testnet` or `mainnet`). | No | Only when the host supplies Lens price data. `run.ts` does not, so the example does not advertise it; calling it anyway returns `ERR_INTERNAL_FAILURE` saying no price source is configured |
| `lens_quote` | What one order of a caller-named size would cost: best route, order-book depth and price-impact ladder in one answer. Takes `assetA`, `assetB`, a required `amount`, and an optional `network`. | No | Only when the host supplies Lens quote data. `run.ts` does not, so the example does not advertise it |
| `lens_list_pairs` | Lists the pairs watched on one network, one bounded page at a time, each with its latest price and the issuer of both assets in full. Takes an optional `network`, `limit` and `cursor`. | No | Only when the host supplies Lens data. `run.ts` does not, so the example does not advertise it |
| `lens_get_pools` | Lists AMM pools with their newest reserves, spot price and fee. Takes an optional `network`, `limit` and `cursor`. | No | Only when the host supplies Lens data. `run.ts` does not, so the example does not advertise it |
| `lens_screen_pairs` | Ranks watched pairs by volume, 24h change, price or liquidity, with filters for each. Takes an optional `network`, `limit`, `cursor` and filter arguments. | No | Only when the host supplies Lens data. `run.ts` does not, so the example does not advertise it |
| `lens_get_volumes` | How much of one asset was traded, per venue, with the share of each venue and how concentrated the trading is. Takes a required `asset` (a bare code such as `XLM` or `USDC`, not `CODE:ISSUER`; the answer covers every issuer of that code), an optional `window` (`24h`, `7d` or `30d`; `24h` by default) and an optional `network` (`testnet` or `mainnet`). | No | Only when the host supplies Lens market data. `run.ts` does not, so the example does not advertise it |
| `lens_get_spreads` | How tight the market of one asset is, per venue and pair, tightest first. The spread is the range of traded prices in the window, not the gap at the top of an order book. Takes a required `asset` (a bare code such as `XLM` or `USDC`, not `CODE:ISSUER`), an optional `window` (`5m`, `15m`, `1h` or `24h`; `5m` by default) and an optional `network`. | No | Only when the host supplies Lens market data. `run.ts` does not, so the example does not advertise it |

So a client connected to `npm run mcp:server` as shipped sees exactly three
tools: `bazaar_search`, `paid_call` and `payment_budget`. The seven `lens_*`
tools appear in a host process that passes Lens's own data into
`BazaarMcpServer` (see `src/mcp/server.ts`); the tool list, schemas and
error codes are the same over stdio and HTTP.

The server also advertises four read-only resources, which the agent
example lists: `lens://pairs`, `lens://venues`, `lens://openapi.json` and
`lens://status`. Each reports a content-hash version, so a client can tell
whether a copy it cached is still current.

## Worked example: start the server

Prerequisites:

- Node.js installed
- Dependencies installed at the repo root (`npm ci`)
- For a paid call: a testnet secret key set (see "Safe way to try it
  first" above) and the origin you mean to pay in
  `MCP_PAID_CALL_ALLOWED_HOSTS`. Neither is needed just to start the server
  and use the read-only tools.

```bash
export MCP_AGENT_SECRET_KEY_TESTNET=<your-testnet-secret-key>
export MCP_PAID_CALL_ALLOWED_HOSTS=localhost:3000
npm run mcp:server
```

The server logs to stderr (stdout carries the MCP protocol on stdio). With
the settings above, the startup log is:

```
[mcp-server] Agent configured for: stellar:testnet
[mcp-server] Spend limits: Payments are capped per call at $1.00 and cumulatively at $10.00 per UTC day (<today>, resetting at <tomorrow>T00:00:00.000Z). Recorded spend so far today: $0.00; remaining: $10.00. A call that cannot fit its per-call maximum inside the remaining budget is refused with ERR_BUDGET_EXCEEDED before any payment is attempted.
[mcp-server] Payment audit trail: ~/.lens-mcp/payments.jsonl
[mcp-server] Spend metric labels — host: every value is reported as unknown; network: stellar:testnet, stellar:pubnet
[mcp-server] MCP_METRIC_HOSTS is empty, so every spend series is labelled host="unknown". Set it to the nodes this agent pays to get per-host spend.
[mcp-server] paid_call may pay these allow-listed origins: localhost:3000
[mcp-server] Starting Bazaar MCP server on stdio...
[mcp-server] stdio serves no HTTP listener, so the spend metrics of this process cannot be scraped; read the running total with the payment_budget tool or from the audit file above.
```

The dates, the spend figures and the audit-trail path reflect your machine
and what you have already spent today; the shape of the lines is what the
server prints. Two lines change with configuration and are worth reading
before you trust a run:

- With no keys, the first line is replaced by
  `[mcp-server] No payment signing keys configured. Running in read-only mode; paid_call will refuse.`
  followed by
  `[mcp-server] Running without payment keys. Only read-only operations are permitted.`
  With mainnet opted in, a warning that real funds are reachable is logged
  and the configured networks list includes `stellar:pubnet`.
- With `MCP_PAID_CALL_ALLOWED_HOSTS` unset, the allow-list line reads
  `[mcp-server] paid_call allow-list is empty: every paid call will be refused. Set MCP_PAID_CALL_ALLOWED_HOSTS to allow hosts.`

With `MCP_TRANSPORT=http` and `MCP_HTTP_AUTH_TOKEN` set, the last two lines
instead announce the HTTP listener, that bearer authentication is required
for every request, and where the spend metrics can be scraped.

## What the agent example actually prints

`npm run mcp:agent` needs no settings of its own: it starts the mock API,
spawns `run.ts` as a child process, and sets
`MCP_PAID_CALL_ALLOWED_HOSTS=localhost:3000` for that child unless you
already set the variable yourself. Any keys in your environment are passed
through to the child, so the warning at the top of this page applies to it
too.

Its output (shortened; the status resource and version hash differ per run)
is:

```
[mock-server] Started mock Bazaar API on http://localhost:3000
[agent] Starting MCP server child process...
[agent] Connected to Bazaar MCP server.
[agent] Available tools: bazaar_search, paid_call, payment_budget
[agent] Available resources: lens://pairs, lens://venues, lens://openapi.json, lens://status
[agent] lens://status: {"serverName":"lens-mcp-server",...}
[agent] version: sha256:<hash>

[agent] 0. Asking Lens directly for a price...
[agent] lens_get_price refused: lens_get_price is not available: this server has no Lens price source configured.

[agent] 1. Discovering resources at http://localhost:3000...
[agent] Executing tool: bazaar_search
[agent] Search failed. Code: ERR_URL_BLOCKED

[agent] 2. Making a paid call to http://localhost:3000/api/v1/price...
[agent] Executing tool: paid_call
[agent] The MCP server will handle the 402 loop automatically...
[agent] Paid call failed with deterministic code: ERR_INTERNAL_FAILURE
[agent] Reason: Failed to parse payment requirements: Invalid payment required response

[agent] End to end demonstration complete.
```

Each refusal is the current code behaving as written, not a setup mistake:

- `lens_get_price` is not wired up by `run.ts`, so the call is refused
  rather than answered with a made-up price.
- `bazaar_search` refuses the mock's loopback address: discovery targets
  must be public hosts, and no setting re-opens a loopback target.
- The mock answers `402` with an L402 challenge, not an x402 payment
  requirement the server can sign, so `paid_call` fails deterministically
  instead of paying. Point `paid_call` at a real x402-gated resource on an
  allow-listed origin, with a funded testnet key, to see a payment settle.

The child's own startup log (the lines from the previous section, with
`localhost:3000` as the allow-listed origin) is printed to stderr alongside
this output.

### Standalone client example

You can also connect your own MCP client to the server. This TypeScript
example connects via stdio, lists the tools the example server advertises,
and calls `bazaar_search` and `paid_call`. It is runnable as written once
you replace the two placeholders: a public Bazaar base URL for the search
(a loopback URL is refused with `ERR_URL_BLOCKED`), and the paid resource
URL, whose origin must be the one named in
`MCP_PAID_CALL_ALLOWED_HOSTS`. The paid call also needs a funded signing
key for the seller's network — a testnet key for a testnet resource.

```typescript
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

function firstText(result: unknown): string {
  const blocks = (result as { content?: unknown } | null | undefined)?.content;
  if (!Array.isArray(blocks) || blocks.length === 0) {
    throw new Error('tool result has no content');
  }
  const first = blocks[0] as { text?: unknown };
  if (typeof first.text !== 'string') {
    throw new Error('tool result has no text content');
  }
  return first.text;
}

async function main() {
  const transport = new StdioClientTransport({
    command: process.platform === 'win32' ? 'npx.cmd' : 'npx',
    args: ['tsx', 'examples/mcp-server/run.ts'],
    env: {
      ...process.env as Record<string, string>,
      // paid_call refuses every origin that is not allow-listed, and an
      // empty allow-list refuses them all. Name the origin you will pay.
      MCP_PAID_CALL_ALLOWED_HOSTS: 'https://<your-bazaar-host>',
      MCP_AGENT_SECRET_KEY_TESTNET: '<your-testnet-secret-key>',
    },
  });

  const client = new Client(
    { name: 'bazaar-client-example', version: '1.0.0' },
    { capabilities: {} },
  );

  await client.connect(transport);

  const tools = await client.listTools();
  console.log('Available tools:', tools.tools.map((t) => t.name).join(', '));

  // 1. Search for resources on a public Bazaar node
  const search = await client.callTool({
    name: 'bazaar_search',
    arguments: { url: 'https://<your-bazaar-host>', query: 'XLM price' },
  });
  console.log('Search:', firstText(search));

  // 2. Make a paid call to an allow-listed resource
  const paid = await client.callTool({
    name: 'paid_call',
    arguments: { url: 'https://<your-bazaar-host>/api/v1/price' },
  });
  console.log('Paid call:', firstText(paid));

  await client.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
```

Run it with `npx tsx <file>` from the repo root. The server process is
spawned automatically by the transport, with the environment above; put
real values in your own environment or `.env` rather than committing them
in the file. Check `isError` on each result before acting on it — a refused
call returns a structured error (next section), not a result.

## Error codes

Failures return deterministic, machine-readable codes. These are all the
codes declared in `src/mcp/codes.ts`:

| Code | Meaning |
|---|---|
| `ERR_PAYMENT_REJECTED` | Payment was required but rejected or failed, or no signing key is configured for the seller's network |
| `ERR_INSUFFICIENT_BALANCE` | The signing account lacks the balance to pay |
| `ERR_MISSING_TRUSTLINE` | Missing trustline for the required asset |
| `ERR_EXPIRED_AUTHORISATION` | The transaction signature expired, or was not authorised, before submission |
| `ERR_SERVICE_UNREACHABLE` | The Bazaar service or Lens's own data could not be reached; retrying may succeed |
| `ERR_NO_RESULTS` | The search or price lookup returned no results |
| `ERR_BAD_REQUEST` | The request arguments were invalid, or the resource answered with a non-402 error status |
| `ERR_INVALID_ASSET` | The asset named in a Lens price or quote call is not a valid asset |
| `ERR_PAIR_NOT_WATCHED` | The pair named in a Lens price or quote call is not watched on that network |
| `ERR_ASSET_ISSUER_MISMATCH` | The asset code is watched, but under a different issuer than the one named |
| `ERR_BUDGET_EXCEEDED` | The call's worst case no longer fits in today's remaining spend budget; no payment was attempted |
| `ERR_UNAUTHORIZED` | An HTTP request arrived without a valid bearer token; refused before any tool ran |
| `ERR_RESPONSE_TOO_LARGE` | The upstream response was larger than the server will read or hand to an agent; retry with a smaller page |
| `ERR_URL_BLOCKED` | The discovery target resolves somewhere the server will never fetch (private, loopback, link-local or metadata) |
| `ERR_HOST_NOT_ALLOWED` | The `paid_call` origin is not on the operator's allow-list — including when the list is empty — or the URL is not a payable http(s) URL; no request was sent and no payment was made |
| `ERR_UNKNOWN_TOOL` | The tool name is not one this server knows |
| `ERR_INTERNAL_FAILURE` | An unknown error occurred, a Lens tool was called on a server with no Lens data source configured, or the payment audit trail could not be written |

An agent is the least able caller to notice a wrong answer: the server
prefers returning a structured error over guessing a best-effort result, so
always check `isError` before acting on a tool response.

## Related

- MCP server implementation: [`src/mcp/server.ts`](../../src/mcp/server.ts)
- Transport and HTTP configuration: [`src/mcp/config.ts`](../../src/mcp/config.ts)
- Error codes: [`src/mcp/codes.ts`](../../src/mcp/codes.ts)
- Tests: [`tests/mcp.test.ts`](../../tests/mcp.test.ts)
- Repo README MCP section: [`README.md`](../../README.md#mcp-server)
