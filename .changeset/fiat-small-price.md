---
'lens': patch
---

`GET /price/:asset/fiat` no longer answers `"priceInFiat": 0` for an asset worth less than 0.00005 in the chosen currency. A fiat price below 1 is now rounded to six significant digits; a price of 1 or more is still rounded to four decimals.
