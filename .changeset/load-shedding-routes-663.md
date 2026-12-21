---
'lens': patch
---

Fix the load-shedding route list (#663): remove entries matching no route
(`route`, `history`, `oracle`) and add the heavy routes (`tvl`, `movers`,
`correlation`, `pegs`, `impact`, `dispersion`, `snapshot`, `coverage`,
`rates`), with a test tying every entry to a registered route.
