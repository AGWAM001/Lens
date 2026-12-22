# SEP-40 oracle contract

Lens's on-chain price feed. Implements the SEP-40 `PriceFeedTrait` read surface
(`base`, `assets`, `decimals`, `resolution`, `price`, `prices`, `lastprice`) plus
one provider-side write, `report`, which the Lens publisher in `src/publish/` is
the only caller of.

Beyond SEP-40, `admin()` and `publisher()` expose who may administer and write
to the feed, each as `Option<Address>`: `admin()` is `None` before
`initialize`, and `publisher()` is `None` until `set_publisher` has been
called. The publisher getter deliberately has no fallback — even though
`report` falls back to the admin when no publisher is set, `publisher()`
returns `None` in that state rather than the admin address, so an explicitly
configured hot key can be told apart from the fallback. Admin changes are
also on the record as events, in the same topic shape as `report`'s:
`("lens_oracle", "set_publisher")` carrying the new publisher address, and
`("lens_oracle", "upgrade")` carrying the new WASM hash.

```bash
cargo test --lib                                  # 26 tests, no network needed
cargo build --release --target wasm32v1-none      # target/wasm32v1-none/release/lens_sep40_oracle.wasm
```

Deploying, initializing, the publication policy and the key-handling rules are in
[`../../docs/sep40-oracle-publisher.md`](../../docs/sep40-oracle-publisher.md).

There is no published contract id for this crate: the feed exists once an
operator deploys it, and the id they get is the one that goes in
`SEP40_CONTRACT_ID_TESTNET` / `SEP40_CONTRACT_ID_MAINNET`.
