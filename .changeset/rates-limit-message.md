---
'lens': patch
---

`GET /rates` now names the parameter it refuses: `?limit=5000` is answered with "Invalid limit: Too big: expected number to be <=1000". The code is still `invalid_parameter`.
