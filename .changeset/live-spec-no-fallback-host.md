---
'lens': patch
---

Stop the daily live spec check from calling a hard-coded non-Lens host.

- `.github/workflows/live-spec-validation.yml` no longer falls back to
  `https://lens.stellar.org`. The target comes only from the `live_url`
  dispatch input or the `LIVE_API_URL` repository variable; when neither is
  set the job skips with a `::warning::` annotation (the `db-backup.yml`
  pattern) and the remaining steps do not run. The job is also bounded by
  `timeout-minutes: 10`.
- The validator resolves its target the same way in CI (no remote fallback;
  a local run still defaults to `http://localhost:3002`), skips without
  calling fetch when no target is configured, and reports an unreachable
  target in one line instead of repeating the network error per route or
  claiming a healthy run.
- Docs and tests use `https://lens.example` as the example target.
