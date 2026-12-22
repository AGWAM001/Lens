---
'lens': patch
---

Fix the one-minute snapshot volume window (#637): volume is now summed over
the minute that has closed, `[ts - 1 minute, ts)`, instead of the minute that
has only just begun, so `price_snapshots.volume` is no longer close to zero
for every row.
