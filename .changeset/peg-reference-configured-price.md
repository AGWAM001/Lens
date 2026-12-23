---
'lens': patch
---

`/pegs` and `/snapshot` no longer measure a stablecoin against an asset that the operator configured at a price other than 1. A configured peg now decides alone whether an asset is a one-unit reference; the built-in list is only read when no configured peg matches. With `USDY=USD:1.05` configured, USDC was reported about 5% off its peg through a USDC/USDY pair.
