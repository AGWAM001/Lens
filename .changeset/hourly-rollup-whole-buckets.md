---
'lens': patch
---

The hourly price-points roll-up no longer overwrites the first part of an
hour with the second (#753). Each retention run now computes one cutoff in
code, floored to the start of an hour, and passes that same value to the
roll-up and to every delete batch, so a bucket is always rolled up whole and
no row can be deleted without having been rolled up first. The upsert also
refuses to replace a stored bucket from a partial set (fewer trades or less
volume), so a run repeated after failing halfway through the delete cannot
lose what the first run wrote.
