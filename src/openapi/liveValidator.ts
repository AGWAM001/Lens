import { createLogger } from '../logger'
import { toBarePath } from './coverage'
import { readFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import YAML from 'js-yaml'
import Ajv, { type ErrorObject } from 'ajv'
import { getEnvironment } from '../environment'

const log = createLogger('liveValidator')

export interface SchemaMismatchDetail {
  path: string
  keyword: string
  message: string
  expected?: string
  actual?: unknown
}

export interface RouteCheckResult {
  path: string
  method: string
  resolvedUrl: string
  status: number | null
  valid: boolean
  skipped: boolean
  skipReason?: string
  errors?: SchemaMismatchDetail[]
  durationMs?: number
}

export interface ValidationSummary {
  timestamp: string
  baseUrl: string
  totalDocumented: number
  checked: number
  valid: number
  mismatched: number
  unreachable: number
  results: RouteCheckResult[]
}

export interface LiveSpecRunOptions {
  /** Target base URL. Empty/undefined means "not configured": skip, never guess a host. */
  baseUrl?: string | null
  /** Injectable for tests; defaults to the global fetch. */
  fetchFn?: (input: string, init?: RequestInit) => Promise<Response>
  /** Per-request timeout in milliseconds. */
  timeoutMs?: number
  /** Progress sink; defaults to stdout (src/ keeps no console.* calls). */
  log?: (line: string) => void
}

export type LiveSpecRunResult =
  | { skipped: true; reason: string; summary?: undefined }
  | { skipped: false; summary: ValidationSummary }

/**
 * Resolves the live-spec target from the environment.
 *
 * LIVE_API_URL wins, then LENS_URL (one variable for anyone who already has
 * it configured). There is no hard-coded remote fallback: in CI an unset
 * target resolves to undefined so the caller skips with a warning instead of
 * probing a host that is not a Lens deployment. Locally, unset still means
 * the API's default port so `npm run spec:validate-live` needs no setup.
 */
export function resolveLiveSpecBaseUrl(
  env: Record<string, string | undefined> = getEnvironment()
): string | undefined {
  const configured = env.LIVE_API_URL || env.LENS_URL
  if (configured) return configured.replace(/\/+$/, '')
  if (env.GITHUB_ACTIONS === 'true') return undefined
  return 'http://localhost:3002'
}

/**
 * Recursively normalizes OpenAPI schemas to align with Ajv JSON Schema compilation.
 * Specifically fixes OpenAPI 3.0 `nullable: true` on objects without explicit `type`.
 */
export function normalizeOpenApiSchema(obj: any): any {
  if (!obj || typeof obj !== 'object') return obj
  if (obj.nullable && !obj.type) {
    obj.type = 'object'
  }
  for (const key of Object.keys(obj)) {
    normalizeOpenApiSchema(obj[key])
  }
  return obj
}

/**
 * Loads and parses openapi.yaml from repository root.
 */
export function loadOpenApiSpec(customPath?: string): any {
  let specPath = customPath
  if (!specPath) {
    const cwdPath = resolve(process.cwd(), 'openapi.yaml')
    if (existsSync(cwdPath)) {
      specPath = cwdPath
    } else {
      specPath = resolve(__dirname, '../../openapi.yaml')
    }
  }
  const raw = readFileSync(specPath, 'utf8')
  const spec = YAML.load(raw) as any
  return normalizeOpenApiSchema(spec)
}

/**
 * Builds an Ajv instance initialized with all components schemas from OpenAPI spec.
 */
export function buildSpecAjv(spec: any): Ajv {
  const ajv = new Ajv({
    strict: false,
    allErrors: true,
  })

  // Register components schemas so #/components/schemas/... refs resolve seamlessly
  if (spec.components?.schemas) {
    for (const [name, schema] of Object.entries(spec.components.schemas)) {
      try {
        ajv.addSchema(schema as object, `#/components/schemas/${name}`)
      } catch {
        // Schema may have already been added
      }
    }
  }

  // Also register root document
  try {
    ajv.addSchema(spec, 'openapi.yaml')
  } catch {
    // Ignore if already added
  }

  return ajv
}

/**
 * Resolves path and query parameters into a realistic test request URL and body.
 */
export function resolveTestRequest(
  pathTemplate: string,
  method: string
): { urlPath: string; method: string; body?: string } {
  // Spec paths are documented under the `/v1` prefix (see src/openapi/coverage.ts),
  // but the query-parameter and request-body tables below are keyed on the
  // canonical bare route. Strip the prefix once so a versioned or a bare
  // template both resolve; the URL itself keeps whichever form was asked for,
  // because that is the URL the live validator should actually request.
  const bare = toBarePath(pathTemplate)

  let url = pathTemplate
    .replace('{assetA}', 'XLM')
    .replace('{assetB}', 'USDC')
    .replace('{asset}', 'XLM')
    .replace('{id}', 'test-id-1')
    .replace('{keyId}', 'test-key-id-1')

  // Append sensible query params for endpoints requiring them
  if (pathTemplate.includes('/route')) {
    url += '?amount=100'
  } else if (pathTemplate.includes('/depth')) {
    url += '?amount=100'
  } else if (pathTemplate.includes('/history') && !url.includes('?')) {
    url += '?window=1h'
  } else if (pathTemplate.includes('/benchmark')) {
    url += '?target=USD'
  } else if (bare === '/basket') {
    url += '?asset=XLM&weight=1'
  } else if (bare === '/screener') {
    url += '?limit=5'
  }

  const httpMethod = method.toUpperCase()
  let body: string | undefined

  if (httpMethod === 'POST') {
    if (bare === '/graphql') {
      body = JSON.stringify({ query: '{ __typename }' })
    } else if (bare === '/verify') {
      body = JSON.stringify({
        paymentPayload: { scheme: 'exact' },
        paymentRequirements: { payTo: 'GDTEST' },
      })
    } else if (bare === '/settle') {
      body = JSON.stringify({
        paymentPayload: { scheme: 'exact' },
        paymentRequirements: { payTo: 'GDTEST' },
      })
    } else if (bare === '/webhooks') {
      body = JSON.stringify({
        url: 'https://example.com/webhook',
        assetA: 'XLM',
        assetB: 'USDC',
        threshold: 0.25,
        direction: 'above',
      })
    }
  }

  return { urlPath: url, method: httpMethod, body }
}

/**
 * Finds the matching schema for a given operation and HTTP status code.
 */
export function getResponseSchema(operation: any, statusCode: number): any | null {
  if (!operation.responses) return null

  // Direct status match, e.g. '200', '402', '400'
  const direct = operation.responses[String(statusCode)]
  if (direct?.content?.['application/json']?.schema) {
    return direct.content['application/json'].schema
  }

  // 2xx fallback
  if (statusCode >= 200 && statusCode < 300) {
    const fallback2xx = operation.responses['2XX'] || operation.responses['200']
    if (fallback2xx?.content?.['application/json']?.schema) {
      return fallback2xx.content['application/json'].schema
    }
  }

  // Default response schema fallback
  if (operation.responses.default?.content?.['application/json']?.schema) {
    return operation.responses.default.content['application/json'].schema
  }

  return null
}

/**
 * Validates a response body against the declared OpenAPI schema.
 */
export function validateResponseAgainstSchema(
  ajv: Ajv,
  schema: any,
  responseBody: unknown
): { valid: boolean; errors?: SchemaMismatchDetail[] } {
  let validate
  try {
    validate = ajv.compile(schema)
  } catch (err: any) {
    // If compilation fails due to schema quirks, return error
    return {
      valid: false,
      errors: [
        {
          path: '',
          keyword: 'compilation',
          message: `Schema compilation failed: ${err.message}`,
        },
      ],
    }
  }

  const valid = validate(responseBody)
  if (valid) {
    return { valid: true }
  }

  const errors: SchemaMismatchDetail[] = (validate.errors || []).map((err: ErrorObject) => ({
    path: err.instancePath || '/',
    keyword: err.keyword,
    message: err.message || 'validation failed',
    expected: JSON.stringify(err.params),
    actual: err.data,
  }))

  return { valid: false, errors }
}

/**
 * Checks an actual or mock response against the operation's schema in OpenAPI spec.
 */
export function checkResponseAgainstSpec(
  ajv: Ajv,
  spec: any,
  path: string,
  method: string,
  statusCode: number,
  responseBody: unknown
): RouteCheckResult {
  const normMethod = method.toLowerCase()
  const operation = spec.paths?.[path]?.[normMethod]
  const resolved = resolveTestRequest(path, normMethod)

  if (!operation) {
    return {
      path,
      method: normMethod,
      resolvedUrl: resolved.urlPath,
      status: statusCode,
      valid: false,
      skipped: false,
      errors: [{ path: '', keyword: 'not_found', message: `Route ${method} ${path} missing from spec` }],
    }
  }

  const schema = getResponseSchema(operation, statusCode)
  if (!schema) {
    // Some routes return 204 No Content with no body schema (e.g. DELETE)
    if (statusCode === 204 || !responseBody) {
      return {
        path,
        method: normMethod,
        resolvedUrl: resolved.urlPath,
        status: statusCode,
        valid: true,
        skipped: false,
      }
    }

    return {
      path,
      method: normMethod,
      resolvedUrl: resolved.urlPath,
      status: statusCode,
      valid: false,
      skipped: false,
      errors: [
        {
          path: '',
          keyword: 'schema_missing',
          message: `No schema documented for status ${statusCode} under ${normMethod.toUpperCase()} ${path}`,
        },
      ],
    }
  }

  const { valid, errors } = validateResponseAgainstSchema(ajv, schema, responseBody)

  return {
    path,
    method: normMethod,
    resolvedUrl: resolved.urlPath,
    status: statusCode,
    valid,
    skipped: false,
    errors,
  }
}

/**
 * Runs the live validation against every documented operation.
 *
 * Two failure shapes are deliberately collapsed to one line each:
 * - No target configured: skip without calling fetch at all, with a
 *   ::warning:: annotation (the db-backup.yml pattern) so a skipped check is
 *   not indistinguishable from one that ran.
 * - Target unreachable: if a request fails at the network level before any
 *   route has answered, the host is down or wrong; probing every remaining
 *   route would only repeat the same error (and burn the per-request timeout
 *   each time), so log one unreachable line and stop. A network error after
 *   some routes have answered is reported per route as before.
 */
export async function runLiveSpecValidation(
  spec: any,
  ajv: Ajv,
  options: LiveSpecRunOptions = {}
): Promise<LiveSpecRunResult> {
  const log = options.log ?? ((line: string) => process.stdout.write(`${line}\n`))
  const baseUrl = options.baseUrl?.replace(/\/+$/, '')

  if (!baseUrl) {
    const reason =
      'LIVE_API_URL is not set — skipping live spec validation. Set the LIVE_API_URL repository variable or pass live_url when dispatching.'
    log(`::warning::${reason}`)
    return { skipped: true, reason }
  }

  const fetchFn = options.fetchFn ?? fetch
  const timeoutMs = options.timeoutMs ?? 6000
  const results: RouteCheckResult[] = []
  const paths = Object.keys(spec.paths || {})

  let checkedCount = 0
  let validCount = 0
  let mismatchCount = 0
  let unreachableCount = 0

  outer: for (const path of paths) {
    const operations = spec.paths[path]
    for (const [method, operation] of Object.entries(operations)) {
      if (['parameters', 'summary', 'description', '$ref'].includes(method)) continue
      void operation

      const resolved = resolveTestRequest(path, method)
      const targetUrl = `${baseUrl}${resolved.urlPath}`
      const startTime = Date.now()
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), timeoutMs)

      try {
        const fetchOptions: RequestInit = {
          method: resolved.method,
          headers: {
            'User-Agent': 'Lens-LiveSpecValidator/1.0',
            ...(resolved.body ? { 'Content-Type': 'application/json' } : {}),
          },
          signal: controller.signal,
        }
        if (resolved.body) {
          fetchOptions.body = resolved.body
        }

        const res = await fetchFn(targetUrl, fetchOptions)
        const durationMs = Date.now() - startTime

        let body: any = null
        const contentType = res.headers.get('content-type') || ''
        if (contentType.includes('application/json')) {
          try {
            body = await res.json()
          } catch {
            body = null
          }
        }

        const check = checkResponseAgainstSpec(ajv, spec, path, method, res.status, body)
        check.durationMs = durationMs
        results.push(check)

        checkedCount++
        if (check.valid) {
          validCount++
          log(`  ✓ ${method.toUpperCase()} ${resolved.urlPath} [${res.status}] (${durationMs}ms)`)
        } else {
          mismatchCount++
          log(`  ✗ ${method.toUpperCase()} ${resolved.urlPath} [${res.status}] - Schema mismatch:`)
          for (const err of check.errors || []) {
            log(`      path: ${err.path || '/'}, message: ${err.message}`)
          }
        }
      } catch (err: any) {
        unreachableCount++
        const durationMs = Date.now() - startTime
        results.push({
          path,
          method,
          resolvedUrl: resolved.urlPath,
          status: null,
          valid: false,
          skipped: true,
          skipReason: `Network error: ${err.message}`,
          durationMs,
        })
        if (checkedCount === 0) {
          log(
            `  ⚠ Target unreachable: ${baseUrl} did not answer ${method.toUpperCase()} ${resolved.urlPath} (${err.message}) — skipping the remaining routes.`
          )
          break outer
        }
        log(`  ⚠ ${method.toUpperCase()} ${resolved.urlPath} - Unreachable (${err.message})`)
      } finally {
        clearTimeout(timeout)
      }
    }
  }

  return {
    skipped: false,
    summary: {
      timestamp: new Date().toISOString(),
      baseUrl,
      totalDocumented: paths.length,
      checked: checkedCount,
      valid: validCount,
      mismatched: mismatchCount,
      unreachable: unreachableCount,
      results,
    },
  }
}

/**
 * Formats validation results into a comprehensive Markdown report.
 */
export function formatMarkdownReport(summary: ValidationSummary): string {
  const mismatchRows = summary.results
    .filter(r => !r.valid && !r.skipped)
    .map(r => {
      const errorMsg = (r.errors || []).map(e => `\`${e.path}\`: ${e.message}`).join('<br>')
      return `| \`${r.method.toUpperCase()}\` | \`${r.resolvedUrl}\` | \`${r.status ?? 'N/A'}\` | ${errorMsg} |`
    })

  const targetUnreachable = summary.checked === 0 && summary.unreachable > 0
  const mismatchesTable = targetUnreachable
    ? `### Target Unreachable\n\n\`${summary.baseUrl}\` did not answer, so no routes were checked. This is reported as unreachable, not as a healthy run with zero mismatches.\n`
    : mismatchRows.length > 0
      ? `### Schema Mismatches Detected (${summary.mismatched})\n\n| Method | Endpoint | HTTP Status | Mismatch Details |\n|---|---|---|---|\n${mismatchRows.join('\n')}\n`
      : `### Schema Mismatches\n\nNo schema mismatches detected. All tested responses match their published OpenAPI specification.\n`

  const allRouteRows = summary.results.map(r => {
    const statusIcon = r.skipped ? '⏭️ SKIPPED' : r.valid ? '✅ VALID' : '❌ MISMATCH'
    return `| \`${r.method.toUpperCase()}\` | \`${r.resolvedUrl}\` | \`${r.status ?? 'N/A'}\` | ${statusIcon} | ${r.durationMs ? `${r.durationMs}ms` : '-'} |`
  })

  return `## Live Service Spec Drift Report

**Generated:** ${summary.timestamp}  
**Target Host:** \`${summary.baseUrl}\`  
**Overall Status:** ${targetUnreachable ? '⚠️ UNREACHABLE (target did not respond)' : summary.mismatched === 0 ? '🟢 HEALTHY (No Drift)' : `⚠️ DRIFT DETECTED (${summary.mismatched} mismatches)`}

### Summary

| Metric | Count |
|---|---|
| Documented Routes | ${summary.totalDocumented} |
| Live Endpoints Checked | ${summary.checked} |
| Schema Conforming | ${summary.valid} |
| Schema Mismatches | ${summary.mismatched} |
| Unreachable / Network Errors | ${summary.unreachable} |

${mismatchesTable}
### Full Route Verification Matrix

| Method | Request Path | Response Status | Conformance | Duration |
|---|---|---|---|---|
${allRouteRows.join('\n')}

---
*Reported automatically by the scheduled live spec validation check. This check reports drift rather than failing CI builds.*
`
}

/**
 * Updates an existing issue or opens a single issue, ensuring reports append rather than multiply.
 */
export async function postOrUpdateGitHubReport(
  reportMarkdown: string,
  options: { repo?: string; token?: string; issueTitle?: string; label?: string } = {}
): Promise<{ action: 'appended' | 'created' | 'summary_only'; issueNumber?: number }> {
  // Precedence: options.token > GITHUB_TOKEN > GH_TOKEN.
  // In automated GitHub Actions CI runners, GITHUB_TOKEN is injected natively into the runner environment.
  // GH_TOKEN is supported as a fallback when running under CLI contexts (e.g. GitHub CLI `gh`).
  const token = options.token ?? getEnvironment().GITHUB_TOKEN ?? getEnvironment().GH_TOKEN
  const repo = options.repo ?? getEnvironment().GITHUB_REPOSITORY ?? 'Divinity-Labs/Lens'
  const title = options.issueTitle ?? 'Live Service Spec Drift Report'
  const label = options.label ?? 'live-spec-report'

  // If in GitHub Actions, always write to GITHUB_STEP_SUMMARY
  const stepSummaryPath = getEnvironment().GITHUB_STEP_SUMMARY
  if (stepSummaryPath) {
    try {
      const fs = await import('node:fs')
      fs.appendFileSync(stepSummaryPath, reportMarkdown + '\n')
    } catch {
      // Ignore step summary write error
    }
  }

  if (!token) {
    return { action: 'summary_only' }
  }

  const headers = {
    Accept: 'application/vnd.github.v3+json',
    Authorization: `Bearer ${token}`,
    'User-Agent': 'Lens-LiveSpecValidator',
    'Content-Type': 'application/json',
  }

  try {
    // 1. Search for existing issue with this label/title
    const searchRes = await fetch(
      `https://api.github.com/repos/${repo}/issues?labels=${encodeURIComponent(label)}&state=all&per_page=10`,
      { headers }
    )

    if (searchRes.ok) {
      const issues = (await searchRes.json()) as any[]
      const existing = issues.find(i => i.title.includes(title) || i.title.includes('Spec Drift'))

      if (existing) {
        // Append comment to existing issue rather than opening a new one
        await fetch(`https://api.github.com/repos/${repo}/issues/${existing.number}/comments`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ body: reportMarkdown }),
        })

        // Also update issue body with current status overview
        await fetch(`https://api.github.com/repos/${repo}/issues/${existing.number}`, {
          method: 'PATCH',
          headers,
          body: JSON.stringify({ body: reportMarkdown }),
        })

        return { action: 'appended', issueNumber: existing.number }
      }
    }

    // 2. No existing issue found -> create the single tracking issue
    const createRes = await fetch(`https://api.github.com/repos/${repo}/issues`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        title,
        body: reportMarkdown,
        labels: [label, 'automated', 'area:tests'],
      }),
    })

    if (createRes.ok) {
      const created = (await createRes.json()) as any
      return { action: 'created', issueNumber: created.number }
    }
  } catch (err) {
    log.warn({ err }, 'liveValidator: GitHub issue update failed')
  }

  return { action: 'summary_only' }
}
