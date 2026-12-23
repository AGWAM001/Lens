---
'lens': patch
---

`formatPrice` now returns `null` for text that is empty or has only spaces. It used to return 0, so a missing price could be reported as a price of 0.
