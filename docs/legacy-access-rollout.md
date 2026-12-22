# Legacy REST access control rollout (#626)

## Route decisions

| Routes | Policy |
| --- | --- |
| GET /usage, GET /usage/me | Authenticated API key; caller's own usage only; no new scope |
| POST /pairs | Existing API key plus separate legacy admin credential (ADMIN_API_KEY). The route-level preValidation gate denies writes before the handler, after the rate limiter has counted the request. No new write permission is granted. |
| GET /impact/{assetA}/{assetB}, /movers, /rates, /rates/{asset}, /correlation, /dispersion, /dispersion/{assetA}/{assetB} | Authenticated API key now; require read:prices after the operator-approved cutover |
| GET /graphql, POST /graphql | Unchanged: per-field FIELD_SCOPES, intentionally not a route-level scope |

The REST declarations make the existing policy explicit. The global auth hook
already authenticates non-public, non-admin routes, even when a scope is absent.
The rollout is opt-in, not an automatic scope expansion. No database migration,
live grant, or credential rotation is performed by this PR.

The POST /pairs contract remains compatible with the existing X-Admin-Key
header and legacy bearer fallback. With normal API-key auth enabled, clients
must continue to satisfy the API-key hook too. Migration to named admin
credentials would change the authentication contract and requires a separate
operator-approved migration; do not grant read:prices to authorize writes.

## Phase 1: inventory (operator only)

Keep LEGACY_READ_PRICES_SCOPE=false. Use the paginated GET /admin/keys metadata
endpoint or run this read-only query in an authorized database session. Do not
export hashes, secrets, or key identifiers to a public issue.

```sql
SELECT
  CASE
    WHEN cardinality(scopes) = 0 OR '*' = ANY(scopes) THEN 'unrestricted'
    WHEN 'read:prices' = ANY(scopes) THEN 'read:prices present'
    ELSE 'explicit scopes without read:prices'
  END AS scope_status,
  count(*) AS active_keys
FROM api_keys
WHERE revoked_at IS NULL
  AND (expires_at IS NULL OR expires_at > NOW())
GROUP BY 1
ORDER BY 1;
```

Empty scopes and wildcard scopes already satisfy hasScope; do not rewrite them.
For restricted active keys lacking read:prices, identify legitimate consumers
with the operator's approved inventory, usage records and client owners.
An aggregate count cannot prove which keys should gain access. In particular,
do not grant the scope to all keys automatically; it also authorizes other
existing read:prices endpoints.

## Phase 2: grant first

For each approved key, the operator can append read:prices while preserving its
other scopes, in a reviewed transaction. The following is a parameterized
statement for the operator's database client; bind an approved key ID as $1.
Review the affected row count and scope metadata before committing. Never
substitute a blanket UPDATE or grant access to revoked/expired keys.

```sql
UPDATE api_keys
SET scopes = array_append(scopes, 'read:prices')
WHERE id = $1
  AND revoked_at IS NULL
  AND (expires_at IS NULL OR expires_at > NOW())
  AND cardinality(scopes) > 0
  AND NOT ('*' = ANY(scopes))
  AND NOT ('read:prices' = ANY(scopes))
RETURNING id, scopes;
```

Document only approved changes privately. Make sure new keys for these clients
are issued with the scope and rotation preserves it. Wait at least the
configured API_KEY_CACHE_TTL on every instance, or restart all instances, so
cached old scopes cannot cause a temporary 403.

## Phase 3: enforce and verify

1. After operator sign-off, set LEGACY_READ_PRICES_SCOPE=true with
   REQUIRE_API_KEY enabled on a staging/canary deployment; restart to apply
   the route-registration configuration.
2. Verify approved scoped, wildcard and existing empty-scope keys succeed,
   unrelated restricted keys receive 403, and missing/invalid keys receive
   401. Check both usage aliases, pair write rejection and GraphQL unchanged.
3. Monitor 401/403 rates and known client integrations before deploying to
   every instance. If integrations fail, return the switch to false and
   restart affected instances. Do not automatically revoke grants on rollback;
   review each grant with the operator.
4. After the production inventory, grants and cutover are verified, remove the
   temporary switch in a follow-up and update the API authentication docs and
   generated spec as needed. Until then, #626 has an implementation and
   rollout plan, not proof of completed production enforcement.

Tests: run the auth, pairs, callerUsage and openapi suites, then the full
typecheck and test commands from CONTRIBUTING.md. Use fixtures, never live keys.
