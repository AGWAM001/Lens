---
'lens': patch
---

Start the `price_points` roll-up/prune job from `src/index.ts` behind the new off-by-default `PRICE_POINTS_RETENTION_ENABLED` setting, with the same Redis-down in-process fallback as the other retention jobs. Partition maintenance now drops an expired partition only when it holds no raw rows (otherwise it is retained and logged), and `PRICE_POINTS_RETENTION_DAYS` is parsed and validated once, shared by both jobs, rejecting non-positive values at start-up. The roll-up SQL is unchanged.
