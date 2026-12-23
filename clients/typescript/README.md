# `@divinity-labs/lens-client`

Typed TypeScript client for the [Lens](https://github.com/Divinity-Labs/Lens) Stellar price API, generated from `openapi.yaml` using `openapi-typescript` and `openapi-fetch`.

## Install

Build and pack the tarball from the root of the Lens repository, after `npm ci`:

```bash
npm --prefix clients/typescript run build
(cd clients/typescript && npm pack)
```

`npm pack` packs the folder it is run in, and `--prefix` does not change that,
so the second command has to run inside `clients/typescript`. It creates
`clients/typescript/divinity-labs-lens-client-0.2.0.tgz`.

Then install that tarball into your project:

```bash
npm install /path/to/Lens/clients/typescript/divinity-labs-lens-client-0.2.0.tgz
```

## Usage

Create a client and make a typed request:

```typescript
import { createLensClient } from "@divinity-labs/lens-client";

const client = createLensClient({ baseUrl: "http://localhost:3002" });

const { data, error } = await client.GET("/v1/price/{assetA}/{assetB}", {
  params: { path: { assetA: "XLM", assetB: "USDC" } },
});

if (error) {
  throw new Error(`Request failed: ${JSON.stringify(error)}`);
}

console.log(`XLM/USDC vwap1h: ${data.vwap1h}`);
```

## Options

`createLensClient` takes one object. Every option can be left out.

| Option | What it does | Default |
| --- | --- | --- |
| `baseUrl` | The address of the Lens server. | `http://localhost:3002` |
| `apiKey` | An API key issued through the admin API. It is sent with every call as `Authorization: Bearer <key>`. | none: no `Authorization` header is sent |
| `payment` | An x402 payment proof (base64 encoded JSON). It is sent with every call as the `X-PAYMENT` header. | none: no `X-PAYMENT` header is sent |
| `network` | `testnet` or `mainnet`. It is added to every call as the `network` query parameter. | none: the server answers from its own default network |

A value set on a single call wins over these defaults:

- a call that sets its own `Authorization` or `X-PAYMENT` header keeps it, and `apiKey` or `payment` is not used for that call;
- a call that sets `network` in `params.query` keeps it.

`headers` (sent with every call) and `fetch` (your own fetch function) are accepted too.

A Lens server asks for an API key unless it was started with
`REQUIRE_API_KEY=false`. Without `apiKey`, every route that is not public is
refused with a 401.

### With an API key, on mainnet

Read the key from the environment. Do not write it in your code.

```typescript
import { createLensClient } from "@divinity-labs/lens-client";

const client = createLensClient({
  baseUrl: "https://lens.example.com",
  apiKey: process.env.LENS_API_KEY,
  network: "mainnet",
});

// Sent as GET /v1/price/XLM/USDC?network=mainnet
// with the header Authorization: Bearer <your key>.
const { data, error } = await client.GET("/v1/price/{assetA}/{assetB}", {
  params: { path: { assetA: "XLM", assetB: "USDC" } },
});

// One call on testnet: the network set here wins over the default above.
const testnet = await client.GET("/v1/price/{assetA}/{assetB}", {
  params: { path: { assetA: "XLM", assetB: "USDC" }, query: { network: "testnet" } },
});
```
