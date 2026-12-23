---
'lens': patch
---

A request that sends the `network` query parameter more than once is now refused with `400 bad_network`, even when the values are equal. It used to be answered from the default network with a 200.
