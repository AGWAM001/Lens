---
'lens': minor
---

`sources` on the aggregated price now counts distinct primary venues instead of pools (#649). Two pools on one venue are one source, and a venue whose rows carry no pool id counts as itself rather than being filed under "sdex". Aggregator venues (Aquarius, DeFindex) do not count toward `sources` or confidence at all: they re-report other venues' liquidity, so counting one alongside the primaries it routes through would manufacture independence that is not there. The count stays scoped to the healthy on-chain venues that feed the price, so a centralized-exchange row still cannot raise confidence in a price it did not contribute to. The field name and type are unchanged; what the number means is not — a pair seen only on one AMM with two pools drops from `sources: 2` (and possible `confidence: "high"`) to `sources: 1`, and SDEX plus another primary venue is now the two sources high confidence requires. The rule is documented in `docs/data-quality.md`.
