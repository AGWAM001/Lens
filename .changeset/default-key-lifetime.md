---
'lens': minor
---

`API_KEY_DEFAULT_LIFETIME_DAYS` gives new API keys a default lifetime (#499). It applies to `POST /admin/keys` without `expiresAt`, to key rotation and to `npm run key:issue`. Unset, empty or `0` keeps the present behaviour: keys do not expire. A value that is not a whole number of days is an error.
