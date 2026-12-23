---
'lens': patch
---

`GET /dispersion` and `GET /dispersion/:assetA/:assetB` now refuse a `limit` that is not plain digits. `limit=10abc`, `2.9` and `1e3` used to be read as 10, 2 and 1; each is now a 400 with code `invalid_parameter`.
