---
'lens': patch
---

`GET /price/:assetA/:assetB/history`, GraphQL `getPriceHistory` and `GET /screener` (and the GraphQL `screener` query) answer again. They read the column `window` of `price_aggregates` without quoting it, and `window` is a reserved word in Postgres, so a real database refused every one of these queries with a syntax error. The tests did not see it because they replace the database; the three statements now also run on Postgres in CI.
