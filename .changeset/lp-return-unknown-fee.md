---
'lens': patch
---

Report an unknown pool fee return as `null` instead of `0%` (#782). `estimatedLpReturns` previously coerced a missing `fee_bp` to `0` via `Number(null) || 0`, so a pool whose fee is unknown was shown as earning exactly `0%` fee return. Now a missing or impossible fee (not a number, negative, or above 10,000 basis points) yields `null`, matching the route's documented rule that anything missing or unusable is unknown, never zero.
