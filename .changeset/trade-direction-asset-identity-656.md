---
'lens': patch
---

Decide SDEX, AMM and backfill trade direction by the base asset's full identity (type, code and issuer) instead of its code alone, so a pair whose sides share a code under different issuers no longer stores inverted prices and swapped volumes when Horizon puts assetB first. Records whose base asset matches neither side of the pair are skipped and logged, pool snapshot reserves are matched the same way, and an issued asset called XLM is no longer treated as native XLM when querying Horizon.
