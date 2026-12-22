---
'lens': patch
---

The SEP-40 feed contract (`oracle/contract/`) now exposes who may administer
and write to it (#774). `admin()` and `publisher()` return
`Option<Address>` — `admin()` is `None` before `initialize`, and
`publisher()` is `None` until `set_publisher` has been called, with no
fallback to the admin even though `report` falls back to it, so an operator
can tell an explicitly configured hot publisher key apart from the fallback.
Admin changes are also published as events in the same topic shape as
`report`'s: `("lens_oracle", "set_publisher")` carrying the new publisher
address, and `("lens_oracle", "upgrade")` carrying the new WASM hash.
