---
'lens': patch
---

`/ws` checks the `pairs` parameter before it takes a payment. A client that paid and named an unknown pair, or more than 32 pairs, was refused after its payment had been settled.
