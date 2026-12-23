---
'lens': minor
---

Every venue has a heartbeat (#219): its last successful read, the last time it stored a new price, and how many polls in a row have failed. `GET /status` lists it under `venueHeartbeats` for every enabled venue, and `/metrics` as `venue_last_success_timestamp`, `venue_last_write_timestamp` and `venue_consecutive_failures`. A venue is `stale` when its last successful read is too old; the age of its last new price does not count, because an unchanged pool stores none.

The price answer names the on-chain venues that were left out because their last read failed, as `excludedVenues`: in `GET /price/:assetA/:assetB`, in GraphQL and in `lens_get_price`. Phoenix is now left out as well when none of its pools for the pair can be read.
