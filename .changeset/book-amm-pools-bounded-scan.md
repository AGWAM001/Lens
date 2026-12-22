---
'lens': patch
---

`GET /book` no longer reads every snapshot a pool ever had to find the newest
one. Pool ids are discovered from a bounded slice of AMM price points (the
last 7 days, plus the newest 1000 points so a pair that has gone entirely
quiet is still found), and each pool's newest snapshot is one `LIMIT 1` index
probe, so cost depends on the number of pools, not the length of history.
Response shape is unchanged. A single pool with no AMM price point for over
7 days while other pools of the pair stay busy drops out of the synthetic
levels until it trades or its reserves move again.
