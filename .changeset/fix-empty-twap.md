---
'lens': patch
---

Return null and mark TWAP stale when no usable observation exists. Mark carry-in-only windows stale while retaining their carried price. Consumers must handle a nullable TWAP in both decimal formats.
