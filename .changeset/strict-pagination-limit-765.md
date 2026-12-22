---
'lens': patch
---

Reject a `limit` that is not a plain whole number (`10abc`, `2.9`, `1e3`) with a 400 on `/pools`, `/pairs`, `/candles` and `/prices/history`, instead of reading the digits at its start (#765).
