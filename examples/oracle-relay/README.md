# Oracle Relay Example

This example shows the smallest useful shape for issue #65:

- a Soroban contract that stores the latest price as a string
- a Node relay that reads Lens REST prices on an interval and writes the latest value on chain

## Files

- `contract/src/lib.rs` contains the contract logic
- `contract/Cargo.toml` defines the Soroban contract package
- `relay.ts` runs the polling relay

## Environment

Set these variables before running the relay. Two are required; the others have a default.

| Variable | Default | Meaning |
| --- | --- | --- |
| `ORACLE_RELAY_API_URL` | `http://localhost:3002` | The Lens server to read the price from. |
| `ORACLE_RELAY_CONTRACT_ID` | none, required | The oracle contract to write to. |
| `ORACLE_RELAY_SOURCE_SECRET` | none, required | The secret key of the account that signs and pays for each write. Keep it out of the repository. |
| `ORACLE_RELAY_ASSET_A` | `XLM` | The first asset of the pair. |
| `ORACLE_RELAY_ASSET_B` | `USDC` | The second asset of the pair. |
| `ORACLE_RELAY_INTERVAL_MS` | `60000` | The time between two updates, in milliseconds. |
| `ORACLE_RELAY_RPC_URL` | `https://soroban-testnet.stellar.org` | The Soroban RPC server the contract is reached through. |
| `ORACLE_RELAY_NETWORK_PASSPHRASE` | `Test SDF Network ; September 2015` | The passphrase of the network the contract is on. |

The last two default to testnet. For another network, set both: a transaction
signed with the passphrase of one network is refused by the RPC server of another.

## Run

```bash
npm run oracle:relay
```

The relay supports `--help` for usage and `--once` for a single update cycle.

## When Lens has no price

For a watched pair without any trade or pool price, Lens answers 200 with
`price: 0`. The relay does not write that. It refuses any price that is not a
finite number above 0, with an error that names the pair.

- In the loop, the refusal is logged, nothing is written, and the relay asks
  again at the next interval.
- With `--once`, the relay ends with the error and a non-zero exit code.

The relay asks Lens for exact decimal text (`X-Decimal-Format: string`), so a
very small price such as `0.00000001` is written as it is and is not rounded
to `0.0000000`.
