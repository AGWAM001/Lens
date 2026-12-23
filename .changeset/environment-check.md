---
'lens': minor
---

Check the settings when the service starts (#338). Every environment variable is declared in `src/environment.ts`, the only file under `src/` that reads `process.env`; a value that cannot mean what it says is reported by name in a start-up warning, and a number that is not a number falls back to its default instead of becoming `NaN`. In production a missing `DATABASE_URL` now stops the start.
